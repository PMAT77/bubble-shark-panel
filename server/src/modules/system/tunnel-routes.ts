import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Readable } from 'node:stream'
import { z } from 'zod'
import { ErrorCode } from '../../../../shared/constants/error-code'
import type {
  InstanceChannelFrp,
  InstanceTunnelInfo,
  TunnelAssetStatus,
  TunnelSharePayload,
  TunnelStatusSnapshot,
} from '../../../../shared/contracts/tunnel'
import type { FrpStatusSnapshot } from '../../../../shared/contracts/frp'
import { tunnelConfigPayloadSchema } from '../../../../shared/contracts/tunnel'
import { callFrpPluginJson, inspectOfficialFrpPlugin } from './frp-routes'
import {
  renderDirectCommand,
  resolveInstanceConnectTemplate,
  resolveInstanceEndpoints,
} from '../../domain/panel-capabilities'
import {
  getManagedAssetStatus,
  importManagedAssetArchive,
  startManagedAssetDownload,
} from '../../infra/managed-daemon/asset-manager'
import { detectTunAvailability } from '../../infra/managed-daemon/supervisor'
import { probeInstanceEndpoints } from '../../infra/network/port-probe'
import type { PluginRuntime } from '../../plugins/host'
import { scanPlugins, setPluginEnabled } from '../../plugins/registry'
import { loadServerConfig } from '../../shared/config'
import { getGameInstanceById } from '../../shared/db/index'
import { v1Fail, v1FromAuthError, v1Ok } from '../../shared/http/v1-response'
import { authorizeInstance, resolveAuthorizedContext } from './auth'

export const OFFICIAL_TUNNEL_PLUGIN_ID = 'official-easytier'
export const OFFICIAL_TUNNEL_PROFILE_ID = 'easytier'
const MAX_TUNNEL_ASSET_BYTES = 128 * 1024 * 1024

const instanceParamsSchema = z.object({
  instanceId: z.string().trim().min(1).max(128),
})

const guestConnectBodySchema = z.object({
  code: z.string().trim().min(1).max(2048),
  preferredMode: z.enum(['tun', 'no-tun']).optional(),
  disableP2p: z.boolean().optional(),
})

const hostStartBodySchema = tunnelConfigPayloadSchema.partial().optional()

const DEFAULT_CONFIG = {
  latencyFirst: true,
  disableP2p: false,
  preferredMode: 'no-tun' as const,
  customPeers: [] as string[],
  customSubnetOctet: null as number | null,
}

function buildFallbackSnapshot(
  pluginState: { installed: boolean, enabled: boolean, state: string | null },
  asset: TunnelAssetStatus,
  lastError: string | null = null,
): TunnelStatusSnapshot {
  const cfg = loadServerConfig()
  return {
    providerId: OFFICIAL_TUNNEL_PLUGIN_ID,
    providerKind: 'mesh-vpn',
    pluginInstalled: pluginState.installed,
    pluginEnabled: pluginState.enabled,
    pluginState: pluginState.state,
    running: false,
    role: null,
    mode: 'no-tun',
    virtualIp: null,
    connectIp: null,
    natType: null,
    natLabel: null,
    roomCodePreview: null,
    isCustomNodes: false,
    config: { ...DEFAULT_CONFIG },
    runtimeMode: cfg.runtimeMode,
    tunAvailable: detectTunAvailability(cfg.runtimeMode),
    asset,
    checks: [],
    peers: [],
    mappings: [],
    guestConnection: null,
    diagnosisHint: null,
    lastError,
    updatedAt: new Date().toISOString(),
  }
}

function inspectOfficialTunnelPlugin(runtime: PluginRuntime | null): {
  installed: boolean
  enabled: boolean
  state: string | null
} {
  const statuses = new Map((runtime?.listStatus() ?? []).map(item => [item.pluginId, item]))
  const scanned = scanPlugins({
    skipLicenseCheck: true,
    runtimeStatus: id => statuses.get(id),
  })
  const hit = scanned.items.find(item => item.id === OFFICIAL_TUNNEL_PLUGIN_ID)
  if (!hit) {
    return { installed: false, enabled: false, state: null }
  }
  return {
    installed: true,
    enabled: Boolean(hit.enabled),
    state: hit.runtime.state || hit.state,
  }
}

async function callTunnelPluginJson<T>(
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
  const proxied = await runtime.proxyExtRequest(OFFICIAL_TUNNEL_PLUGIN_ID, {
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
      message: parsed?.error || `联机插件响应异常（HTTP ${proxied.statusCode}）`,
    }
  }
  return { ok: true, data: (parsed?.data ?? parsed) as T }
}

