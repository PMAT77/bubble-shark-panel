import type { FastifyInstance, FastifyRequest } from 'fastify'
import { ErrorCode } from '../../../../shared/constants/error-code'
import type { ApiErrorResponse, ApiSuccessResponse } from '../../../../shared/contracts/api'
import { instanceActionBodySchema } from '../../../../shared/contracts/instance'
import { isSteamcmdImagePresent } from '../../infra/container'
import { isSteamcmdAppUpdateBusy } from '../../infra/container/steamcmd-app-update-queue'
import { ensureDstLayout } from '../../infra/game-adapter/dst/cluster-config'
import { DST_APP_ID } from '../../infra/game-adapter/dst/constants'
import { buildDstStartBlockedMessage, diagnoseDstInstallReadiness } from '../../infra/game-adapter/dst/install-readiness'
import { readClusterShardEnabledFromInstall } from '../../infra/game-adapter/dst/shard-service'
import { hasInstanceWorldManifest } from '../../infra/game-adapter/dst/world-registry'
import { getGameInstanceById, updateGameInstanceRuntime } from '../../shared/db/index'
import { businessError, success } from '../../shared/http/response'
import { withInstanceContentActivity } from '../../shared/instance-content/operation'
import { withDstPortOperation } from '../../shared/instance/dst-port-operation'
import { syncInstanceModFilesFromDb } from '../mod/mod-file-sync-service'
import { authorizeInstance } from '../system/auth'
import {
  ensureContainerRuntimeReady,
  isInstanceContainerRunning,
  resolveInstanceContainerRef,
  startInstanceContainer,
  stopInstanceContainer,
} from './container-lifecycle'
import { resolveDstGamePortForStart } from './dst-port-sync'
import { prepareStartDirectory } from './install-path'
import { isAnyInstallJobActive, isInstallJobActive } from './install-service'
import {
  getDefaultSteamInstallPath,
  LOCAL_NODE_ID,
  normalizeInstallPath,
  requireContainerRuntime,
} from './instance-query-routes'
import { isScheduledUpdateActive } from './scheduled-update'
import { instanceStartSource } from './start-source'
import { currentStartupTask, getStartupSnapshot, startupIsActive } from './startup-state'
import { resolveStartBlockedByPendingUpdate } from './update-check'

/**
 * 实例级启动锁：同一实例的启动必须串行。
 * 并发调用（双击、多标签页、前端重试）会同时读到「容器未运行」，随后各自创建同名容器，
 * 第二个因重名失败并把实例误标成 error，而实例其实已在运行。
 */
const instanceStartLocks = new Set<string>()

export async function handleInstanceStart(
  app: FastifyInstance,
  request: FastifyRequest,
  options?: { skipAuth?: boolean, target?: 'master' | 'caves' },
): Promise<ApiSuccessResponse<{ isSuccess: boolean, taskId?: string }> | ApiErrorResponse> {
  const id = (request.body as { id?: string } | undefined)?.id
  if (!id) {
    return handleInstanceStartUnlocked(app, request, options)
  }
  try {
    return await withInstanceContentActivity(id, () => handleInstanceStartUnlocked(app, request, options))
  }
  catch (error) {
    return businessError(error instanceof Error ? error.message : '启动实例失败', request)
  }
}

