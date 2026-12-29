import { ErrorCode } from '../../../../shared/constants/error-code'
import process from 'node:process'
import type { FastifyInstance } from 'fastify'
import type { ApiErrorResponse, ApiSuccessResponse } from '../../../../shared/contracts/api'
import { instanceActionBodySchema } from '../../../../shared/contracts/instance'
import { crashRecoveryUpdateRequestSchema } from '../../../../shared/contracts/crash-recovery'
import { shardStartPayloadSchema } from '../../../../shared/contracts/shard'
import { getGameInstanceById, listGameInstances, updateGameInstanceRuntime } from '../../shared/db/index'
import { businessError, success } from '../../shared/http/response'
import { registerDstContainerCommandPort } from '../../shared/instance/dst-container-command-port'
import { authorizeInstance } from '../system/auth'
import {
  isInstanceContainerRunning,
  readRecentInstanceContainerLogLines,
  recoverInstanceStartup,
  sendInstanceContainerCommand,
  stopInstanceContainer,
} from './container-lifecycle'
import { startInstanceExitWatch, stopInstanceExitWatch } from './exit-watch'
import {
  clearInstanceManualStopAndReset,
  markInstanceManualStop,
  resolveCrashRecoveryConfig,
  resolveCrashRecoveryState,
  saveCrashRecoveryConfig,
  stopCrashRecoveryService,
} from './crash-recovery-service'
import { registerInstanceInstallLogRoutes } from './install-log-routes'
import { cancelInstallJob, isInstallJobActive, reconcileOrphanedSteamcmdOnPanelReady } from './install-service'
import { registerInstanceCrudRoutes } from './instance-crud-routes'
import { buildInternalInstanceRequest, registerPluginInstanceOps } from './instance-plugin-ops'
import { LOCAL_NODE_ID, registerInstanceQueryRoutes } from './instance-query-routes'
import { registerInstanceRoutes } from './instance-routes'
import { handleInstanceStart, performScheduledRestart } from './instance-start-service'
import { startMemoryProtectionWatch, stopMemoryProtectionWatch } from './memory-watch'
import { registerInstanceMetricsRoute } from './metrics'
import { registerMigrationExportRoutes } from './migration-export-routes'
import { registerInstanceResourceRoutes } from './resource-settings'
import { reconcileInstanceRuntimeState } from './runtime-reconciliation'
import { registerInstanceScheduledOps } from './scheduled-entry'
import { cancelScheduledUpdate, cleanupInterruptedScheduledUpdate, isScheduledUpdateActive, runScheduledUpdate } from './scheduled-update'
import { cancelStartupTask, suspendStartupTasks } from './startup-state'
import { scheduleInstanceUpdateChecks } from './update-check'
import { registerWorldMaintenanceStart } from './world-maintenance-entry'

/**
 * instance 模块注册入口
 * 负责游戏实例生命周期管理（创建、启动、停止、重启、删除）。
 */
export function registerInstanceModule(app: FastifyInstance) {
  registerInstanceRoutes(app, registerInstanceRouteHandlers)
}

