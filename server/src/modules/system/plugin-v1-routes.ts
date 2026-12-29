import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Readable } from 'node:stream'
import { z } from 'zod'
import { ErrorCode } from '../../../../shared/constants/error-code'
import {
  PLUGIN_ID_PATTERN,
  pluginImportRequestSchema,
} from '../../../../shared/contracts/plugin'
import { readPluginConfigForUi, savePluginConfig } from '../../plugins/config-store'
import { stopManagedDaemonForPlugin } from '../../infra/managed-daemon/supervisor'
import type { PluginRuntime } from '../../plugins/host'
import {
  installPluginPackageAsync,
  receivePluginPackage,
  receivePluginPackageFromUrl,
  resolvePluginPackageLimitBytes,
  uninstallPluginPackage,
} from '../../plugins/import-service'
import {
  findPluginDirectoryById,
  resolvePluginLogPath,
  scanPlugins,
  setPluginEnabled,
} from '../../plugins/registry'
import { mergePluginStore } from '../../plugins/store-merge'
import { v1Fail, v1FromAuthError, v1Ok } from '../../shared/http/v1-response'
import { redactSensitiveText } from '../../shared/security/redactor'
import fs from 'node:fs'
import { resolveAuthorizedContext } from './auth'

const pluginIdParamsSchema = z.object({
  pluginId: z.string().regex(PLUGIN_ID_PATTERN, '插件标识格式不合法'),
})

const importUrlBodySchema = z.object({
  url: z.string().trim().min(8, '请输入有效的插件包直链').max(1024),
})

const toggleBodySchema = z.object({
  enabled: z.boolean(),
  acknowledgeDangerous: z.boolean().optional(),
})

const configSaveBodySchema = z.object({
  values: z.record(z.string(), z.unknown()).default({}),
  clearSecretKeys: z.array(z.string()).max(60).optional(),
})

const actionParamsSchema = z.object({
  pluginId: z.string().regex(PLUGIN_ID_PATTERN, '插件标识格式不合法'),
  actionId: z.string().regex(/^[a-z][a-z0-9-]{1,47}$/, '动作标识格式不合法'),
})

function readPluginLogsFallback(pluginId: string, requestedLines = 200): { logPath: string, lines: string[] } {
  const logPath = resolvePluginLogPath(pluginId)
  const limit = Number.isFinite(requestedLines) ? Math.min(Math.max(Math.floor(requestedLines), 1), 500) : 200
  if (!fs.existsSync(logPath)) {
    return { logPath, lines: [] }
  }
  try {
    const raw = fs.readFileSync(logPath, 'utf8').split(/\r?\n/)
    if (raw.length > 0 && raw[raw.length - 1] === '') raw.pop()
    return { logPath, lines: raw.slice(-limit).map(line => redactSensitiveText(line).text) }
  }
  catch {
    return { logPath, lines: [] }
  }
}