async function handleInstanceStartUnlocked(
  app: FastifyInstance,
  request: FastifyRequest,
  options?: { skipAuth?: boolean, target?: 'master' | 'caves' },
): Promise<ApiSuccessResponse<{ isSuccess: boolean, taskId?: string }> | ApiErrorResponse> {
  const body = instanceActionBodySchema.safeParse(request.body ?? {})
  if (!body.success) {
    return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
  }
  const id = body.data.id
  if (!options?.skipAuth) {
    const authorized = await authorizeInstance(request, id, 'instance:lifecycle')
    if (authorized.error) {
      return authorized.error
    }
  }
  if (!id) {
    return businessError('实例 ID 不能为空', request)
  }
  const runtimeError = await requireContainerRuntime(request)
  if (runtimeError) {
    return runtimeError
  }
  const current = await getGameInstanceById(id)
  if (!current) {
    return businessError('实例不存在', request, ErrorCode.NOT_FOUND)
  }
  if (current.nodeId !== LOCAL_NODE_ID) {
    return businessError('当前仅支持本地节点执行实例命令', request)
  }
  if (startupIsActive(getStartupSnapshot(id, current.lastStartupReport))) {
    return businessError('该实例正在排队或启动中', request)
  }
  const source = options?.skipAuth || instanceStartSource.getStore() === 'automatic' ? 'automatic' : 'manual'
  const pendingCleanup = currentStartupTask(id)
  if (current.runtimeFailureKind === 'memory_protection' && source === 'automatic') {
    return businessError('实例已内存保护停止，需要用户手动检查资源后启动', request)
  }
  if (current.runtimeFailureKind === 'memory_protection' && !current.lastStartupReport?.protectionStop?.cleanupCompleted) {
    return businessError('内存保护清理未完成，请先再次停止实例', request)
  }
  if (pendingCleanup?.snapshot.status === 'failed' && !pendingCleanup.controller.signal.aborted) {
    return businessError('上一轮启动正在清理，请稍后再试', request)
  }
  if (current.status === 'pending_install' || current.status === 'installing') {
    return businessError('实例正在安装中，请稍后重试启动', request)
  }
  const ownInstall = isInstallJobActive(id)
  const anyInstall = isAnyInstallJobActive()
  const steamcmdBusy = isSteamcmdAppUpdateBusy()
  if (ownInstall || anyInstall || steamcmdBusy) {
    app.log.info({ instanceId: id, ownInstall, anyInstall, steamcmdBusy }, '实例启动被 SteamCMD/安装互斥拒绝')
    return businessError('当前有实例正在安装或更新游戏文件（SteamCMD），请等待完成后再启动', request)
  }
  const startRuntime = (installPath = current.installPath ?? '', gamePort = current.gamePort) => startInstanceContainer(app, {
    instanceId: id,
    gameCode: current.gameCode,
    installPath,
    instanceName: current.name,
    gamePort,
    target: options?.target ?? 'all',
    source,
  })
  const managedWorlds = current.lastStartupReport?.worlds || (current.installPath && hasInstanceWorldManifest(current.installPath))
  if (managedWorlds || await isInstanceContainerRunning(id)) {
    if (managedWorlds) {
      const updateBlockMessage = await resolveStartBlockedByPendingUpdate(current)
      if (updateBlockMessage) return businessError(updateBlockMessage, request)
    }
    else {
      if (options?.target === 'master') return businessError('主世界已经运行', request)
      if (!options?.target && (!current.installPath || !readClusterShardEnabledFromInstall(current.installPath) || await isInstanceContainerRunning(id, 'caves'))) {
        return success({ isSuccess: true }, request)
      }
    }
    const started = await startRuntime()
    return started.ok ? success({ isSuccess: true, taskId: started.taskId }, request) : businessError(started.message, request)
  }
  if (options?.target === 'caves') return businessError('请先启动主世界并等待就绪', request)
  const installPath = normalizeInstallPath(current.installPath ?? undefined) || await getDefaultSteamInstallPath(current.gameCode, current.id)
  const failStart = async (message: string, phase: 'install' | 'runtime') => {
    await updateGameInstanceRuntime(id, { status: 'error', lastError: message, lastErrorPhase: phase })
    return businessError(message, request)
  }
  const directoryError = prepareStartDirectory(installPath)
  if (directoryError) return failStart(directoryError, 'install')
  const steamcmdImageReady = await isSteamcmdImagePresent()
  const installReadiness = current.gameCode.trim() === DST_APP_ID
    ? diagnoseDstInstallReadiness(installPath)
    : {
        ready: false,
        code: 'missing_game_files' as const,
        message: '当前仅支持饥荒（343050）实例启动',
      }
  const installContext = {
    installLogStatus: current.installLogStatus,
    instanceStatus: current.status,
    lastError: current.lastError,
    lastErrorPhase: current.lastErrorPhase,
  }
  if (!installReadiness.ready) {
    const errorMessage = buildDstStartBlockedMessage(installReadiness, steamcmdImageReady, installContext)
    return failStart(errorMessage, 'install')
  }
  const portResult = await resolveDstGamePortForStart({
    instanceId: id,
    nodeId: current.nodeId,
    gameCode: current.gameCode,
    installPath,
    gamePort: current.gamePort,
    autoAllocatePorts: body.data.autoAllocatePorts === true,
  })
  if (!portResult.ok) {
    if (portResult.kind === 'port_conflict') {
      return businessError(
        portResult.probe.userMessage,
        request,
        ErrorCode.INSTANCE_PORT_CONFLICT,
        {
          conflictingPorts: portResult.probe.conflictingPorts,
          suggestedGamePort: portResult.probe.suggestedGamePort,
          currentGamePort: portResult.probe.currentGamePort,
        },
      )
    }
    return failStart(portResult.message, 'runtime')
  }
  const gamePort = portResult.gamePort
  const layoutResult = await withDstPortOperation(current.nodeId, async () => ensureDstLayout(installPath, {
    instanceName: current.name,
    gamePort,
  }))
  if (!layoutResult.ok) {
    const layoutReadiness = diagnoseDstInstallReadiness(installPath)
    const errorMessage = buildDstStartBlockedMessage(
      layoutReadiness.ready ? installReadiness : layoutReadiness,
      steamcmdImageReady,
      installContext,
    )
    return failStart(errorMessage, 'install')
  }
  try {
    await syncInstanceModFilesFromDb(id, installPath)
  }
  catch (error) {
    const message = error instanceof Error ? error.message : '同步 Mod 配置失败'
    return failStart(message, 'runtime')
  }
  const updateBlockMessage = await resolveStartBlockedByPendingUpdate(current)
  if (updateBlockMessage) {
    return businessError(updateBlockMessage, request)
  }
  if (instanceStartLocks.has(id)) {
    return businessError('该实例正在启动中，请稍后再试', request)
  }
  instanceStartLocks.add(id)
  try {
    if (await isInstanceContainerRunning(id)) {
      if (current.status !== 'running') {
        const ref = await resolveInstanceContainerRef(id)
        await updateGameInstanceRuntime(id, {
          status: 'running',
          containerId: ref?.id ?? current.containerId,
          runtimeStartedAt: current.runtimeStartedAt ?? new Date().toISOString(),
          lastError: null,
        })
      }
      return success({ isSuccess: true }, request)
    }
    if (current.status === 'running') {
      await updateGameInstanceRuntime(id, {
        status: 'stopped',
        containerId: null,
        runtimePid: null,
        runtimeStartedAt: null,
      })
    }
    await updateGameInstanceRuntime(id, {
      lastCommand: '正在准备 DST 运行镜像（若本地缺失将自动拉取）…',
      lastError: null,
    })
    const started = await startRuntime(installPath, gamePort)
    if (!started.ok) {
      return await failStart(started.message, 'runtime')
    }
    return success({ isSuccess: true, taskId: started.taskId }, request)
  }
  finally {
    instanceStartLocks.delete(id)
  }
}