function registerInstanceRouteHandlers(app: FastifyInstance) {
  registerDstContainerCommandPort({
    isInstanceContainerRunning,
    readRecentInstanceContainerLogLines,
    sendInstanceContainerCommand,
  })
  registerInstanceMetricsRoute(app)
  registerInstanceResourceRoutes(app)
  registerMigrationExportRoutes(app)
  registerInstanceQueryRoutes(app)
  registerInstanceInstallLogRoutes(app)
  registerInstanceCrudRoutes(app)

  app.get('/app/instance/:instanceId/crash-recovery', async (request) => {
    const instanceId = String((request.params as { instanceId?: string }).instanceId ?? '').trim()
    if (!instanceId) return businessError('实例 ID 不能为空', request, ErrorCode.INVALID_PARAMS)
    const authorized = await authorizeInstance(request, instanceId, 'instance:read')
    if (authorized.error) return authorized.error
    const current = await getGameInstanceById(instanceId)
    if (!current) return businessError('实例不存在', request, ErrorCode.NOT_FOUND)
    return success({
      instanceId: current.id,
      config: resolveCrashRecoveryConfig(current),
      state: resolveCrashRecoveryState(current),
    }, request)
  })

  app.put('/app/instance/:instanceId/crash-recovery', async (request) => {
    const instanceId = String((request.params as { instanceId?: string }).instanceId ?? '').trim()
    if (!instanceId) return businessError('实例 ID 不能为空', request, ErrorCode.INVALID_PARAMS)
    const authorized = await authorizeInstance(request, instanceId, 'instance:lifecycle')
    if (authorized.error) return authorized.error
    const parsed = crashRecoveryUpdateRequestSchema.safeParse(request.body ?? {})
    if (!parsed.success) return businessError('崩溃自动恢复配置参数无效', request, ErrorCode.INVALID_PARAMS)
    const saved = await saveCrashRecoveryConfig(instanceId, parsed.data)
    if (!saved) return businessError('实例不存在', request, ErrorCode.NOT_FOUND)
    return success({
      instanceId,
      config: saved.config,
      state: saved.state,
    }, request)
  })

  app.post('/app/instance/start', async (request): Promise<ApiSuccessResponse<{ isSuccess: boolean, taskId?: string }> | ApiErrorResponse> => {
    const body = instanceActionBodySchema.safeParse(request.body ?? {})
    if (!body.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const authorized = await authorizeInstance(request, body.data.id, 'instance:lifecycle')
    if (authorized.error) return authorized.error
    await clearInstanceManualStopAndReset(body.data.id)
    try {
      return await handleInstanceStart(app, request)
    }
    catch (error) {
      const message = error instanceof Error ? error.message : '启动实例失败'
      request.log.error({ err: error }, '启动实例时发生未处理异常')
      return businessError(message, request)
    }
  })

  app.post('/app/instance/shards/start', async (request) => {
    const body = shardStartPayloadSchema.safeParse(request.body ?? {})
    if (!body.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const authorized = await authorizeInstance(request, body.data.instanceId, 'instance:lifecycle')
    if (authorized.error) return authorized.error
    await clearInstanceManualStopAndReset(body.data.instanceId)
    request.body = { ...body.data, id: body.data.instanceId }
    return handleInstanceStart(app, request, { target: body.data.shard })
  })

  app.post('/app/instance/stop', async (request): Promise<ApiSuccessResponse<{ isSuccess: boolean }> | ApiErrorResponse> => {
    const body = instanceActionBodySchema.safeParse(request.body ?? {})
    if (!body.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const id = body.data.id
    if (!id) return businessError('实例 ID 不能为空', request)
    const authorized = await authorizeInstance(request, id, 'instance:lifecycle')
    if (authorized.error) return authorized.error
    await markInstanceManualStop(id)
    await cancelScheduledUpdate(id)
    const current = await getGameInstanceById(id)
    if (!current) return businessError('实例不存在', request, ErrorCode.NOT_FOUND)
    if (current.nodeId !== LOCAL_NODE_ID) return businessError('当前仅支持本地节点执行实例命令', request)
    if (current.status === 'pending_install' || current.status === 'installing' || isInstallJobActive(id)) {
      try { await cancelInstallJob(id) }
      catch (error) { return businessError(error instanceof Error ? error.message : '安装任务尚未停止，请稍后重试', request) }
      app.log.info({ instanceId: id }, '实例安装已取消')
      return success({ isSuccess: true }, request)
    }
    cancelStartupTask(id)
    try {
      app.log.info({ instanceId: id }, '实例停止命令已发送')
      await stopInstanceContainer(id)
    }
    catch (error) {
      const message = error instanceof Error ? error.message : '停止实例失败'
      app.log.error({ instanceId: id, error: message }, '实例停止失败')
      await updateGameInstanceRuntime(id, { status: 'error', lastError: message, lastErrorPhase: 'runtime' })
      return businessError(message, request)
    }
    return success({ isSuccess: true }, request)
  })

  app.post('/app/instance/restart', async (request): Promise<ApiSuccessResponse<{ isSuccess: boolean }> | ApiErrorResponse> => {
    const body = instanceActionBodySchema.safeParse(request.body ?? {})
    if (!body.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const id = body.data.id
    const authorized = await authorizeInstance(request, id, 'instance:lifecycle')
    if (authorized.error) return authorized.error
    await clearInstanceManualStopAndReset(id)
    const { restartInstanceCore } = await import('./restart-instance-core.ts')
    return restartInstanceCore(app, request, id, {
      autoAllocatePorts: body.data.autoAllocatePorts === true,
    })
  })

  // 崩溃感知轮询：DB=running 但运行时无进程时标记异常退出并发布事件（单元测试环境不启动）
  startInstanceExitWatch(app)
  startMemoryProtectionWatch(app)
  app.addHook('onClose', async () => {
    stopInstanceExitWatch()
    stopMemoryProtectionWatch()
    stopCrashRecoveryService()
  })
  if (process.env.BSP_UNIT_TEST !== '1') {
    let recovering = false
    const recover = async () => {
      if (recovering) return
      recovering = true
      try {
        for (const instance of await listGameInstances()) await recoverInstanceStartup(app, instance)
      }
      finally { recovering = false }
    }
    const timer = setInterval(() => { void recover().catch(error => app.log.warn({ err: error }, '恢复启动监控失败')) }, 5000)
    timer.unref()
    app.addHook('onReady', recover)
    app.addHook('onClose', async () => { clearInterval(timer); await suspendStartupTasks() })
  }

  registerWorldMaintenanceStart(async (_app, instanceId) => {
    const syntheticRequest = buildInternalInstanceRequest(instanceId, 'world-maintenance')
    const result = await handleInstanceStart(app, syntheticRequest, { skipAuth: true })
    if ('error' in result && result.error) throw new Error(result.error)
  })

  registerInstanceScheduledOps({
    restart: (currentApp, instanceId) => performScheduledRestart(currentApp, instanceId),
    update: (currentApp, instanceId, progress) => runScheduledUpdate(currentApp, instanceId, async (id) => {
      const result = await handleInstanceStart(app, buildInternalInstanceRequest(id, 'schedule-update'), { skipAuth: true })
      if (result.error) return { ok: false, message: result.error }
      const taskId = result.data.taskId
      return typeof taskId === 'string' ? { ok: true, taskId } : { ok: false, message: '启动未返回任务 ID' }
    }, progress),
    recoverUpdate: cleanupInterruptedScheduledUpdate,
  })

  registerPluginInstanceOps({
    start: async (currentApp, instanceId) => {
      const syntheticRequest = buildInternalInstanceRequest(instanceId, 'start')
      const result = await handleInstanceStart(app, syntheticRequest, { skipAuth: true })
      if ('error' in result && result.error) {
        return { ok: false, message: result.error }
      }
      currentApp.log.info({ instanceId, source: 'plugin' }, '插件请求启动实例')
      return { ok: true, message: '启动命令已受理' }
    },
    stop: async (currentApp, instanceId) => {
      if (isScheduledUpdateActive(instanceId)) return { ok: false, message: '实例正在执行定时更新，请在实例页面停止以取消更新' }
      const current = await getGameInstanceById(instanceId)
      if (!current) return { ok: false, message: '实例不存在' }
      if (current.nodeId !== LOCAL_NODE_ID) return { ok: false, message: '当前仅支持本地节点执行实例命令' }
      if (current.status === 'pending_install' || current.status === 'installing') {
        return { ok: false, message: '实例正在安装中，请先取消安装再停止' }
      }
      try {
        await stopInstanceContainer(instanceId)
      }
      catch (error) {
        const message = error instanceof Error ? error.message : '停止实例失败'
        await updateGameInstanceRuntime(instanceId, { status: 'error', lastError: message, lastErrorPhase: 'runtime' })
        return { ok: false, message }
      }
      currentApp.log.info({ instanceId, source: 'plugin' }, '插件请求停止实例')
      return { ok: true, message: '已发送停止命令' }
    },
    restart: async (currentApp, instanceId) => {
      const result = await performScheduledRestart(currentApp, instanceId)
      if (result.ok) {
        currentApp.log.info({ instanceId, source: 'plugin' }, '插件请求重启实例')
        return { ok: true, message: '重启已完成' }
      }
      return result
    },
  })

  let stopScheduledUpdateChecks: (() => void) | undefined
  app.addHook('onClose', async () => {
    stopScheduledUpdateChecks?.()
    stopScheduledUpdateChecks = undefined
  })

  app.addHook('onReady', async () => {
    try {
      await reconcileOrphanedSteamcmdOnPanelReady(app)
      await reconcileInstanceRuntimeState(app)
    }
    catch (error) {
      app.log.warn({ error }, '实例运行时对齐跳过（运行时不可用或连接失败）')
    }
    stopScheduledUpdateChecks = scheduleInstanceUpdateChecks(app)
  })
}
