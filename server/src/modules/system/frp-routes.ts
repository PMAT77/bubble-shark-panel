import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Readable } from 'node:stream'
import { ErrorCode } from '../../../../shared/constants/error-code'
import type {
  FrpStatusSnapshot,
} from '../../../../shared/contracts/frp'
import {
  frpConfigPayloadSchema,
  frpProxiesSavePayloadSchema,
  frpsWizardRequestSchema,
  frpTomlParseRequestSchema,
} from '../../../../shared/contracts/frp'
import type { TunnelAssetStatus } from '../../../../shared/contracts/tunnel'
import {
  getManagedAssetStatus,
  importManagedAssetArchive,
  startManagedAssetDownload,
} from '../../infra/managed-daemon/asset-manager'
import type { PluginRuntime } from '../../plugins/host'
import { scanPlugins, setPluginEnabled } from '../../plugins/registry'
import { loadServerConfig } from '../../shared/config'
import { v1Fail, v1FromAuthError, v1Ok } from '../../shared/http/v1-response'
import { resolveAuthorizedContext, resolveVisibleInstanceIds } from './auth'

export const OFFICIAL_FRP_PLUGIN_ID = 'official-frp'
export const OFFICIAL_FRP_PROFILE_ID = 'frpc'
const MAX_TUNNEL_ASSET_BYTES = 128 * 1024 * 1024

const DEFAULT_FRP_CONFIG = {
  serverAddr: '',
  serverPort: 7000,
  tokenConfigured: false,
  protocol: 'tcp' as const,
  tlsEnable: true,
  user: '',
  metadatas: {} as Record<string, string>,
}

function buildFallbackSnapshot(
  pluginState: { installed: boolean, enabled: boolean, state: string | null },
  asset: TunnelAssetStatus,
  lastError: string | null = null,
): FrpStatusSnapshot {
  const cfg = loadServerConfig()
  return {
    providerId: OFFICIAL_FRP_PLUGIN_ID,
    providerKind: 'port-tunnel',
    pluginInstalled: pluginState.installed,
    pluginEnabled: pluginState.enabled,
    pluginState: pluginState.state,
    running: false,
    config: { ...DEFAULT_FRP_CONFIG, metadatas: {} },
    configDirtyNeedsRestart: false,
    serverReachable: null,
    serverRttMs: null,
    runtimeMode: cfg.runtimeMode,
    asset,
    checks: [],
    instances: [],
    proxies: [],
    lastError,
    updatedAt: new Date().toISOString(),
  }
}

export function inspectOfficialFrpPlugin(runtime: PluginRuntime | null): {
  installed: boolean
  enabled: boolean
  state: string | null
} {
  const statuses = new Map((runtime?.listStatus() ?? []).map(item => [item.pluginId, item]))
  const scanned = scanPlugins({
    skipLicenseCheck: true,
    runtimeStatus: id => statuses.get(id),
  })
  const hit = scanned.items.find(item => item.id === OFFICIAL_FRP_PLUGIN_ID)
  if (!hit) {
    return { installed: false, enabled: false, state: null }
  }
  return {
    installed: true,
    enabled: Boolean(hit.enabled),
    state: hit.runtime.state || hit.state,
  }
}

export async function callFrpPluginJson<T>(
  runtime: PluginRuntime | null,
  input: {
    method: string
    subPath: string
    body?: unknown
    operator: { userId: string, account: string }
  },
): Promise<{ ok: true, data: T } | { ok: false, statusCode: number, message: string }> {
  if (!runtime) {
    return { ok: false, statusCode: 503, message: '插件运行时尚未就绪，请稍后重试' }
  }
  const proxied = await runtime.proxyExtRequest(OFFICIAL_FRP_PLUGIN_ID, {
    method: input.method,
    subPath: input.subPath,
    query: '',
    headers: { 'content-type': 'application/json' },
    body: input.body,
    operator: input.operator,
  })
  let parsed: { ok?: boolean, data?: T, error?: string } | null = null
  try {
    parsed = JSON.parse(proxied.body) as { ok?: boolean, data?: T, error?: string }
  }
  catch {
    parsed = null
  }
  if (proxied.statusCode >= 400 || parsed?.ok === false) {
    return {
      ok: false,
      statusCode: proxied.statusCode >= 400 ? proxied.statusCode : 502,
      message: parsed?.error || `FRP 插件响应异常（HTTP ${proxied.statusCode}）`,
    }
  }
  return { ok: true, data: (parsed?.data ?? parsed) as T }
}

function filterSnapshotByVisibleInstances(
  data: Record<string, unknown>,
  visibleSet: ReadonlySet<string>,
): Record<string, unknown> {
  const instances = Array.isArray(data.instances)
    ? data.instances.filter((item) => {
        const id = (item as { instanceId?: unknown })?.instanceId
        return typeof id === 'string' && visibleSet.has(id)
      })
    : []
  const proxies = Array.isArray(data.proxies)
    ? data.proxies.filter((item) => {
        const id = (item as { instanceId?: unknown })?.instanceId
        return typeof id === 'string' && visibleSet.has(id)
      })
    : []
  return { ...data, instances, proxies }
}