export async function performScheduledRestart(
  app: FastifyInstance,
  instanceId: string,
): Promise<{ ok: boolean, message?: string }> {
  if (isScheduledUpdateActive(instanceId)) return { ok: false, message: '实例正在执行定时更新，无法重启' }
  const current = await getGameInstanceById(instanceId)
  if (!current) {
    return { ok: false, message: '实例不存在' }
  }
  if (current.runtimeFailureKind === 'memory_protection' || current.lastStartupReport?.caves.protectionStop) {
    return { ok: false, message: '分片内存保护停止后禁止计划任务或插件自动重启' }
  }
  if (current.nodeId !== LOCAL_NODE_ID) {
    return { ok: false, message: '当前仅支持本地节点执行实例命令' }
  }
  if (current.status === 'pending_install' || current.status === 'installing' || isInstallJobActive(instanceId)) {
    return { ok: false, message: '实例正在安装中，无法按计划重启' }
  }
  const runtimeReady = await ensureContainerRuntimeReady()
  if (!runtimeReady.ok) {
    return { ok: false, message: runtimeReady.message ?? '游戏运行时未就绪' }
  }
  if (current.status === 'running' || current.containerId) {
    try {
      await stopInstanceContainer(instanceId)
    }
    catch (error) {
      const message = error instanceof Error ? error.message : '计划重启时停止实例失败'
      await updateGameInstanceRuntime(instanceId, { status: 'error', lastError: message, lastErrorPhase: 'runtime' })
      return { ok: false, message }
    }
  }
  const syntheticRequest = {
    id: 'schedule-internal',
    url: '/internal/schedule/restart',
    headers: {},
    body: { id: instanceId },
  } as unknown as FastifyRequest
  const result = await handleInstanceStart(app, syntheticRequest, { skipAuth: true })
  if ('error' in result && result.error) {
    return { ok: false, message: result.error }
  }
  return { ok: true }
}
