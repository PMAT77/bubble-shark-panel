import type { FastifyInstance } from 'fastify'
import type { PluginAuditRecord, PluginCapability, PluginManifest } from '../../../shared/contracts/plugin'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import Fastify from 'fastify'
import {
  createBackupSummary,
  deleteBackupById,
  executeInstanceLifecycle,
  getHostMetricsSummary,
  getRecentConsoleLogs,
  listBackupsSummary,
  listInstancesSummary,
  openBackupReadStream,
  queryOperationAudit,
  queryPluginAudit,
  resolveInstanceConnectTemplate,
  resolveInstanceEndpoints,
  sendSafeAnnouncement,
} from '../domain/panel-capabilities'
import {
  getManagedDaemonStatus,
  OFFICIAL_PLUGIN_DAEMON_PROFILE,
  queryManagedDaemon,
  reloadManagedDaemon,
  startManagedDaemon,
  stopManagedDaemon,
} from '../infra/managed-daemon/supervisor'
import { probeInstanceEndpoints } from '../infra/network/port-probe'
import { sendInstanceContainerCommand } from '../modules/instance/container-lifecycle'
import { subscribePanelEvent } from '../modules/notify/events'
import { executePlayerKick, queryInstanceOnlineRoster } from '../modules/player/index'
import { loadServerConfig } from '../shared/config'
import { getGameInstanceById, listGameInstances } from '../shared/db/index'
import { resolveLocalDstInstance } from '../shared/dst/local-dst-instance'
import { resolveHeaderToken } from '../shared/http/token'
import { redactSensitiveText } from '../shared/security/redactor'
import { safeHttpRequest } from '../shared/security/url-guard'
import { appendPluginAudit } from './audit-store'
import { pluginKvDelete, pluginKvGet, pluginKvList, pluginKvSet, readPluginConfigRaw } from './config-store'

/**
 * 插件能力服务：宿主向插件进程暴露的**唯一**入口。
 *
 * 安全不变量：
 * 1. **每插件独立随机令牌**：宿主为每个已启动插件签发独立令牌，`token -> pluginId` 由宿主权威维护；
 * 2. **绝不信任请求体 `pluginId`**：鉴权与审计一律以令牌绑定的真实身份为准；
 *    若请求体显式传了不一致的 `pluginId`，直接 403 拒绝并记 `denied` 审计（归属真实发起插件）；
 * 3. **能力按声明授予 + 每次调用留痕**：未声明能力拒绝 403 并记 `denied`。
 */

const MAX_FETCH_RESPONSE_BYTES = 2 * 1024 * 1024
const MAX_SCHEDULER_JOBS_PER_PLUGIN = 10
const MIN_SCHEDULER_INTERVAL_SEC = 30
const MAX_SCHEDULER_INTERVAL_SEC = 86_400
const SCHEDULER_JOB_ID_RE = /^[a-z][a-z0-9_-]{1,47}$/
const SSE_HEARTBEAT_MS = 25_000

export interface PluginCallbackEndpoint {
  port: number
  secret: string
}

export interface CapabilityContext {
  /** 插件 ID → 宿主已授予的能力集合 */
  grantedCapabilities: Map<string, Set<PluginCapability>>
  /** 按插件 ID 读取当前已装载的清单（用于 config默认值、network.allowedHosts 等策略校验） */
  getManifest?: (pluginId: string) => PluginManifest | undefined
  /** 按插件 ID 校验是否为官方签名或同源内置受信任插件（用于 daemon:managed-binary 二次鉴权） */
  isOfficialTrusted?: (pluginId: string) => boolean
}

export interface CapabilityServerHandle {
  /** 插件连接用的基址，形如 http://127.0.0.1:51234 */
  baseUrl: string
  /** 为指定插件签发（或轮换）独立一次性访问令牌 */
  issuePluginToken: (pluginId: string) => string
  /** 吊销指定插件的访问令牌并清理回调/定时器/SSE */
  revokePluginToken: (pluginId: string) => void
  /** 读取插件已登记的回环回调地址 */
  getCallback: (pluginId: string) => PluginCallbackEndpoint | null
  /** 关闭服务（面板退出时调用） */
  close: () => Promise<void>
}

type CapabilityOutcome = PluginAuditRecord['outcome']
type SpecialCapability = 'audit:self' | 'config:self' | 'runtime:self'
type RequiredCapability = PluginCapability | readonly PluginCapability[] | SpecialCapability

interface CapabilityEnvelope {
  ok: boolean
  data?: unknown
  error?: string
}

interface CapabilityRequest {
  pluginId?: string
  [key: string]: unknown
}

interface ScheduledJobEntry {
  jobId: string
  intervalSeconds: number
  description?: string
  timer: ReturnType<typeof setInterval>
}

function capabilityError(message: string, outcome: CapabilityOutcome = 'error'): CapabilityEnvelope & { outcome: CapabilityOutcome } {
  return { ok: false, error: message, outcome }
}

function resolveErrorStatus(body: unknown): number | undefined {
  if (!body || typeof body !== 'object' || (body as { ok?: unknown }).ok !== false) {
    return undefined
  }
  const outcome = (body as { outcome?: unknown }).outcome
  if (outcome === 'denied') {
    const message = String((body as { error?: unknown }).error ?? '')
    return message.startsWith('令牌无效') ? 401 : 403
  }
  return 400
}

function safeEqualString(expected: string, provided: string): boolean {
  if (expected.length !== provided.length) {
    return false
  }
  return timingSafeEqual(Buffer.from(expected), Buffer.from(provided))
}

function clamp(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.floor(value), min), max)
}

async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<{ ok: true, text: string } | { ok: false, message: string }> {
  if (!stream) {
    return { ok: true, text: '' }
  }
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return { ok: false, message: `响应体超过上限（最大 ${Math.round(maxBytes / 1024 / 1024)} MiB）` }
      }
      chunks.push(value)
    }
  }
  finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, text: new TextDecoder().decode(merged) }
}