function sendProxyResult(
  reply: FastifyReply,
  request: FastifyRequest,
  result: { ok: true, data: unknown } | { ok: false, statusCode: number, message: string },
  extras?: {
    asset?: TunnelAssetStatus
    pluginState?: { installed: boolean, enabled: boolean, state: string | null }
    visibleSet?: ReadonlySet<string>
  },
) {
  if (!result.ok) {
    const code = result.statusCode === 503
      ? ErrorCode.PLUGIN_RUNTIME_UNAVAILABLE
      : result.statusCode === 400
        ? ErrorCode.INVALID_PARAMS
        : ErrorCode.BUSINESS_RULE_VIOLATION
    return v1Fail(reply, result.message, code, request, result.statusCode)
  }
  if (result.data && typeof result.data === 'object') {
    let payload = result.data as Record<string, unknown>
    if (extras?.visibleSet) {
      payload = filterSnapshotByVisibleInstances(payload, extras.visibleSet)
    }
    if (extras?.asset && extras?.pluginState) {
      payload = {
        ...payload,
        pluginInstalled: extras.pluginState.installed,
        pluginEnabled: extras.pluginState.enabled,
        pluginState: extras.pluginState.state,
        asset: extras.asset,
      }
    }
    return v1Ok(reply, payload, request)
  }
  return v1Ok(reply, result.data, request)
}

