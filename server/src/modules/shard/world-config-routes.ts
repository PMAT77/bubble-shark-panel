import { ErrorCode } from '../../../../shared/constants/error-code'
import type { FastifyInstance } from 'fastify'
import { worldConfigQuerySchema, worldConfigSaveSchema, worldTargetSchema } from '../../../../shared/contracts/world-config'
import { authorizeInstance } from '../system/auth'
import { resolveLocalDstInstance } from '../../shared/dst/local-dst-instance'
import { businessError, success } from '../../shared/http/response'
import { withInstanceContentOperation } from '../../shared/instance-content/operation'
import { getGameInstanceById } from '../../shared/db'
import { getContainerRuntime } from '../../infra/container'
import { buildShardContainerName } from '../../infra/container/naming'
import { readInstanceWorldRegistry } from '../../infra/game-adapter/dst/world-registry'
import { readWorldConfigurations, saveWorldConfiguration } from '../../infra/game-adapter/dst/world-config-service'
import { collectReservedDstPortsOnNode } from '../instance/dst-port-service'
import { findHostUdpPortConflicts } from '../../infra/game-adapter/dst/port-conflict'
import { probeManagedWorldSeed, scheduleWorldSeedProbes } from '../console/world-seed-probe'
import { withDstPortOperation } from '../../shared/instance/dst-port-operation'
import { readInstanceWorldOverview } from './world-overview-service'

export function registerWorldConfigRoutes(app: FastifyInstance) {
  app.get('/app/instance/worlds/overview', async request => {
    const parsed = worldConfigQuerySchema.safeParse(request.query)
    if (!parsed.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const auth = await authorizeInstance(request, parsed.data.instanceId, 'world:read')
    if (auth.error) return auth.error
    const resolved = await resolveLocalDstInstance(parsed.data.instanceId, request, { ensureClusterDirectory: false })
    if (!resolved.ok) return resolved.error
    try { return success(await readInstanceWorldOverview(resolved.instance), request) }
    catch (error) { return businessError(error instanceof Error ? error.message : '读取世界概览失败', request) }
  })

  app.get('/app/instance/worlds/config', async request => {
    const parsed = worldConfigQuerySchema.safeParse(request.query)
    if (!parsed.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const auth = await authorizeInstance(request, parsed.data.instanceId, 'world:read')
    if (auth.error) return auth.error
    const resolved = await resolveLocalDstInstance(parsed.data.instanceId, request, { ensureClusterDirectory: false })
    if (!resolved.ok) return resolved.error
    try {
      const data = await readWorldConfigurations(resolved.instance)
      if (data.managed) void scheduleWorldSeedProbes(resolved.instance, data.worlds
        .filter(world => world.enabled && world.containerStatus === 'running').map(world => world.id))
      return success(data, request)
    }
    catch (error) { return businessError(error instanceof Error ? error.message : '读取世界配置失败', request) }
  })
  app.put('/app/instance/worlds/config', async request => {
    const parsed = worldConfigSaveSchema.safeParse(request.body)
    if (!parsed.success) return businessError('世界配置参数无效', request)
    const payload = parsed.data
    const auth = await authorizeInstance(request, payload.instanceId, 'world:write')
    if (auth.error) return auth.error
    if (payload.serverPort !== undefined) {
      const portAuth = await authorizeInstance(request, payload.instanceId, 'instance:ports')
      if (portAuth.error) return portAuth.error
    }
    const resolved = await resolveLocalDstInstance(payload.instanceId, request, { ensureClusterDirectory: false })
    if (!resolved.ok) return resolved.error
    const save = () => withInstanceContentOperation(payload.instanceId, async () => {
      const current = await getGameInstanceById(payload.instanceId)
      if (!current || current.installPath !== resolved.instance.installPath) throw new Error('实例已改变，请刷新后重试')
      if (['pending_install', 'installing'].includes(current.status) || ['queued', 'running'].includes(current.lastStartupReport?.status ?? '')) throw new Error('实例正在安装或启动，请完成后再保存世界配置')
      if (payload.serverPort !== undefined) {
        const runtime = getContainerRuntime()
        for (const world of readInstanceWorldRegistry(current.id, resolved.instance.installPath).worlds) {
          const ref = await runtime.findByName(buildShardContainerName(current.id, world.id))
          if (ref) {
            const inspected = await runtime.inspect(ref)
            if (inspected.probeFailed || inspected.running || inspected.restarting) throw new Error('请先停止全部世界并确认运行状态后修改端口')
          }
        }
        const ports = [payload.serverPort, payload.steamAuthPort!, payload.steamMasterPort!]
        const reserved = await collectReservedDstPortsOnNode(current.nodeId, current.id)
        if (ports.some(port => reserved.has(port))) throw new Error('端口已被同节点其他实例预留')
        const conflicts = await findHostUdpPortConflicts(ports)
        if (conflicts.length) throw new Error(`端口 ${conflicts.join('、')} 已被占用`)
      }
      await saveWorldConfiguration({ ...current, installPath: resolved.instance.installPath }, payload)
      return success({ saved: true as const, restarted: false }, request)
    })
    try {
      if (payload.serverPort === undefined) return await save()
      return await withDstPortOperation(resolved.instance.nodeId, save)
    }
    catch (error) { return businessError(error instanceof Error ? error.message : '保存世界配置失败', request) }
  })
  app.post('/app/instance/worlds/read-seed', async request => {
    const parsed = worldTargetSchema.safeParse(request.body)
    if (!parsed.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const auth = await authorizeInstance(request, parsed.data.instanceId, 'world:read')
    if (auth.error) return auth.error
    const resolved = await resolveLocalDstInstance(parsed.data.instanceId, request, { ensureClusterDirectory: false })
    if (!resolved.ok) return resolved.error
    try { return success(await probeManagedWorldSeed({ ...parsed.data, installPath: resolved.instance.installPath }), request) }
    catch (error) { return businessError(error instanceof Error ? error.message : '读取世界种子失败', request) }
  })
}