/** 标准化 `/api/v1/plugins/*` 插件管理与 L2 扩展网关（与既有 `/app/system/plugins*` 并行共存） */
export function registerPluginV1Routes(app: FastifyInstance, getRuntime: () => PluginRuntime | null): void {
  app.get('/api/v1/plugins', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'plugin:read' })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const statuses = new Map((getRuntime()?.listStatus() ?? []).map(item => [item.pluginId, item]))
    const scanned = scanPlugins({ runtimeStatus: pluginId => statuses.get(pluginId) })
    return v1Ok(reply, mergePluginStore(scanned), request)
  })

  app.post('/api/v1/plugins/import/inspect', { bodyLimit: resolvePluginPackageLimitBytes() }, async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'plugin:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const received = await receivePluginPackage(request.body as unknown as Readable, { ownerId: auth.context.user.id, allowExisting: true })
    if (!received.ok) {
      return v1Fail(reply, received.message, ErrorCode.PLUGIN_SIGNATURE_INVALID, request, 400)
    }
    return v1Ok(reply, { uploadId: received.uploadId, analysis: received.analysis }, request)
  })

  app.post('/api/v1/plugins/import/url', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'plugin:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsed = importUrlBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return v1Fail(reply, parsed.error.issues[0]?.message || '直链参数无效', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const received = await receivePluginPackageFromUrl(parsed.data.url, { ownerId: auth.context.user.id, allowExisting: true })
    if (!received.ok) {
      return v1Fail(reply, received.message, ErrorCode.BUSINESS_RULE_VIOLATION, request, 400)
    }
    return v1Ok(reply, { uploadId: received.uploadId, analysis: received.analysis }, request)
  })

  app.post('/api/v1/plugins/import/confirm', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'plugin:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsed = pluginImportRequestSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return v1Fail(reply, '请求参数无效', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const installed = await installPluginPackageAsync(parsed.data.uploadId, {
      ownerId: auth.context.user.id,
      overwriteExisting: Boolean(parsed.data.overwriteExisting),
      stopPlugin: async (pluginId) => {
        await getRuntime()?.stopAsync(pluginId)
      },
    })
    if (!installed.ok) {
      const status = installed.message.includes('已经有') ? 409 : 400
      const code = status === 409 ? ErrorCode.PLUGIN_ALREADY_EXISTS : ErrorCode.BUSINESS_RULE_VIOLATION
      return v1Fail(reply, installed.message, code, request, status)
    }
    try {
      getRuntime()?.sync()
    }
    catch (error) {
      app.log.warn({ error, pluginId: installed.result.pluginId }, '同步插件进程失败')
    }
    return v1Ok(reply, installed.result, request)
  })

  app.post('/api/v1/plugins/:pluginId/toggle', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'plugin:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsedParams = pluginIdParamsSchema.safeParse(request.params ?? {})
    const parsedBody = toggleBodySchema.safeParse(request.body ?? {})
    if (!parsedParams.success || !parsedBody.success) {
      return v1Fail(reply, '请求参数无效', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const result = setPluginEnabled({
      pluginId: parsedParams.data.pluginId,
      enabled: parsedBody.data.enabled,
      acknowledgeDangerous: parsedBody.data.acknowledgeDangerous,
    })
    if (!result.ok) {
      const status = result.message.startsWith('未找到') ? 404 : 400
      const code = status === 404 ? ErrorCode.PLUGIN_NOT_FOUND : ErrorCode.PLUGIN_PERMISSION_DENIED
      return v1Fail(reply, result.message, code, request, status)
    }
    if (!parsedBody.data.enabled) {
      await stopManagedDaemonForPlugin(parsedParams.data.pluginId).catch((error) => {
        app.log.warn({ error, pluginId: parsedParams.data.pluginId }, '停用插件后停止关联守护进程失败')
      })
    }
    try {
      getRuntime()?.sync()
    }
    catch (error) {
      app.log.warn({ error, pluginId: parsedParams.data.pluginId }, '同步插件进程失败')
    }
    return v1Ok(reply, { message: result.message }, request)
  })

  app.post('/api/v1/plugins/:pluginId/restart', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'plugin:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsedParams = pluginIdParamsSchema.safeParse(request.params ?? {})
    if (!parsedParams.success) {
      return v1Fail(reply, '插件标识格式不合法', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const found = findPluginDirectoryById(parsedParams.data.pluginId)
    if (!found) {
      return v1Fail(reply, `未找到插件「${parsedParams.data.pluginId}」`, ErrorCode.PLUGIN_NOT_FOUND, request, 404)
    }
    const runtime = getRuntime()
    if (!runtime) {
      return v1Fail(reply, '插件运行时尚未就绪', ErrorCode.PLUGIN_RUNTIME_UNAVAILABLE, request, 503)
    }
    await runtime.restart(parsedParams.data.pluginId)
    return v1Ok(reply, { restarted: true, pluginId: parsedParams.data.pluginId }, request)
  })

  app.delete('/api/v1/plugins/:pluginId', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'plugin:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsedParams = pluginIdParamsSchema.safeParse(request.params ?? {})
    if (!parsedParams.success) {
      return v1Fail(reply, '插件标识格式不合法', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const query = (request.query ?? {}) as { purgeData?: string }
    const purgeData = query.purgeData === '1' || query.purgeData === 'true'
    const result = await uninstallPluginPackage(parsedParams.data.pluginId, {
      purgeData,
      stopPlugin: async (pluginId) => {
        await stopManagedDaemonForPlugin(pluginId).catch((error) => {
          app.log.warn({ error, pluginId }, '卸载插件前停止关联守护进程失败')
        })
        await getRuntime()?.stopAsync(pluginId)
      },
    })
    if (!result.ok) {
      return v1Fail(reply, result.message, ErrorCode.PLUGIN_NOT_FOUND, request, 404)
    }
    return v1Ok(reply, { uninstalled: true, pluginId: result.pluginId, purgedData: result.purgedData }, request)
  })

  app.get('/api/v1/plugins/:pluginId/logs', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'plugin:read' })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsedParams = pluginIdParamsSchema.safeParse(request.params ?? {})
    if (!parsedParams.success) {
      return v1Fail(reply, '插件标识格式不合法', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const query = (request.query ?? {}) as { lines?: string }
    const linesNum = Number(query.lines ?? 200)
    const runtime = getRuntime()
    const payload = runtime
      ? runtime.readLogs(parsedParams.data.pluginId, linesNum)
      : readPluginLogsFallback(parsedParams.data.pluginId, linesNum)
    return v1Ok(reply, payload, request)
  })

  app.get('/api/v1/plugins/:pluginId/config', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'plugin:read' })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsedParams = pluginIdParamsSchema.safeParse(request.params ?? {})
    if (!parsedParams.success) {
      return v1Fail(reply, '插件标识格式不合法', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const found = findPluginDirectoryById(parsedParams.data.pluginId)
    if (!found || !found.loaded.ok) {
      return v1Fail(reply, `未找到有效插件「${parsedParams.data.pluginId}」`, ErrorCode.PLUGIN_NOT_FOUND, request, 404)
    }
    const ui = readPluginConfigForUi(found.loaded.manifest.id, found.loaded.manifest.configSchema)
    return v1Ok(reply, ui, request)
  })

  app.put('/api/v1/plugins/:pluginId/config', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'plugin:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsedParams = pluginIdParamsSchema.safeParse(request.params ?? {})
    const parsedBody = configSaveBodySchema.safeParse(request.body ?? {})
    if (!parsedParams.success || !parsedBody.success) {
      return v1Fail(reply, '配置参数无效', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const found = findPluginDirectoryById(parsedParams.data.pluginId)
    if (!found || !found.loaded.ok) {
      return v1Fail(reply, `未找到有效插件「${parsedParams.data.pluginId}」`, ErrorCode.PLUGIN_NOT_FOUND, request, 404)
    }
    const schema = found.loaded.manifest.configSchema
    if (!schema) {
      return v1Fail(reply, '该插件未声明 configSchema 配置表单', ErrorCode.BUSINESS_RULE_VIOLATION, request, 400)
    }
    const saved = savePluginConfig(
      found.loaded.manifest.id,
      schema,
      parsedBody.data.values,
      parsedBody.data.clearSecretKeys ?? [],
    )
    if (!saved.ok) {
      return v1Fail(reply, saved.message, ErrorCode.INVALID_PARAMS, request, 400)
    }
    const notified = await getRuntime()?.notifyConfigUpdated(found.loaded.manifest.id) ?? false
    return v1Ok(reply, { ...saved.ui, notified }, request)
  })

  app.post('/api/v1/plugins/:pluginId/actions/:actionId', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'plugin:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsedParams = actionParamsSchema.safeParse(request.params ?? {})
    if (!parsedParams.success) {
      return v1Fail(reply, '动作参数无效', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const found = findPluginDirectoryById(parsedParams.data.pluginId)
    if (!found || !found.loaded.ok) {
      return v1Fail(reply, `未找到有效插件「${parsedParams.data.pluginId}」`, ErrorCode.PLUGIN_NOT_FOUND, request, 404)
    }
    const actionSpec = found.loaded.manifest.actions?.find(item => item.id === parsedParams.data.actionId)
    if (!actionSpec) {
      return v1Fail(reply, `插件未声明动作「${parsedParams.data.actionId}」`, ErrorCode.NOT_FOUND, request, 404)
    }
    const runtime = getRuntime()
    if (!runtime) {
      return v1Fail(reply, '插件运行时尚未就绪', ErrorCode.PLUGIN_RUNTIME_UNAVAILABLE, request, 503)
    }
    const res = await runtime.invokeAction(
      found.loaded.manifest.id,
      actionSpec.id,
      request.body,
      { userId: auth.context.user.id, account: auth.context.user.account },
    )
    if (!res.ok) {
      return v1Fail(reply, res.message || '动作执行失败', ErrorCode.BUSINESS_RULE_VIOLATION, request, res.statusCode >= 400 ? res.statusCode : 502)
    }
    return v1Ok(reply, res.data, request)
  })

  // L2 命名空间代理路由：复用宿主鉴权、RBAC 与操作审计
  async function handleExtProxy(request: FastifyRequest, reply: FastifyReply, isWrite: boolean) {
    const auth = await resolveAuthorizedContext(request, {
      permissions: isWrite ? 'plugin:manage' : 'plugin:read',
      ...(isWrite ? { allowPat: false } : {}),
    })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const params = (request.params ?? {}) as { pluginId?: string, '*'?: string }
    const pluginId = String(params.pluginId ?? '').trim()
    if (!PLUGIN_ID_PATTERN.test(pluginId)) {
      return v1Fail(reply, '插件标识格式不合法', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const found = findPluginDirectoryById(pluginId)
    if (!found || !found.loaded.ok) {
      return v1Fail(reply, `未找到有效插件「${pluginId}」`, ErrorCode.PLUGIN_NOT_FOUND, request, 404)
    }
    const manifest = found.loaded.manifest
    if (!manifest.capabilities.includes('http:route') || !manifest.extApi?.enabled) {
      return v1Fail(reply, '该插件未声明 http:route 能力或未开启 extApi', ErrorCode.PLUGIN_PERMISSION_DENIED, request, 403)
    }
    const runtime = getRuntime()
    if (!runtime) {
      return v1Fail(reply, '插件运行时尚未就绪', ErrorCode.PLUGIN_RUNTIME_UNAVAILABLE, request, 503)
    }
    const queryIndex = request.url.indexOf('?')
    const query = queryIndex >= 0 ? request.url.slice(queryIndex + 1) : ''
    const forwardHeaders: Record<string, string> = {}
    for (const [key, value] of Object.entries(request.headers)) {
      if (typeof value === 'string') {
        forwardHeaders[key.toLowerCase()] = value
      }
    }
    const proxied = await runtime.proxyExtRequest(manifest.id, {
      method: request.method,
      subPath: String(params['*'] ?? ''),
      query,
      headers: forwardHeaders,
      body: isWrite ? request.body : undefined,
      operator: { userId: auth.context.user.id, account: auth.context.user.account },
    })
    return reply.status(proxied.statusCode).header('Content-Type', proxied.contentType).send(proxied.body)
  }

  app.get('/api/v1/plugins/:pluginId/ext/*', async (request, reply) => handleExtProxy(request, reply, false))
  app.post('/api/v1/plugins/:pluginId/ext/*', async (request, reply) => handleExtProxy(request, reply, true))
  app.put('/api/v1/plugins/:pluginId/ext/*', async (request, reply) => handleExtProxy(request, reply, true))
  app.patch('/api/v1/plugins/:pluginId/ext/*', async (request, reply) => handleExtProxy(request, reply, true))
  app.delete('/api/v1/plugins/:pluginId/ext/*', async (request, reply) => handleExtProxy(request, reply, true))
}