function sendProxyResult(
  reply: FastifyReply,
  request: FastifyRequest,
  result: { ok: true, data: unknown } | { ok: false, statusCode: number, message: string },
  asset?: TunnelAssetStatus,
  pluginState?: { installed: boolean, enabled: boolean, state: string | null },
) {
  if (!result.ok) {
    const code = result.statusCode === 503
      ? ErrorCode.PLUGIN_RUNTIME_UNAVAILABLE
      : result.statusCode === 400
        ? ErrorCode.INVALID_PARAMS
        : ErrorCode.BUSINESS_RULE_VIOLATION
    return v1Fail(reply, result.message, code, request, result.statusCode)
  }
  if (asset && pluginState && result.data && typeof result.data === 'object') {
    return v1Ok(reply, {
      ...(result.data as Record<string, unknown>),
      pluginInstalled: pluginState.installed,
      pluginEnabled: pluginState.enabled,
      pluginState: pluginState.state,
      asset,
    }, request)
  }
  return v1Ok(reply, result.data, request)
}

/** 外网联机（EasyTier 一期 / 通用 UI 槽位）聚合路由 */
export function registerTunnelRoutes(app: FastifyInstance, getRuntime: () => PluginRuntime | null): void {
  if (!app.hasContentTypeParser('application/x-bsp-tunnel-asset')) {
    app.addContentTypeParser('application/x-bsp-tunnel-asset', (_request, payload, done) => {
      done(null, payload)
    })
  }

  app.get('/api/v1/tunnel/status', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:read' })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const runtime = getRuntime()
    const pluginState = inspectOfficialTunnelPlugin(runtime)
    const asset = await getManagedAssetStatus(OFFICIAL_TUNNEL_PROFILE_ID)
    if (!pluginState.installed || !pluginState.enabled) {
      return v1Ok(reply, buildFallbackSnapshot(pluginState, asset), request)
    }
    const proxied = await callTunnelPluginJson<Record<string, unknown>>(runtime, {
      method: 'GET',
      subPath: 'status',
      operator: { userId: auth.context.user.id, account: auth.context.user.account },
    })
    if (!proxied.ok) {
      return v1Ok(reply, buildFallbackSnapshot(pluginState, asset, proxied.message), request)
    }
    return v1Ok(reply, {
      ...proxied.data,
      pluginInstalled: pluginState.installed,
      pluginEnabled: pluginState.enabled,
      pluginState: pluginState.state,
      asset,
    }, request)
  })

  app.get('/api/v1/tunnel/instances/:instanceId', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:read' })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsedParams = instanceParamsSchema.safeParse(request.params ?? {})
    if (!parsedParams.success) {
      return v1Fail(reply, '实例 ID 不合法', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const instanceAuth = await authorizeInstance(request, parsedParams.data.instanceId, 'instance:read')
    if (instanceAuth.error || !instanceAuth.context) {
      return v1FromAuthError(reply, instanceAuth.error!, request)
    }
    const instance = await getGameInstanceById(parsedParams.data.instanceId)
    if (!instance) {
      return v1Fail(reply, '实例不存在', ErrorCode.NOT_FOUND, request, 404)
    }
    const input = {
      id: instance.id,
      gameCode: instance.gameCode,
      installPath: (instance as { installPath?: string | null }).installPath ?? null,
      gamePort: instance.gamePort ?? null,
      queryPort: instance.queryPort ?? null,
      rconPort: (instance as { rconPort?: number | null }).rconPort ?? null,
    }
    const endpoints = resolveInstanceEndpoints(input)
    const probed = await probeInstanceEndpoints({ id: instance.id, status: instance.status }, endpoints)
    const template = resolveInstanceConnectTemplate(input, endpoints)

    const runtime = getRuntime()
    const pluginState = inspectOfficialTunnelPlugin(runtime)
    const frpPluginState = inspectOfficialFrpPlugin(runtime)
    let tunnelRunning = false
    let tunnelRole: 'host' | 'guest' | null = null
    let tunnelMode: 'tun' | 'no-tun' = 'no-tun'
    let virtualIp: string | null = null
    let connectIp: string | null = null
    let guestDirectAddress: string | null = null
    let guestDirectCommand: string | null = null

    let frpChannel: InstanceChannelFrp = {
      enabled: frpPluginState.enabled,
      running: false,
      mapped: false,
      serverAddr: null,
      healthyCount: 0,
      totalCount: 0,
      portParityWarning: false,
      directAddress: null,
      directCommand: null,
      mappings: [],
    }

    const operator = { userId: auth.context.user.id, account: auth.context.user.account }
    const [easytierRes, frpRes] = await Promise.all([
      (pluginState.installed && pluginState.enabled && runtime)
        ? callTunnelPluginJson<Partial<TunnelStatusSnapshot>>(runtime, { method: 'GET', subPath: 'status', operator })
        : Promise.resolve(null),
      (frpPluginState.installed && frpPluginState.enabled && runtime)
        ? callFrpPluginJson<Partial<FrpStatusSnapshot>>(runtime, { method: 'GET', subPath: 'status', operator })
        : Promise.resolve(null),
    ])

    if (easytierRes?.ok) {
      tunnelRunning = Boolean(easytierRes.data.running)
      tunnelRole = easytierRes.data.role === 'host' || easytierRes.data.role === 'guest' ? easytierRes.data.role : null
      tunnelMode = easytierRes.data.mode === 'tun' ? 'tun' : 'no-tun'
      virtualIp = easytierRes.data.virtualIp ?? null
      connectIp = easytierRes.data.connectIp ?? easytierRes.data.virtualIp ?? null
      guestDirectAddress = easytierRes.data.guestConnection?.directAddress ?? null
      guestDirectCommand = easytierRes.data.guestConnection?.directCommand ?? null
    }

    if (frpRes?.ok) {
      const serverAddr = frpRes.data.config?.serverAddr || null
      const instanceMappings = (Array.isArray(frpRes.data.proxies) ? frpRes.data.proxies : [])
        .filter(item => item.instanceId === instance.id && item.enabled)
      const primaryMapping = instanceMappings.find(item => item.portId === (endpoints.find(ep => ep.exposure === 'primary')?.id))
        ?? instanceMappings.find(item => Boolean(item.directAddress))
        ?? instanceMappings[0]
        ?? null
      const remoteAddr = primaryMapping?.remoteAddress ?? null
      const directCmd = primaryMapping?.directCommand
        ?? (serverAddr && primaryMapping ? renderDirectCommand(template, serverAddr, primaryMapping.remotePort) : null)
      frpChannel = {
        enabled: frpPluginState.enabled,
        running: Boolean(frpRes.data.running),
        mapped: instanceMappings.length > 0,
        serverAddr,
        healthyCount: instanceMappings.filter(item => item.runtimeStatus === 'running').length,
        totalCount: instanceMappings.length,
        portParityWarning: instanceMappings.some(item => item.parityMismatch),
        directAddress: remoteAddr,
        directCommand: directCmd,
        mappings: instanceMappings.map(item => ({
          portId: item.portId,
          label: item.portLabel,
          protocol: item.protocol,
          localPort: item.localPort,
          remotePort: item.remotePort,
          remoteAddress: item.remoteAddress ?? '',
          status: item.runtimeStatus,
          parityMismatch: item.parityMismatch,
        })),
      }
    }

    const hostDirectAddress = connectIp && template.primaryPort ? `${connectIp}:${template.primaryPort}` : null
    const easyTierDirectAddress = tunnelRole === 'guest' ? guestDirectAddress : hostDirectAddress
    const easyTierDirectCommand = tunnelRole === 'guest'
      ? guestDirectCommand
      : (connectIp ? renderDirectCommand(template, connectIp, template.primaryPort) : null)

    const payload: InstanceTunnelInfo = {
      instanceId: instance.id,
      instanceName: instance.name,
      gameCode: instance.gameCode,
      gameTag: template.gameTag,
      running: instance.status === 'running',
      pluginEnabled: pluginState.enabled,
      tunnelRunning,
      tunnelRole,
      tunnelMode,
      connectIp,
      virtualIp,
      endpoints: probed,
      directAddress: easyTierDirectAddress,
      directCommand: easyTierDirectCommand,
      hasPassword: template.hasPassword,
      anyPluginEnabled: pluginState.enabled || frpPluginState.enabled,
      channels: {
        easytier: {
          enabled: pluginState.enabled,
          running: tunnelRunning,
          role: tunnelRole,
          mode: tunnelMode,
          virtualIp,
          directAddress: easyTierDirectAddress,
          directCommand: easyTierDirectCommand,
        },
        frp: frpChannel,
      },
    }
    return v1Ok(reply, payload, request)
  })

  app.get('/api/v1/tunnel/share', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const result = await callTunnelPluginJson<TunnelSharePayload>(getRuntime(), {
      method: 'GET',
      subPath: 'share',
      operator: { userId: auth.context.user.id, account: auth.context.user.account },
    })
    return sendProxyResult(reply, request, result)
  })

  app.post('/api/v1/tunnel/enable-plugin', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, {
      permissions: ['plugin:manage', 'tunnel:manage'],
      allowPat: false,
    })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const toggled = setPluginEnabled({
      pluginId: OFFICIAL_TUNNEL_PLUGIN_ID,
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
      app.log.warn({ error }, '启用联机插件后同步进程失败')
    }
    // 轮询等待插件回调服务就绪（最多 5s）
    let ready = false
    const deadline = Date.now() + 5_000
    while (runtime && Date.now() < deadline) {
      const probe = await callTunnelPluginJson(runtime, {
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

  app.post('/api/v1/tunnel/host/start', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsed = hostStartBodySchema.safeParse(request.body ?? undefined)
    if (!parsed.success) {
      return v1Fail(reply, '启动参数无效', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const runtime = getRuntime()
    const pluginState = inspectOfficialTunnelPlugin(runtime)
    const asset = await getManagedAssetStatus(OFFICIAL_TUNNEL_PROFILE_ID)
    const result = await callTunnelPluginJson(runtime, {
      method: 'POST',
      subPath: 'host/start',
      body: parsed.data ?? {},
      operator: { userId: auth.context.user.id, account: auth.context.user.account },
    })
    return sendProxyResult(reply, request, result, asset, pluginState)
  })

  app.post('/api/v1/tunnel/host/stop', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const runtime = getRuntime()
    const pluginState = inspectOfficialTunnelPlugin(runtime)
    const asset = await getManagedAssetStatus(OFFICIAL_TUNNEL_PROFILE_ID)
    const result = await callTunnelPluginJson(runtime, {
      method: 'POST',
      subPath: 'host/stop',
      body: {},
      operator: { userId: auth.context.user.id, account: auth.context.user.account },
    })
    return sendProxyResult(reply, request, result, asset, pluginState)
  })

  app.post('/api/v1/tunnel/host/rotate-code', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const result = await callTunnelPluginJson(getRuntime(), {
      method: 'POST',
      subPath: 'host/rotate-code',
      body: {},
      operator: { userId: auth.context.user.id, account: auth.context.user.account },
    })
    return sendProxyResult(reply, request, result)
  })

  app.post('/api/v1/tunnel/guest/connect', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsed = guestConnectBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return v1Fail(reply, '请粘贴有效的房间码或邀请码', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const runtime = getRuntime()
    const pluginState = inspectOfficialTunnelPlugin(runtime)
    const asset = await getManagedAssetStatus(OFFICIAL_TUNNEL_PROFILE_ID)
    const result = await callTunnelPluginJson(runtime, {
      method: 'POST',
      subPath: 'guest/connect',
      body: parsed.data,
      operator: { userId: auth.context.user.id, account: auth.context.user.account },
    })
    return sendProxyResult(reply, request, result, asset, pluginState)
  })

  app.post('/api/v1/tunnel/guest/disconnect', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const runtime = getRuntime()
    const pluginState = inspectOfficialTunnelPlugin(runtime)
    const asset = await getManagedAssetStatus(OFFICIAL_TUNNEL_PROFILE_ID)
    const result = await callTunnelPluginJson(runtime, {
      method: 'POST',
      subPath: 'guest/disconnect',
      body: {},
      operator: { userId: auth.context.user.id, account: auth.context.user.account },
    })
    return sendProxyResult(reply, request, result, asset, pluginState)
  })

  app.put('/api/v1/tunnel/config', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsed = tunnelConfigPayloadSchema.partial().safeParse(request.body ?? {})
    if (!parsed.success) {
      return v1Fail(reply, '联机配置格式不合法', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const runtime = getRuntime()
    const pluginState = inspectOfficialTunnelPlugin(runtime)
    const asset = await getManagedAssetStatus(OFFICIAL_TUNNEL_PROFILE_ID)
    const result = await callTunnelPluginJson(runtime, {
      method: 'PUT',
      subPath: 'config',
      body: parsed.data,
      operator: { userId: auth.context.user.id, account: auth.context.user.account },
    })
    return sendProxyResult(reply, request, result, asset, pluginState)
  })

  app.get('/api/v1/tunnel/assets/status', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:read' })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    return v1Ok(reply, await getManagedAssetStatus(OFFICIAL_TUNNEL_PROFILE_ID), request)
  })

  app.post('/api/v1/tunnel/assets/download', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const res = await startManagedAssetDownload(OFFICIAL_TUNNEL_PROFILE_ID)
    if (!res.ok) {
      return v1Fail(reply, res.message, ErrorCode.BUSINESS_RULE_VIOLATION, request, 400)
    }
    return v1Ok(reply, {
      message: res.message,
      status: await getManagedAssetStatus(OFFICIAL_TUNNEL_PROFILE_ID),
    }, request)
  })

  app.post('/api/v1/tunnel/assets/import', { bodyLimit: MAX_TUNNEL_ASSET_BYTES }, async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'tunnel:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const imported = await importManagedAssetArchive(OFFICIAL_TUNNEL_PROFILE_ID, request.body as unknown as Readable)
    if (!imported.ok) {
      return v1Fail(reply, imported.message, ErrorCode.INVALID_PARAMS, request, 400)
    }
    return v1Ok(reply, { message: imported.message, status: imported.status }, request)
  })
}