export interface StartCapabilityServerOptions {
  /** 审计写盘失败时的回调（宿主日志）：审计失败不能影响能力调用本身 */
  onAuditError?: (error: Error) => void
}

export async function startCapabilityServer(
  context: CapabilityContext,
  options: StartCapabilityServerOptions = {},
): Promise<CapabilityServerHandle> {
  const tokenToPluginId = new Map<string, string>()
  const pluginIdToToken = new Map<string, string>()
  const callbacks = new Map<string, PluginCallbackEndpoint>()
  const schedulers = new Map<string, Map<string, ScheduledJobEntry>>()
  const sseCleanups = new Map<string, Set<() => void>>()

  const app: FastifyInstance = Fastify({ logger: false, bodyLimit: 1024 * 1024 })

  function cleanupPluginResources(pluginId: string): void {
    callbacks.delete(pluginId)
    const jobs = schedulers.get(pluginId)
    if (jobs) {
      for (const job of jobs.values()) {
        clearInterval(job.timer)
      }
      schedulers.delete(pluginId)
    }
    const cleanups = sseCleanups.get(pluginId)
    if (cleanups) {
      for (const fn of cleanups) {
        try {
          fn()
        }
        catch {
          // 忽略单个流关闭异常
        }
      }
      sseCleanups.delete(pluginId)
    }
  }

  function issuePluginToken(pluginId: string): string {
    const previous = pluginIdToToken.get(pluginId)
    if (previous) {
      tokenToPluginId.delete(previous)
    }
    cleanupPluginResources(pluginId)
    const nextToken = randomBytes(32).toString('hex')
    tokenToPluginId.set(nextToken, pluginId)
    pluginIdToToken.set(pluginId, nextToken)
    return nextToken
  }

  function revokePluginToken(pluginId: string): void {
    const existing = pluginIdToToken.get(pluginId)
    if (existing) {
      tokenToPluginId.delete(existing)
      pluginIdToToken.delete(pluginId)
    }
    cleanupPluginResources(pluginId)
  }

  function resolvePluginIdByToken(providedToken: string | undefined): string | null {
    if (!providedToken) {
      return null
    }
    let matchedPluginId: string | null = null
    for (const [token, pluginId] of tokenToPluginId.entries()) {
      if (safeEqualString(token, providedToken)) {
        matchedPluginId = pluginId
      }
    }
    return matchedPluginId
  }

  const tokenOf = (request: { headers: Record<string, unknown> }) => {
    const custom = request.headers['x-bsp-plugin-token'] ?? request.headers['x-gsh-plugin-token']
    if (typeof custom === 'string' && custom.trim()) {
      return custom.trim()
    }
    const header = resolveHeaderToken(request.headers)
    return header || undefined
  }

  app.addHook('onSend', async (_request, reply, payload) => {
    if (typeof payload === 'string' && reply.statusCode === 200) {
      try {
        const status = resolveErrorStatus(JSON.parse(payload))
        if (status) {
          reply.code(status)
        }
      }
      catch {
        // 非 JSON 响应（如流式备份下载）保持原状
      }
    }
    return payload
  })

  function checkCapabilityGranted(pluginId: string, required: RequiredCapability): { ok: true, auditLabel: string } | { ok: false, auditLabel: string, message: string } {
    if (required === 'audit:self' || required === 'config:self' || required === 'runtime:self') {
      return { ok: true, auditLabel: required }
    }
    const granted = context.grantedCapabilities.get(pluginId)
    if (Array.isArray(required)) {
      const label = required.join('|')
      if (granted && required.some(cap => granted.has(cap))) {
        return { ok: true, auditLabel: label }
      }
      return {
        ok: false,
        auditLabel: label,
        message: granted ? '未授予能力' : '插件未在运行或已被停用',
      }
    }
    const cap = required as PluginCapability
    if (granted && granted.has(cap)) {
      return { ok: true, auditLabel: cap }
    }
    return {
      ok: false,
      auditLabel: cap,
      message: granted ? '未授予能力' : '插件未在运行或已被停用',
    }
  }

  /**
   * 统一处理「独立令牌认证 → 防伪造身份校验 → 能力判定 → 执行 → 审计」。
   */
  async function withAudit<T extends CapabilityEnvelope>(input: {
    providedToken: string | undefined
    body: CapabilityRequest
    auditParams?: Record<string, unknown>
    capability: RequiredCapability
    action: string
    exec: (authenticatedPluginId: string) => Promise<T> | T
  }): Promise<T | (CapabilityEnvelope & { outcome: CapabilityOutcome })> {
    const startedAt = Date.now()
    const authenticatedPluginId = resolvePluginIdByToken(input.providedToken)

    if (!authenticatedPluginId) {
      return capabilityError('令牌无效：请使用宿主注入的 BSP_PLUGIN_TOKEN', 'denied')
    }

    const claimedPluginId = typeof input.body.pluginId === 'string' ? input.body.pluginId.trim() : ''
    const auditLabel = Array.isArray(input.capability) ? input.capability.join('|') : String(input.capability)

    if (claimedPluginId && claimedPluginId !== authenticatedPluginId) {
      app.log.warn(
        { authenticatedPluginId, claimedPluginId, capability: auditLabel, action: input.action },
        '插件试图在请求体中伪造其它 pluginId，已拒绝',
      )
      appendPluginAudit({
        pluginId: authenticatedPluginId,
        capability: auditLabel,
        action: input.action,
        params: input.auditParams ?? input.body,
        outcome: 'denied',
        message: `禁止伪造 pluginId（请求体声明 ${claimedPluginId}，令牌归属 ${authenticatedPluginId}）`,
        durationMs: Date.now() - startedAt,
        onError: options.onAuditError,
      })
      return capabilityError('请求体中的 pluginId 与当前令牌身份不符，已拒绝', 'denied')
    }

    const check = checkCapabilityGranted(authenticatedPluginId, input.capability)
    if (!check.ok) {
      app.log.warn({ pluginId: authenticatedPluginId, capability: check.auditLabel, action: input.action }, '插件请求了未授予的能力')
      appendPluginAudit({
        pluginId: authenticatedPluginId,
        capability: check.auditLabel,
        action: input.action,
        params: input.auditParams ?? input.body,
        outcome: 'denied',
        message: check.message,
        durationMs: Date.now() - startedAt,
        onError: options.onAuditError,
      })
      return capabilityError(
        `未授予能力：${check.auditLabel}。请在插件清单中声明并在面板中启用。`,
        'denied',
      )
    }

    try {
      const result = await input.exec(authenticatedPluginId)
      const outcome: CapabilityOutcome = result.ok ? 'ok' : 'error'
      appendPluginAudit({
        pluginId: authenticatedPluginId,
        capability: check.auditLabel,
        action: input.action,
        params: input.auditParams ?? input.body,
        outcome,
        message: result.ok ? null : (result.error ?? '执行失败'),
        durationMs: Date.now() - startedAt,
        onError: options.onAuditError,
      })
      return result
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      appendPluginAudit({
        pluginId: authenticatedPluginId,
        capability: check.auditLabel,
        action: input.action,
        params: input.auditParams ?? input.body,
        outcome: 'error',
        message,
        durationMs: Date.now() - startedAt,
        onError: options.onAuditError,
      })
      return capabilityError(message)
    }
  }

  // ── 既有 v1 能力路由（语义保持 100% 不变）──────────────────────────────
  app.post('/capabilities/instances', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest,
    capability: 'instances:read',
    action: 'instances:list',
    exec: async () => ({
      ok: true,
      data: await listInstancesSummary(),
    }),
  }))

  app.post('/capabilities/metrics', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest,
    capability: 'metrics:read',
    action: 'metrics:host',
    exec: () => ({
      ok: true,
      data: getHostMetricsSummary(),
    }),
  }))

  app.post('/capabilities/console', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { instanceId?: string, lines?: number },
    capability: 'console:read',
    action: 'console:recent',
    exec: async () => {
      const body = (request.body ?? {}) as CapabilityRequest & { instanceId?: string, lines?: number }
      const instanceId = typeof body.instanceId === 'string' ? body.instanceId.trim() : ''
      if (!instanceId) {
        return capabilityError('缺少 instanceId')
      }
      const result = await getRecentConsoleLogs(instanceId, body.lines)
      if (!result.ok) {
        return capabilityError(result.message)
      }
      return {
        ok: true,
        data: {
          instanceId: result.instanceId,
          lines: result.lines.map(row => ({ stream: row.stream, at: row.at, text: row.text })),
        },
      }
    },
  }))

  app.post('/capabilities/lifecycle', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { instanceId?: string, operation?: string },
    capability: 'instances:lifecycle',
    action: 'lifecycle:execute',
    exec: async () => {
      const body = (request.body ?? {}) as CapabilityRequest & { instanceId?: string, operation?: string }
      const instanceId = typeof body.instanceId === 'string' ? body.instanceId.trim() : ''
      const operation = typeof body.operation === 'string' ? body.operation.trim() : ''
      if (!instanceId) {
        return capabilityError('缺少 instanceId')
      }
      if (!['start', 'stop', 'restart'].includes(operation)) {
        return capabilityError('operation 只能是 start、stop 或 restart')
      }
      const result = await executeInstanceLifecycle(app, instanceId, operation as 'start' | 'stop' | 'restart')
      return result.ok
        ? { ok: true, data: { instanceId, operation, message: result.message } }
        : capabilityError(result.message)
    },
  }))

  app.post('/capabilities/backups', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { instanceId?: string },
    capability: 'backups:read',
    action: 'backups:list',
    exec: async () => {
      const body = (request.body ?? {}) as CapabilityRequest & { instanceId?: string }
      const instanceId = typeof body.instanceId === 'string' && body.instanceId.trim() ? body.instanceId.trim() : undefined
      return {
        ok: true,
        data: await listBackupsSummary(instanceId),
      }
    },
  }))

  app.get('/capabilities/backups/:backupId/stream', async (request, reply) => {
    const startedAt = Date.now()
    const providedToken = tokenOf(request)
    const authenticatedPluginId = resolvePluginIdByToken(providedToken)
    if (!authenticatedPluginId) {
      return reply.status(401).send(capabilityError('令牌无效：请使用宿主注入的 BSP_PLUGIN_TOKEN', 'denied'))
    }
    const granted = context.grantedCapabilities.get(authenticatedPluginId)
    if (!granted || !granted.has('backups:read')) {
      appendPluginAudit({
        pluginId: authenticatedPluginId,
        capability: 'backups:read',
        action: 'backups:stream',
        params: request.params,
        outcome: 'denied',
        message: granted ? '未授予能力' : '插件未在运行或已被停用',
        durationMs: Date.now() - startedAt,
        onError: options.onAuditError,
      })
      return reply.status(403).send(capabilityError('未授予能力：backups:read。请在插件清单中声明并在面板中启用。', 'denied'))
    }
    const backupId = String((request.params as { backupId?: string }).backupId ?? '').trim()
    if (!backupId) {
      return reply.status(400).send(capabilityError('缺少 backupId'))
    }
    const opened = await openBackupReadStream(backupId)
    if (!opened.ok) {
      appendPluginAudit({
        pluginId: authenticatedPluginId,
        capability: 'backups:read',
        action: 'backups:stream',
        params: { backupId },
        outcome: 'error',
        message: opened.message,
        durationMs: Date.now() - startedAt,
        onError: options.onAuditError,
      })
      return reply.status(opened.code === 'NOT_FOUND' || opened.code === 'FILE_MISSING' ? 404 : 400).send(capabilityError(opened.message))
    }
    appendPluginAudit({
      pluginId: authenticatedPluginId,
      capability: 'backups:read',
      action: 'backups:stream',
      params: { backupId, sizeBytes: opened.data.sizeBytes },
      outcome: 'ok',
      message: null,
      durationMs: Date.now() - startedAt,
      onError: options.onAuditError,
    })
    reply.header('Content-Type', 'application/gzip')
    reply.header('Content-Length', String(opened.data.sizeBytes))
    reply.header('Content-Disposition', `attachment; filename="${opened.data.fileName.replace(/["\\\r\n]/g, '_')}"`)
    return reply.send(opened.data.stream)
  })

  app.post('/capabilities/backups/create', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { instanceId?: string, note?: string },
    capability: 'backups:write',
    action: 'backups:create',
    exec: async (authenticatedPluginId) => {
      const body = (request.body ?? {}) as CapabilityRequest & { instanceId?: string, note?: string }
      const instanceId = typeof body.instanceId === 'string' ? body.instanceId.trim() : ''
      if (!instanceId) {
        return capabilityError('缺少 instanceId')
      }
      const result = await createBackupSummary({
        instanceId,
        note: typeof body.note === 'string' ? body.note : undefined,
        createdBy: `plugin:${authenticatedPluginId}`,
      })
      return result.ok
        ? { ok: true, data: { backupId: result.backupId, fileName: result.fileName, sizeBytes: result.sizeBytes } }
        : capabilityError(result.message ?? '创建备份失败')
    },
  }))

  app.post('/capabilities/backups/delete', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { backupId?: string },
    capability: 'backups:delete',
    action: 'backups:delete',
    exec: async () => {
      const body = (request.body ?? {}) as CapabilityRequest & { backupId?: string }
      const backupId = typeof body.backupId === 'string' ? body.backupId.trim() : ''
      if (!backupId) {
        return capabilityError('缺少 backupId')
      }
      const result = await deleteBackupById(backupId)
      if (!result.ok) {
        return capabilityError(result.message ?? '删除备份失败')
      }
      return {
        ok: true,
        data: { backupId, fileRemoved: result.fileRemoved ?? false, message: result.message ?? null },
      }
    },
  }))

  app.post('/capabilities/operations', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { account?: string, limit?: number },
    capability: 'operations:read',
    action: 'operations:list',
    exec: () => {
      const body = (request.body ?? {}) as CapabilityRequest & { account?: string, limit?: number }
      const account = typeof body.account === 'string' && body.account.trim() ? body.account.trim() : undefined
      return {
        ok: true,
        data: queryOperationAudit({ account, limit: body.limit }),
      }
    },
  }))

  app.post('/capabilities/audit', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { limit?: number },
    capability: 'audit:self',
    action: 'audit:self',
    exec: (authenticatedPluginId) => {
      const body = (request.body ?? {}) as CapabilityRequest & { limit?: number }
      return {
        ok: true,
        data: queryPluginAudit({ pluginId: authenticatedPluginId, limit: body.limit }),
      }
    },
  }))

  // ── v2 新增能力路由 ──────────────────────────────────────────────────────
  app.post('/capabilities/config/get', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest,
    capability: 'config:self',
    action: 'config:get',
    exec: (authenticatedPluginId) => {
      const manifest = context.getManifest?.(authenticatedPluginId)
      return {
        ok: true,
        data: readPluginConfigRaw(authenticatedPluginId, manifest?.configSchema),
      }
    },
  }))

  app.post('/capabilities/kv/get', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { key?: string },
    capability: 'storage:kv',
    action: 'kv:get',
    exec: (authenticatedPluginId) => {
      const body = (request.body ?? {}) as CapabilityRequest & { key?: string }
      const key = typeof body.key === 'string' ? body.key.trim() : ''
      const res = pluginKvGet(authenticatedPluginId, key)
      return res.ok ? { ok: true, data: { key, value: res.value } } : capabilityError(res.message)
    },
  }))

  app.post('/capabilities/kv/set', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { key?: string, value?: unknown, encrypt?: boolean },
    auditParams: {
      key: (request.body as { key?: unknown } | undefined)?.key ?? '',
      encrypted: Boolean((request.body as { encrypt?: unknown } | undefined)?.encrypt),
    },
    capability: 'storage:kv',
    action: 'kv:set',
    exec: (authenticatedPluginId) => {
      const body = (request.body ?? {}) as CapabilityRequest & { key?: string, value?: unknown, encrypt?: boolean }
      const key = typeof body.key === 'string' ? body.key.trim() : ''
      const res = pluginKvSet(authenticatedPluginId, key, body.value, { encrypt: Boolean(body.encrypt) })
      return res.ok ? { ok: true, data: { key, saved: true } } : capabilityError(res.message)
    },
  }))

  app.post('/capabilities/kv/delete', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { key?: string },
    capability: 'storage:kv',
    action: 'kv:delete',
    exec: (authenticatedPluginId) => {
      const body = (request.body ?? {}) as CapabilityRequest & { key?: string }
      const key = typeof body.key === 'string' ? body.key.trim() : ''
      const res = pluginKvDelete(authenticatedPluginId, key)
      return res.ok ? { ok: true, data: { key, deleted: res.deleted } } : capabilityError(res.message)
    },
  }))

  app.post('/capabilities/kv/list', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { prefix?: string },
    capability: 'storage:kv',
    action: 'kv:list',
    exec: (authenticatedPluginId) => {
      const body = (request.body ?? {}) as CapabilityRequest & { prefix?: string }
      const prefix = typeof body.prefix === 'string' && body.prefix ? body.prefix : undefined
      return { ok: true, data: { keys: pluginKvList(authenticatedPluginId, prefix) } }
    },
  }))

  app.get('/capabilities/events/stream', async (request, reply) => {
    const startedAt = Date.now()
    const providedToken = tokenOf(request)
    const authenticatedPluginId = resolvePluginIdByToken(providedToken)
    if (!authenticatedPluginId) {
      return reply.status(401).send(capabilityError('令牌无效：请使用宿主注入的 BSP_PLUGIN_TOKEN', 'denied'))
    }
    const check = checkCapabilityGranted(authenticatedPluginId, 'events:subscribe')
    if (!check.ok) {
      appendPluginAudit({
        pluginId: authenticatedPluginId,
        capability: 'events:subscribe',
        action: 'events:stream',
        params: request.query as Record<string, unknown> ?? {},
        outcome: 'denied',
        message: check.message,
        durationMs: Date.now() - startedAt,
        onError: options.onAuditError,
      })
      return reply.status(403).send(capabilityError('未授予能力：events:subscribe。请在插件清单中声明并在面板中启用。', 'denied'))
    }

    const query = (request.query ?? {}) as { types?: string }
    const allowedTypes = query.types
      ? new Set(query.types.split(',').map(item => item.trim()).filter(Boolean))
      : null

    appendPluginAudit({
      pluginId: authenticatedPluginId,
      capability: 'events:subscribe',
      action: 'events:stream',
      params: { types: query.types ?? '*' },
      outcome: 'ok',
      message: null,
      durationMs: Date.now() - startedAt,
      onError: options.onAuditError,
    })

    reply.hijack()
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
    })
    reply.raw.write(': connected\n\n')

    let closed = false
    const unsubscribe = subscribePanelEvent((event) => {
      if (closed) return
      if (allowedTypes && !allowedTypes.has(event.type)) return
      try {
        reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      }
      catch {
        cleanup()
      }
    })
    const heartbeat = setInterval(() => {
      if (closed) return
      try {
        reply.raw.write(': ping\n\n')
      }
      catch {
        cleanup()
      }
    }, SSE_HEARTBEAT_MS)
    heartbeat.unref?.()

    const cleanup = () => {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      unsubscribe()
      const bucket = sseCleanups.get(authenticatedPluginId)
      if (bucket) {
        bucket.delete(cleanup)
        if (bucket.size === 0) sseCleanups.delete(authenticatedPluginId)
      }
      try {
        if (!reply.raw.writableEnded) reply.raw.end()
      }
      catch {
        // 忽略关闭异常
      }
    }

    let bucket = sseCleanups.get(authenticatedPluginId)
    if (!bucket) {
      bucket = new Set()
      sseCleanups.set(authenticatedPluginId, bucket)
    }
    bucket.add(cleanup)
    request.raw.once('close', cleanup)
    request.raw.once('error', cleanup)
  })

  app.post('/capabilities/http/fetch', async (request) => {
    const rawBody = (request.body ?? {}) as CapabilityRequest & {
      url?: string
      method?: string
      headers?: Record<string, string>
      body?: string
      timeoutMs?: number
    }
    const rawUrl = typeof rawBody.url === 'string' ? rawBody.url.trim() : ''
    const method = (typeof rawBody.method === 'string' ? rawBody.method.trim().toUpperCase() : 'GET') as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD'
    return withAudit({
      providedToken: tokenOf(request),
      body: rawBody,
      auditParams: {
        method,
        url: redactSensitiveText(rawUrl).text.slice(0, 240),
      },
      capability: 'network:outbound',
      action: 'http:fetch',
      exec: async (authenticatedPluginId) => {
        if (!rawUrl) {
          return capabilityError('缺少 url')
        }
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(method)) {
          return capabilityError('不支持的 HTTP 方法')
        }
        const manifest = context.getManifest?.(authenticatedPluginId)
        const headers: Record<string, string> = {}
        if (rawBody.headers && typeof rawBody.headers === 'object') {
          for (const [key, value] of Object.entries(rawBody.headers)) {
            if (typeof value === 'string' && key.toLowerCase() !== 'host') {
              headers[key] = value
            }
          }
        }
        const response = await safeHttpRequest(rawUrl, {
          method,
          headers,
          body: typeof rawBody.body === 'string' ? rawBody.body : undefined,
          timeoutMs: clamp(Number(rawBody.timeoutMs), 1000, 30_000, 10_000),
          allowLocalAddress: Boolean(manifest?.network?.allowLocal),
          useSystemProxy: false,
          allowedHosts: manifest?.network?.allowedHosts,
        })
        const content = await readStreamWithLimit(response.body, MAX_FETCH_RESPONSE_BYTES)
        if (!content.ok) {
          return capabilityError(content.message)
        }
        const resHeaders: Record<string, string> = {}
        response.headers.forEach((val, key) => {
          resHeaders[key] = val
        })
        return {
          ok: true,
          data: {
            ok: response.ok,
            status: response.status,
            statusText: response.statusText,
            headers: resHeaders,
            body: content.text,
          },
        }
      },
    })
  })

  app.post('/capabilities/console/announce', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { instanceId?: string, message?: string },
    capability: ['console:announce', 'console:write'],
    action: 'console:announce',
    exec: async () => {
      const body = (request.body ?? {}) as CapabilityRequest & { instanceId?: string, message?: string }
      const instanceId = typeof body.instanceId === 'string' ? body.instanceId.trim() : ''
      const message = typeof body.message === 'string' ? body.message : ''
      if (!instanceId || !message.trim()) {
        return capabilityError('缺少 instanceId 或 message')
      }
      const res = await sendSafeAnnouncement(instanceId, message)
      return res.ok ? { ok: true, data: { message: res.message } } : capabilityError(res.message)
    },
  }))

  app.post('/capabilities/console/exec-raw', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { instanceId?: string, command?: string, shard?: string },
    capability: 'console:write',
    action: 'console:exec-raw',
    exec: async () => {
      const body = (request.body ?? {}) as CapabilityRequest & { instanceId?: string, command?: string, shard?: string }
      const instanceId = typeof body.instanceId === 'string' ? body.instanceId.trim() : ''
      const command = typeof body.command === 'string' ? body.command : ''
      const shard = typeof body.shard === 'string' && body.shard.trim() ? body.shard.trim() : 'master'
      if (!instanceId || !command.trim()) {
        return capabilityError('缺少 instanceId 或 command')
      }
      const res = await sendInstanceContainerCommand(instanceId, command, shard)
      return res.ok
        ? { ok: true, data: { sent: true, instanceId, shard } }
        : capabilityError(res.message ?? '控制台命令发送失败')
    },
  }))

  app.post('/capabilities/players/online', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { instanceId?: string },
    capability: 'players:read',
    action: 'players:online',
    exec: async () => {
      const body = (request.body ?? {}) as CapabilityRequest & { instanceId?: string }
      const instanceId = typeof body.instanceId === 'string' ? body.instanceId.trim() : ''
      if (!instanceId) {
        return capabilityError('缺少 instanceId')
      }
      const resolved = await resolveLocalDstInstance(instanceId, { id: 'plugin-players', headers: {} } as never)
      if (!resolved.ok) {
        return capabilityError(resolved.error.error || '实例不可用')
      }
      return {
        ok: true,
        data: await queryInstanceOnlineRoster(resolved.instance),
      }
    },
  }))

  app.post('/capabilities/players/kick', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { instanceId?: string, kuId?: string, worldId?: string },
    capability: 'players:kick',
    action: 'players:kick',
    exec: async () => {
      const body = (request.body ?? {}) as CapabilityRequest & { instanceId?: string, kuId?: string, worldId?: string }
      const instanceId = typeof body.instanceId === 'string' ? body.instanceId.trim() : ''
      const kuId = typeof body.kuId === 'string' ? body.kuId.trim() : ''
      const worldId = typeof body.worldId === 'string' && body.worldId.trim() ? body.worldId.trim() : undefined
      if (!instanceId || !kuId) {
        return capabilityError('缺少 instanceId 或 kuId')
      }
      const res = await executePlayerKick({ instanceId, kuId, requestedWorld: worldId, logger: app.log })
      return res.ok
        ? { ok: true, data: { verified: res.verified, message: res.message } }
        : capabilityError(res.message)
    },
  }))

  app.post('/capabilities/runtime/register-callback', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { port?: number, secret?: string },
    auditParams: { port: (request.body as { port?: unknown } | undefined)?.port ?? null },
    capability: 'runtime:self',
    action: 'runtime:register-callback',
    exec: (authenticatedPluginId) => {
      const body = (request.body ?? {}) as CapabilityRequest & { port?: number, secret?: string }
      const port = Number(body.port)
      const secret = typeof body.secret === 'string' ? body.secret.trim() : ''
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return capabilityError('回调端口必须为 1-65535 的整数')
      }
      if (secret.length < 16 || secret.length > 128) {
        return capabilityError('回调密钥长度须在 16-128 之间')
      }
      callbacks.set(authenticatedPluginId, { port, secret })
      return { ok: true, data: { registered: true, port } }
    },
  }))

  app.post('/capabilities/scheduler/register', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { jobId?: string, intervalSeconds?: number, description?: string },
    capability: 'scheduler:manage',
    action: 'scheduler:register',
    exec: (authenticatedPluginId) => {
      const body = (request.body ?? {}) as CapabilityRequest & { jobId?: string, intervalSeconds?: number, description?: string }
      const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : ''
      const intervalSeconds = Number(body.intervalSeconds)
      if (!SCHEDULER_JOB_ID_RE.test(jobId)) {
        return capabilityError('jobId 须以小写字母开头，仅含小写字母、数字、_ 或 -，长度 2-48')
      }
      if (!Number.isInteger(intervalSeconds) || intervalSeconds < MIN_SCHEDULER_INTERVAL_SEC || intervalSeconds > MAX_SCHEDULER_INTERVAL_SEC) {
        return capabilityError(`intervalSeconds 须为 ${MIN_SCHEDULER_INTERVAL_SEC}-${MAX_SCHEDULER_INTERVAL_SEC} 之间的整数`)
      }
      let jobs = schedulers.get(authenticatedPluginId)
      if (!jobs) {
        jobs = new Map()
        schedulers.set(authenticatedPluginId, jobs)
      }
      if (!jobs.has(jobId) && jobs.size >= MAX_SCHEDULER_JOBS_PER_PLUGIN) {
        return capabilityError(`单插件最多注册 ${MAX_SCHEDULER_JOBS_PER_PLUGIN} 个托管定时任务`)
      }
      const existing = jobs.get(jobId)
      if (existing) {
        clearInterval(existing.timer)
      }
      const timer = setInterval(() => {
        const cb = callbacks.get(authenticatedPluginId)
        if (!cb) return
        void fetch(`http://127.0.0.1:${cb.port}/__bsp/schedule/${encodeURIComponent(jobId)}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-bsp-callback-secret': cb.secret,
          },
          body: JSON.stringify({ jobId, triggeredAt: new Date().toISOString() }),
          signal: AbortSignal.timeout(10_000),
          redirect: 'error',
        }).catch(() => undefined)
      }, intervalSeconds * 1000)
      timer.unref?.()
      jobs.set(jobId, {
        jobId,
        intervalSeconds,
        description: typeof body.description === 'string' ? body.description.slice(0, 120) : undefined,
        timer,
      })
      return { ok: true, data: { jobId, intervalSeconds, registered: true } }
    },
  }))

  app.post('/capabilities/scheduler/remove', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { jobId?: string },
    capability: 'scheduler:manage',
    action: 'scheduler:remove',
    exec: (authenticatedPluginId) => {
      const body = (request.body ?? {}) as CapabilityRequest & { jobId?: string }
      const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : ''
      const jobs = schedulers.get(authenticatedPluginId)
      const hit = jobs?.get(jobId)
      if (!hit) {
        return { ok: true, data: { jobId, removed: false } }
      }
      clearInterval(hit.timer)
      jobs!.delete(jobId)
      return { ok: true, data: { jobId, removed: true } }
    },
  }))

  app.post('/capabilities/scheduler/list', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest,
    capability: 'scheduler:manage',
    action: 'scheduler:list',
    exec: (authenticatedPluginId) => {
      const jobs = schedulers.get(authenticatedPluginId)
      const items = jobs
        ? [...jobs.values()].map(job => ({
            jobId: job.jobId,
            intervalSeconds: job.intervalSeconds,
            description: job.description ?? null,
          }))
        : []
      return { ok: true, data: { jobs: items } }
    },
  }))

  // ── 通用外网联机与受控守护进程能力路由 ───────────────────────────────────
  app.post('/capabilities/instances/endpoints', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest & { instanceId?: string },
    capability: 'instances:endpoints',
    action: 'instances:endpoints',
    exec: async () => {
      const body = (request.body ?? {}) as CapabilityRequest & { instanceId?: string }
      const targetId = typeof body.instanceId === 'string' && body.instanceId.trim() ? body.instanceId.trim() : undefined
      const instances = targetId
        ? (() => getGameInstanceById(targetId).then(item => (item ? [item] : [])))()
        : listGameInstances()
      const rows = await instances
      const data = await Promise.all(
        rows.map(async (inst) => {
          const input = {
            id: inst.id,
            gameCode: inst.gameCode,
            installPath: (inst as { installPath?: string | null }).installPath ?? null,
            gamePort: inst.gamePort ?? null,
            queryPort: inst.queryPort ?? null,
            rconPort: (inst as { rconPort?: number | null }).rconPort ?? null,
          }
          const endpoints = resolveInstanceEndpoints(input)
          const probed = await probeInstanceEndpoints({ id: inst.id, status: inst.status }, endpoints)
          const connectTemplate = resolveInstanceConnectTemplate(input, endpoints)
          return {
            instanceId: inst.id,
            name: inst.name,
            gameCode: inst.gameCode,
            status: inst.status,
            endpoints: probed,
            connectTemplate,
          }
        }),
      )
      return { ok: true, data }
    },
  }))

  app.post('/capabilities/host/firewall-status', async request => withAudit({
    providedToken: tokenOf(request),
    body: (request.body ?? {}) as CapabilityRequest,
    capability: 'host:firewall-status',
    action: 'host:firewall-status',
    exec: () => {
      const cfg = loadServerConfig()
      const isWindows = process.platform === 'win32'
      const hintCommand = isWindows
        ? null
        : cfg.runtimeMode === 'docker'
          ? '若宿主机启用防火墙，请放行实例对应的 UDP/TCP 游戏端口入站流量。'
          : 'sudo ufw allow <端口>/udp  # firewalld: sudo firewall-cmd --permanent --add-port=<端口>/udp && sudo firewall-cmd --reload'
      return {
        ok: true,
        data: {
          platform: process.platform,
          runtimeMode: cfg.runtimeMode,
          hintCommand,
          supportsUac: isWindows && cfg.runtimeMode === 'desktop',
        },
      }
    },
  }))

  let capabilityListenPort = 0

  async function collectManagedGameForwardablePorts(): Promise<{
    allowedPorts: Set<string>
    blockedPorts: Set<number>
  }> {
    const serverCfg = loadServerConfig()
    const blockedPorts = new Set<number>([22, 3389])
    if (serverCfg.port > 0) blockedPorts.add(serverCfg.port)
    const publishedPort = Number.parseInt(process.env.BSP_PANEL_PUBLISHED_PORT ?? '', 10)
    if (Number.isInteger(publishedPort) && publishedPort > 0 && publishedPort <= 65535) {
      blockedPorts.add(publishedPort)
    }
    if (capabilityListenPort > 0) blockedPorts.add(capabilityListenPort)

    const allowedPorts = new Set<string>()
    const rows = await listGameInstances()
    for (const inst of rows) {
      const endpoints = resolveInstanceEndpoints({
        id: inst.id,
        gameCode: inst.gameCode,
        installPath: (inst as { installPath?: string | null }).installPath ?? null,
        gamePort: inst.gamePort ?? null,
        queryPort: inst.queryPort ?? null,
        rconPort: (inst as { rconPort?: number | null }).rconPort ?? null,
      })
      for (const ep of endpoints) {
        if (ep.exposure === 'internal') continue
        if (blockedPorts.has(ep.port)) continue
        allowedPorts.add(`${ep.protocol}:${ep.port}`)
      }
    }
    return { allowedPorts, blockedPorts }
  }

  function assertDaemonAccess(authenticatedPluginId: string, profileId: string): string | null {
    if (!context.isOfficialTrusted?.(authenticatedPluginId)) {
      return '仅官方受信任插件可调用受控原生守护进程'
    }
    const boundProfile = OFFICIAL_PLUGIN_DAEMON_PROFILE[authenticatedPluginId]
    if (!boundProfile || boundProfile !== profileId) {
      return `插件 ${authenticatedPluginId} 无权操作受控守护进程 ${profileId}`
    }
    return null
  }

  function buildDaemonAuditParams(profileId: string, cfg: Record<string, unknown>): Record<string, unknown> {
    if (profileId === 'frpc') {
      return {
        profileId,
        serverAddr: typeof cfg.serverAddr === 'string' ? cfg.serverAddr : '',
        serverPort: typeof cfg.serverPort === 'number' ? cfg.serverPort : 7000,
        protocol: typeof cfg.protocol === 'string' ? cfg.protocol : 'tcp',
        tlsEnable: cfg.tlsEnable !== false,
        proxyCount: Array.isArray(cfg.proxies) ? cfg.proxies.length : 0,
      }
    }
    return {
      profileId,
      mode: cfg.noTun === false ? 'tun' : 'no-tun',
      latencyFirst: Boolean(cfg.latencyFirst),
      disableP2p: Boolean(cfg.disableP2p),
      peerCount: Array.isArray(cfg.peers) ? cfg.peers.length : 0,
    }
  }

  app.post('/capabilities/daemon/status', async (request) => {
    const body = (request.body ?? {}) as CapabilityRequest & { profileId?: string }
    const profileId = typeof body.profileId === 'string' && body.profileId.trim() ? body.profileId.trim() : 'easytier'
    return withAudit({
      providedToken: tokenOf(request),
      body,
      auditParams: { profileId },
      capability: 'daemon:managed-binary',
      action: 'daemon:status',
      exec: async (authenticatedPluginId) => {
        const deny = assertDaemonAccess(authenticatedPluginId, profileId)
        if (deny) return capabilityError(deny, 'denied')
        return { ok: true, data: await getManagedDaemonStatus(profileId) }
      },
    })
  })

  app.post('/capabilities/daemon/start', async (request) => {
    const body = (request.body ?? {}) as CapabilityRequest & { profileId?: string, config?: Record<string, unknown> }
    const profileId = typeof body.profileId === 'string' && body.profileId.trim() ? body.profileId.trim() : 'easytier'
    const cfg = (body.config && typeof body.config === 'object') ? body.config : {}
    return withAudit({
      providedToken: tokenOf(request),
      body,
      auditParams: buildDaemonAuditParams(profileId, cfg),
      capability: 'daemon:managed-binary',
      action: 'daemon:start',
      exec: async (authenticatedPluginId) => {
        const deny = assertDaemonAccess(authenticatedPluginId, profileId)
        if (deny) return capabilityError(deny, 'denied')
        const startOpts = profileId === 'frpc' ? await collectManagedGameForwardablePorts() : undefined
        const started = await startManagedDaemon(profileId, cfg, startOpts)
        return started.ok ? { ok: true, data: started.status } : capabilityError(started.message)
      },
    })
  })

  app.post('/capabilities/daemon/reload', async (request) => {
    const body = (request.body ?? {}) as CapabilityRequest & { profileId?: string, config?: Record<string, unknown> }
    const profileId = typeof body.profileId === 'string' && body.profileId.trim() ? body.profileId.trim() : 'frpc'
    const cfg = (body.config && typeof body.config === 'object') ? body.config : {}
    return withAudit({
      providedToken: tokenOf(request),
      body,
      auditParams: buildDaemonAuditParams(profileId, cfg),
      capability: 'daemon:managed-binary',
      action: 'daemon:reload',
      exec: async (authenticatedPluginId) => {
        const deny = assertDaemonAccess(authenticatedPluginId, profileId)
        if (deny) return capabilityError(deny, 'denied')
        const reloadOpts = profileId === 'frpc' ? await collectManagedGameForwardablePorts() : undefined
        const reloaded = await reloadManagedDaemon(profileId, cfg, reloadOpts)
        if (!reloaded.ok) {
          return reloaded.requiresRestart
            ? { ok: false, error: reloaded.message, data: { requiresRestart: true } }
            : capabilityError(reloaded.message)
        }
        return { ok: true, data: reloaded.status }
      },
    })
  })

  app.post('/capabilities/daemon/stop', async (request) => {
    const body = (request.body ?? {}) as CapabilityRequest & { profileId?: string }
    const profileId = typeof body.profileId === 'string' && body.profileId.trim() ? body.profileId.trim() : 'easytier'
    return withAudit({
      providedToken: tokenOf(request),
      body,
      auditParams: { profileId },
      capability: 'daemon:managed-binary',
      action: 'daemon:stop',
      exec: async (authenticatedPluginId) => {
        const deny = assertDaemonAccess(authenticatedPluginId, profileId)
        if (deny) return capabilityError(deny, 'denied')
        const stopped = await stopManagedDaemon(profileId)
        return { ok: true, data: stopped.status }
      },
    })
  })

  app.post('/capabilities/daemon/query', async (request) => {
    const body = (request.body ?? {}) as CapabilityRequest & { profileId?: string, subcommand?: string }
    const profileId = typeof body.profileId === 'string' && body.profileId.trim() ? body.profileId.trim() : 'easytier'
    const subcommand = typeof body.subcommand === 'string' ? body.subcommand.trim() : ''
    return withAudit({
      providedToken: tokenOf(request),
      body,
      auditParams: { profileId, subcommand },
      capability: 'daemon:managed-binary',
      action: 'daemon:query',
      exec: async (authenticatedPluginId) => {
        const deny = assertDaemonAccess(authenticatedPluginId, profileId)
        if (deny) return capabilityError(deny, 'denied')
        const queried = await queryManagedDaemon(profileId, subcommand)
        return queried.ok ? { ok: true, data: queried.data } : capabilityError(queried.message)
      },
    })
  })

  /** 健康检查：插件可用它确认宿主能力服务还在，也便于排障 */
  app.get('/capabilities/ping', async () => ({ ok: true, host: 'bubblesharkpanel' }))

  await app.listen({ host: '127.0.0.1', port: 0 })
  const address = app.server.address()
  if (!address || typeof address === 'string') {
    await app.close()
    throw new Error('插件能力服务启动失败：拿不到监听端口')
  }
  capabilityListenPort = address.port
  app.log.info({ port: address.port }, '插件能力服务已就绪')

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    issuePluginToken,
    revokePluginToken,
    getCallback: pluginId => callbacks.get(pluginId) ?? null,
    close: () => {
      for (const pluginId of new Set([...pluginIdToToken.keys(), ...callbacks.keys(), ...schedulers.keys(), ...sseCleanups.keys()])) {
        cleanupPluginResources(pluginId)
      }
      tokenToPluginId.clear()
      pluginIdToToken.clear()
      return app.close()
    },
  }
}