/** FRP 内网穿透（official-frp / 标准开源 fatedier/frp）聚合路由 */
export function registerFrpRoutes(app: FastifyInstance, getRuntime: () => PluginRuntime | null): void {
  if (!app.hasContentTypeParser('application/x-bsp-tunnel-asset')) {
    app.addContentTypeParser('application/x-bsp-tunnel-asset', (_request, payload, done) => {
      done(null, payload)
    })
  }

  app.get('/api/v1/frp/status', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:read' })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const visibleIds = await resolveVisibleInstanceIds(request, auth.context.user.id)
    const visibleSet = new Set(visibleIds)
    const runtime = getRuntime()
    const pluginState = inspectOfficialFrpPlugin(runtime)
    const asset = await getManagedAssetStatus(OFFICIAL_FRP_PROFILE_ID)
    if (!pluginState.installed || !pluginState.enabled) {
      return v1Ok(reply, buildFallbackSnapshot(pluginState, asset), request)
    }
    const proxied = await callFrpPluginJson<Record<string, unknown>>(runtime, {
      method: 'GET',
      subPath: 'status',
      operator: { userId: auth.context.user.id, account: auth.context.user.account },
    })
    if (!proxied.ok) {
      return v1Ok(reply, buildFallbackSnapshot(pluginState, asset, proxied.message), request)
    }
    return sendProxyResult(reply, request, proxied, { asset, pluginState, visibleSet })
  })

  app.post('/api/v1/frp/enable-plugin', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, {
      permissions: ['plugin:manage', 'tunnel:manage'],
      allowPat: false,
    })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const toggled = setPluginEnabled({
      pluginId: OFFICIAL_FRP_PLUGIN_ID,
      enabled: true,
      acknowledgeDangerous: true,
    })
    if (!toggled.ok) {
      return v1Fail(reply, toggled.message, ErrorCode.PLUGIN_NOT_FOUND, request, 404)
    }
    const runtime = getRuntime()
    try {
      runtime?.sync()
    }
    catch (error) {
      app.log.warn({ error }, '启用 FRP 插件后同步进程失败')
    }
    let ready = false
    const deadline = Date.now() + 5_000
    while (runtime && Date.now() < deadline) {
      const probe = await callFrpPluginJson(runtime, {
        method: 'GET',
        subPath: 'status',
        operator: { userId: auth.context.user.id, account: auth.context.user.account },
      })
      if (probe.ok) {
        ready = true
        break
      }
      await new Promise(resolve => setTimeout(resolve, 150))
    }
    return v1Ok(reply, { enabled: true, ready, message: toggled.message }, request)
  })

  app.put('/api/v1/frp/config', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsed = frpConfigPayloadSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return v1Fail(reply, parsed.error.issues[0]?.message || 'FRP 配置格式不合法', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const visibleSet = new Set(await resolveVisibleInstanceIds(request, auth.context.user.id))
    const runtime = getRuntime()
    const pluginState = inspectOfficialFrpPlugin(runtime)
    const asset = await getManagedAssetStatus(OFFICIAL_FRP_PROFILE_ID)
    const result = await callFrpPluginJson(runtime, {
      method: 'PUT',
      subPath: 'config',
      body: parsed.data,
      operator: { userId: auth.context.user.id, account: auth.context.user.account },
    })
    return sendProxyResult(reply, request, result, { asset, pluginState, visibleSet })
  })

  app.put('/api/v1/frp/proxies', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsed = frpProxiesSavePayloadSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return v1Fail(reply, parsed.error.issues[0]?.message || '端口映射参数无效', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const visibleSet = new Set(await resolveVisibleInstanceIds(request, auth.context.user.id))
    for (const proxy of parsed.data.proxies) {
      if (!visibleSet.has(proxy.instanceId)) {
        return v1Fail(reply, '无权操作未授权实例的穿透映射', ErrorCode.FORBIDDEN, request, 403)
      }
    }
    const runtime = getRuntime()
    const pluginState = inspectOfficialFrpPlugin(runtime)
    const asset = await getManagedAssetStatus(OFFICIAL_FRP_PROFILE_ID)
    const result = await callFrpPluginJson(runtime, {
      method: 'PUT',
      subPath: 'proxies',
      body: { ...parsed.data, scopedInstanceIds: [...visibleSet] },
      operator: { userId: auth.context.user.id, account: auth.context.user.account },
    })
    return sendProxyResult(reply, request, result, { asset, pluginState, visibleSet })
  })

  app.post('/api/v1/frp/start', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const visibleSet = new Set(await resolveVisibleInstanceIds(request, auth.context.user.id))
    const runtime = getRuntime()
    const pluginState = inspectOfficialFrpPlugin(runtime)
    const asset = await getManagedAssetStatus(OFFICIAL_FRP_PROFILE_ID)
    const result = await callFrpPluginJson(runtime, {
      method: 'POST',
      subPath: 'start',
      body: {},
      operator: { userId: auth.context.user.id, account: auth.context.user.account },
    })
    return sendProxyResult(reply, request, result, { asset, pluginState, visibleSet })
  })

  app.post('/api/v1/frp/stop', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const visibleSet = new Set(await resolveVisibleInstanceIds(request, auth.context.user.id))
    const runtime = getRuntime()
    const pluginState = inspectOfficialFrpPlugin(runtime)
    const asset = await getManagedAssetStatus(OFFICIAL_FRP_PROFILE_ID)
    const result = await callFrpPluginJson(runtime, {
      method: 'POST',
      subPath: 'stop',
      body: {},
      operator: { userId: auth.context.user.id, account: auth.context.user.account },
    })
    return sendProxyResult(reply, request, result, { asset, pluginState, visibleSet })
  })

  app.post('/api/v1/frp/reload', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const visibleSet = new Set(await resolveVisibleInstanceIds(request, auth.context.user.id))
    const runtime = getRuntime()
    const pluginState = inspectOfficialFrpPlugin(runtime)
    const asset = await getManagedAssetStatus(OFFICIAL_FRP_PROFILE_ID)
    const result = await callFrpPluginJson(runtime, {
      method: 'POST',
      subPath: 'reload',
      body: {},
      operator: { userId: auth.context.user.id, account: auth.context.user.account },
    })
    return sendProxyResult(reply, request, result, { asset, pluginState, visibleSet })
  })

  app.post('/api/v1/frp/parse-toml', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsed = frpTomlParseRequestSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return v1Fail(reply, parsed.error.issues[0]?.message || '请粘贴有效的 frpc.toml', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const result = await callFrpPluginJson(getRuntime(), {
      method: 'POST',
      subPath: 'parse-toml',
      body: parsed.data,
      operator: { userId: auth.context.user.id, account: auth.context.user.account },
    })
    return sendProxyResult(reply, request, result)
  })

  app.post('/api/v1/frp/frps-wizard', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsed = frpsWizardRequestSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return v1Fail(reply, parsed.error.issues[0]?.message || '向导参数无效', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const result = await callFrpPluginJson(getRuntime(), {
      method: 'POST',
      subPath: 'frps-wizard',
      body: parsed.data,
      operator: { userId: auth.context.user.id, account: auth.context.user.account },
    })
    return sendProxyResult(reply, request, result)
  })

  app.get('/api/v1/frp/assets/status', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:read' })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    return v1Ok(reply, await getManagedAssetStatus(OFFICIAL_FRP_PROFILE_ID), request)
  })

  app.post('/api/v1/frp/assets/download', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const res = await startManagedAssetDownload(OFFICIAL_FRP_PROFILE_ID)
    if (!res.ok) {
      return v1Fail(reply, res.message, ErrorCode.BUSINESS_RULE_VIOLATION, request, 400)
    }
    return v1Ok(reply, {
      message: res.message,
      status: await getManagedAssetStatus(OFFICIAL_FRP_PROFILE_ID),
    }, request)
  })

  app.post('/api/v1/frp/assets/import', { bodyLimit: MAX_TUNNEL_ASSET_BYTES }, async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const imported = await importManagedAssetArchive(OFFICIAL_FRP_PROFILE_ID, request.body as unknown as Readable)
    if (!imported.ok) {
      return v1Fail(reply, imported.message, ErrorCode.INVALID_PARAMS, request, 400)
    }
    return v1Ok(reply, { message: imported.message, status: imported.status }, request)
  })
}
