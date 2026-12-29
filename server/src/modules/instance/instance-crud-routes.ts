import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { ErrorCode } from '../../../../shared/constants/error-code'
import type { ApiErrorResponse, ApiSuccessResponse } from '../../../../shared/contracts/api'
import {
  createInstanceBodySchema,
  instanceActionBodySchema,
  instanceAutoStartBodySchema,
  instanceIdsBodySchema,
  offlinePackageInspectBodySchema,
  type OfflinePackageInspectResult,
} from '../../../../shared/contracts/instance'
import { DST_APP_ID } from '../../infra/game-adapter/dst/constants'
import { collectDstPortBlock } from '../../infra/game-adapter/dst/port-allocation'
import { findHostUdpPortConflicts } from '../../infra/game-adapter/dst/port-conflict'
import { loadServerConfig } from '../../shared/config'
import {
  addUserInstanceGrants,
  createGameInstance,
  deleteAiSessionsByInstanceId,
  deleteGameInstanceById,
  deleteInstanceGrantsByInstanceId,
  deleteInstanceModVersionsByInstanceId,
  getGameInstanceById,
  getServerNodeById,
  getSystemBackupSettings,
  getSystemSteamcmdConfig,
  listGameInstances,
  removePlayerProfilesByInstance,
  updateGameInstanceAutoStart,
  updateGameInstanceRuntime,
} from '../../shared/db/index'
import { hostMemoryPressureError } from '../../shared/http/host-memory-pressure-error'
import { businessError, success, unauthorized } from '../../shared/http/response'
import { withInstanceContentActivity } from '../../shared/instance-content/operation'
import { deleteInstallLogFile } from '../../shared/instance-install/log-store'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { withDstPortOperation } from '../../shared/instance/dst-port-operation'
import { createInstanceBackup } from '../backup/backup-service'
import { authorizeInstance, resolveAuthorizedContext, resolveInstanceScope } from '../system/auth'
import { ensureContainerRuntimeReady, removeInstanceContainer, stopInstanceContainer } from './container-lifecycle'
import { markInstanceManualStop } from './crash-recovery-service'
import { allocateDstGamePort, collectReservedDstPortsOnNode, isDstPortBlockAvailable } from './dst-port-service'
import { applyDstPortAutoAllocate } from './dst-port-sync'
import {
  findConflictingInstallPathInstance,
  hasProtectedInstallPathReference,
  validateInstallPath,
} from './install-path-validation'
import {
  cancelInstallJob,
  clearInstallJobTracking,
  getInstallHostMemoryPressure,
  getInstallLogsDirPath,
  getInstallTaskId,
  getSteamcmdLoginCredentials,
  isInstallJobActive,
  shouldAllowInstallDespiteUpToDate,
  startInstallJob,
} from './install-service'
import {
  getDefaultSteamInstallPath,
  LOCAL_NODE_ID,
  normalizeInstallPath,
  normalizePort,
  requireContainerRuntime,
  resolveInstallableGameByAppId,
} from './instance-query-routes'
import { isScheduledUpdateActive } from './scheduled-update'
import { checkOfflinePackageDiskSpace, inspectOfflinePackage } from './offline-package-service'
import type { InstanceUpdateCheckJobStatus } from './update-check'
import {
  enqueueInstanceUpdateCheck,
  getInstanceUpdateCheckJobStatus,
  refreshInstanceUpdateStatus,
  resolveSteamcmdCommandForUpdateCheck,
} from './update-check'

const CREATE_REQUEST_TTL_MS = 10 * 60 * 1000
const recentCreateRequests = new Map<string, { instanceId: string, expiresAt: number }>()

function normalizeComparableInstanceName(name: string): string {
  return name.trim().toLowerCase()
}

function pruneExpiredCreateRequests(now: number): void {
  for (const [key, entry] of recentCreateRequests.entries()) {
    if (entry.expiresAt <= now) {
      recentCreateRequests.delete(key)
    }
  }
}

/** 仅用于单元测试清理创建幂等缓存 */
export function clearCreateInstanceIdempotencyCacheForTest(): void {
  recentCreateRequests.clear()
}

/** 实例创建、更新检查、手动更新、自动分配端口与删除路由 */
export function registerInstanceCrudRoutes(app: FastifyInstance) {
  app.post('/app/instance/offline-package/inspect', async (request): Promise<ApiSuccessResponse<OfflinePackageInspectResult> | ApiErrorResponse> => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'instance:create' })
    if (auth.error || !auth.context) {
      return auth.error ?? unauthorized(request)
    }
    if (loadServerConfig().runtimeMode !== 'desktop') {
      return businessError('仅桌面模式支持本地离线包导入', request)
    }
    const parsed = offlinePackageInspectBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const inspected = await inspectOfflinePackage(parsed.data.packagePath, { appId: DST_APP_ID })
    if (!inspected.ok) {
      return businessError(inspected.error, request)
    }
    return success(inspected.info, request)
  })

  app.post('/app/instance/create', async (request): Promise<ApiSuccessResponse<Awaited<ReturnType<typeof createGameInstance>>> | ApiErrorResponse> => {
    const createAuth = await resolveAuthorizedContext(request, { permissions: 'instance:create' })
    if (createAuth.error || !createAuth.context) {
      return createAuth.error ?? unauthorized(request)
    }
    const creatorUserId = createAuth.context.user.id
    const parsed = createInstanceBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const body = parsed.data
    const nodeId = body.nodeId
    const name = body.name
    const gameCode = body.gameCode
    const requestId = body.requestId?.trim() || ''
    const offlinePackagePath = body.offlinePackagePath?.trim() || undefined
    const manualInstallPath = normalizeInstallPath(body.installPath)
    if (!nodeId) return businessError('请选择节点', request)
    if (nodeId !== LOCAL_NODE_ID) return businessError('当前仅支持在本地节点创建实例', request)
    if (!name) return businessError('实例名称不能为空', request)
    if (!gameCode) return businessError('请选择游戏 AppID', request)
    const selectedGame = resolveInstallableGameByAppId(gameCode)
    if (!selectedGame) return businessError('游戏 AppID 不在可安装列表中', request)
    const steamcmdCredentials = getSteamcmdLoginCredentials()
    const steamcmdConfig = await getSystemSteamcmdConfig()
    const steamcmdCommand = steamcmdConfig?.steamcmdPath?.trim() || (process.platform === 'win32' ? 'steamcmd.exe' : 'steamcmd')
    const instanceId = randomUUID()
    const installPath = manualInstallPath || await getDefaultSteamInstallPath(gameCode, instanceId)
    const pathPolicy = loadServerConfig()
    const installPathError = validateInstallPath(installPath, {
      instancesRoot: pathPolicy.instancesRoot,
      policy: pathPolicy.installPathPolicy,
    })
    if (installPathError) return businessError(installPathError, request)
    const node = await getServerNodeById(nodeId)
    if (!node) return businessError('节点不存在', request)
    if (offlinePackagePath) {
      if (pathPolicy.runtimeMode !== 'desktop') {
        return businessError('仅桌面模式支持本地离线包安装', request)
      }
      const inspected = await inspectOfflinePackage(offlinePackagePath, { appId: gameCode })
      if (!inspected.ok) {
        return businessError(inspected.error, request)
      }
      const diskCheck = checkOfflinePackageDiskSpace(installPath, inspected.info.uncompressedSizeBytes)
      if (!diskCheck.ok) {
        return businessError(diskCheck.error ?? '目标磁盘可用空间不足', request)
      }
    }
    if (!manualInstallPath) {
      app.log.info({ nodeId, gameCode: selectedGame.appId, installPath }, '创建实例未填写安装目录，已回退到默认实例数据目录')
    }

    type CreateOutcome =
      | { kind: 'ok', instance: Awaited<ReturnType<typeof createGameInstance>>, reused: boolean }
      | { kind: 'error', message: string }
      | { kind: 'memory_pressure', pressure: NonNullable<ReturnType<typeof getInstallHostMemoryPressure>> }

    const dedupeKey = requestId ? `${nodeId}:${creatorUserId}:${requestId}` : ''
    let outcome: CreateOutcome
    try {
      outcome = await withDstPortOperation(nodeId, async (): Promise<CreateOutcome> => {
        if (dedupeKey) {
          pruneExpiredCreateRequests(Date.now())
          const cached = recentCreateRequests.get(dedupeKey)
          if (cached) {
            const existing = await getGameInstanceById(cached.instanceId)
            if (existing) {
              return { kind: 'ok', instance: existing, reused: true }
            }
            recentCreateRequests.delete(dedupeKey)
          }
        }

        const existingOnNode = await listGameInstances({ nodeId })
        const comparableName = normalizeComparableInstanceName(name)
        const duplicateName = existingOnNode.find(item => normalizeComparableInstanceName(item.name) === comparableName)
        if (duplicateName) {
          return { kind: 'error', message: `实例名称「${name}」已存在，请更换名称` }
        }
        const pathConflict = findConflictingInstallPathInstance(installPath, existingOnNode)
        if (pathConflict) {
          return {
            kind: 'error',
            message: pathConflict.relation === 'same'
              ? `安装目录已被实例「${pathConflict.instance.name}」占用，请更换目录`
              : `安装目录与实例「${pathConflict.instance.name}」的目录存在包含关系，请更换独立目录`,
          }
        }

        let gamePort = normalizePort(body.gamePort)
        if (gameCode === DST_APP_ID) {
          if (gamePort === null) {
            gamePort = await allocateDstGamePort(nodeId)
          }
          else {
            const reserved = await collectReservedDstPortsOnNode(nodeId)
            if (!isDstPortBlockAvailable(gamePort, reserved)) throw new Error('游戏端口对应的端口组无效或已被预留')
            const conflicts = await findHostUdpPortConflicts(collectDstPortBlock(gamePort))
            if (conflicts.length) throw new Error(`端口 ${conflicts.join('、')} 已被占用`)
          }
        }
        const created = await createGameInstance({
          id: instanceId,
          nodeId,
          name,
          gameCode,
          status: 'pending_install',
          installPath,
          configPath: body.configPath?.trim() || null,
          queryPort: normalizePort(body.queryPort),
          gamePort,
          rconPort: normalizePort(body.rconPort),
          lastExitCode: null,
          lastCommand: '等待安装任务启动',
          lastError: null,
          autoStart: body.autoStart === true,
        })
        app.log.info({ instanceId, gameCode, installPath, gamePort: created.gamePort, steamcmdCommand }, '实例已创建，后台开始执行 SteamCMD 安装')
        try {
          await addUserInstanceGrants(creatorUserId, [created.id], creatorUserId)
        }
        catch (error) {
          await deleteGameInstanceById(created.id)
          throw error
        }
        const started = startInstallJob(app, {
          instanceId,
          appId: gameCode,
          instanceName: name,
          gamePort: created.gamePort,
          installPath,
          steamcmdCommand,
          steamcmdCredentials,
          offlinePackagePath,
        })
        if (started !== 'started') {
          await deleteGameInstanceById(instanceId)
          if (started === 'busy') return { kind: 'error', message: '该实例已有安装任务进行中' }
          const blockedPressure = getInstallHostMemoryPressure()
          if (blockedPressure) return { kind: 'memory_pressure', pressure: blockedPressure }
          return { kind: 'error', message: '宿主机内存不足，无法启动安装' }
        }
        if (dedupeKey) {
          recentCreateRequests.set(dedupeKey, {
            instanceId: created.id,
            expiresAt: Date.now() + CREATE_REQUEST_TTL_MS,
          })
        }
        return { kind: 'ok', instance: created, reused: false }
      })
    }
    catch (error) {
      return businessError(error instanceof Error ? error.message : '无法分配游戏端口', request)
    }

    if (outcome.kind === 'memory_pressure') {
      return hostMemoryPressureError(outcome.pressure, request)
    }
    if (outcome.kind === 'error') {
      return businessError(outcome.message, request)
    }
    const { instance } = outcome
    const taskId = getInstallTaskId(instance.id)
    return success({ ...instance, installTaskId: taskId, taskId }, request)
  })

  app.post('/app/instance/check-updates', async (request): Promise<ApiSuccessResponse<InstanceUpdateCheckJobStatus> | ApiErrorResponse> => {
    const body = instanceIdsBodySchema.safeParse(request.body ?? {})
    if (!body.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const scope = await resolveInstanceScope(request, 'instance:update')
    if (scope.error || !scope.instanceIds) return scope.error ?? businessError('无法确定可见实例范围', request)
    const requested = body.data.ids
    if (requested && requested.length > 0) {
      const visible = new Set(scope.instanceIds)
      if (requested.some(id => !visible.has(id))) {
        return businessError('没有该实例的访问权限', request, ErrorCode.FORBIDDEN)
      }
    }
    const steamcmdCommand = await resolveSteamcmdCommandForUpdateCheck()
    const instanceIds = requested && requested.length > 0 ? requested : [...scope.instanceIds]
    const status = enqueueInstanceUpdateCheck({
      steamcmdCommand,
      instanceIds,
      force: false,
      validateRuntime: () => ensureContainerRuntimeReady({ requireSteamcmd: true }),
    })
    return success(status, request)
  })

  app.get('/app/instance/check-updates/status', async (request): Promise<ApiSuccessResponse<InstanceUpdateCheckJobStatus> | ApiErrorResponse> => {
    const scope = await resolveInstanceScope(request, 'instance:read')
    if (scope.error || !scope.instanceIds) return scope.error ?? businessError('无法确定可见实例范围', request)
    const status = getInstanceUpdateCheckJobStatus()
    if (!status.result) return success(status, request)
    const visible = new Set(scope.instanceIds)
    const items = status.result.items.filter(item => visible.has(item.id))
    return success({
      ...status,
      result: {
        ...status.result,
        items,
        updateAvailableCount: items.filter(item => item.updateAvailable).length,
      },
    }, request)
  })

  app.post('/app/instance/update', async (request): Promise<ApiSuccessResponse<{ isSuccess: boolean, taskId?: string }> | ApiErrorResponse> => {
    const id = (request.body as { id?: string } | undefined)?.id
    try { return await withInstanceContentActivity(id ?? '', () => handleInstanceUpdate(request)) }
    catch (error) { return businessError(error instanceof Error ? error.message : '实例更新失败', request) }
  })

  async function handleInstanceUpdate(request: FastifyRequest): Promise<ApiSuccessResponse<{ isSuccess: boolean, taskId?: string }> | ApiErrorResponse> {
    const body = instanceActionBodySchema.safeParse(request.body ?? {})
    if (!body.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const id = body.data.id
    if (!id) return businessError('实例 ID 不能为空', request)
    const authorized = await authorizeInstance(request, id, 'instance:update')
    if (authorized.error) return authorized.error
    const current = await getGameInstanceById(id)
    if (!current) return businessError('实例不存在', request, ErrorCode.NOT_FOUND)
    if (current.nodeId !== LOCAL_NODE_ID) return businessError('当前仅支持本地节点执行实例命令', request)
    if (current.status === 'running') return businessError('请先停止实例后再更新服务端', request)
    if (current.status === 'pending_install' || current.status === 'installing' || isInstallJobActive(id)) {
      return businessError('实例正在安装中，请稍后再试', request)
    }
    const installPath = normalizeInstallPath(current.installPath ?? undefined)
      || await getDefaultSteamInstallPath(current.gameCode, current.id)
    const installPathError = validateInstallPath(installPath)
    if (installPathError) return businessError(installPathError, request)
    const offlinePackagePath = body.data.offlinePackagePath?.trim() || undefined
    if (offlinePackagePath) {
      if (loadServerConfig().runtimeMode !== 'desktop') {
        return businessError('仅桌面模式支持本地离线包安装', request)
      }
      const inspected = await inspectOfflinePackage(offlinePackagePath, { appId: current.gameCode })
      if (!inspected.ok) {
        return businessError(inspected.error, request)
      }
      const diskCheck = checkOfflinePackageDiskSpace(installPath, inspected.info.uncompressedSizeBytes)
      if (!diskCheck.ok) {
        return businessError(diskCheck.error ?? '目标磁盘可用空间不足', request)
      }
      await updateGameInstanceRuntime(id, {
        status: 'installing',
        lastCommand: '正在准备导入离线安装包...',
        lastError: null,
        installPercent: null,
        installLogStatus: 'running',
      })
      const started = startInstallJob(app, {
        instanceId: id,
        kind: 'install',
        backupBeforeUpdate: false,
        appId: current.gameCode,
        instanceName: current.name,
        gamePort: current.gamePort,
        installPath,
        steamcmdCommand: '',
        offlinePackagePath,
      })
      if (started === 'busy' || started === 'blocked') {
        await updateGameInstanceRuntime(id, { status: current.status, installLogStatus: null, installPercent: null })
      }
      if (started === 'busy') return businessError('该实例已有安装任务进行中', request)
      if (started === 'blocked') {
        const blockedPressure = getInstallHostMemoryPressure()
        if (blockedPressure) return hostMemoryPressureError(blockedPressure, request)
        return businessError('宿主机内存不足，无法启动安装', request)
      }
      app.log.info({ instanceId: id, gameCode: current.gameCode, installPath }, '实例开始从本地离线包导入安装')
      return success({ isSuccess: true, taskId: getInstallTaskId(id) }, request)
    }
    const steamcmdCredentials = getSteamcmdLoginCredentials()
    const steamcmdConfig = await getSystemSteamcmdConfig()
    const steamcmdCommand = steamcmdConfig?.steamcmdPath?.trim() || (process.platform === 'win32' ? 'steamcmd.exe' : 'steamcmd')
    const forceReinstall = shouldAllowInstallDespiteUpToDate({
      status: current.status,
      gameCode: current.gameCode,
      updateAvailable: current.updateAvailable,
      lastErrorPhase: current.lastErrorPhase,
    }, installPath, body.data.force)
    if (!forceReinstall) {
      const checked = await refreshInstanceUpdateStatus(current, { steamcmdCommand, forceRemote: false })
      if (checked.updateCheckError || !checked.localBuildId || !checked.remoteBuildId) {
        return businessError(`无法确认服务端版本：${checked.updateCheckError ?? '请先检查更新'}`, request)
      }
      if (checked.localBuildId === checked.remoteBuildId && !checked.updateAvailable) {
        return businessError(`当前已是最新版本（Build ${checked.localBuildId}），无需更新`, request)
      }
    }
    const backupSettings = await getSystemBackupSettings()
    await updateGameInstanceRuntime(id, {
      status: 'installing',
      lastCommand: '正在准备更新服务端...',
      lastError: null,
      installPercent: null,
      installLogStatus: 'running',
    })
    const installKind = current.lastErrorPhase === 'install' || current.installLogStatus === 'cancelled' ? 'install' : 'update'
    const started = startInstallJob(app, {
      instanceId: id,
      kind: installKind,
      backupBeforeUpdate: installKind === 'update' && backupSettings.autoBackupBeforeUpdate && fs.existsSync(path.join(installPath, 'klei-storage')),
      appId: current.gameCode,
      instanceName: current.name,
      gamePort: current.gamePort,
      installPath,
      steamcmdCommand,
      steamcmdCredentials,
      forceSteamcmd: true,
    })
    if (started === 'busy' || started === 'blocked') {
      await updateGameInstanceRuntime(id, { status: current.status, installLogStatus: null, installPercent: null })
    }
    if (started === 'busy') return businessError('该实例已有安装任务进行中', request)
    if (started === 'blocked') {
      const blockedPressure = getInstallHostMemoryPressure()
      if (blockedPressure) return hostMemoryPressureError(blockedPressure, request)
      return businessError('宿主机内存不足，无法启动安装', request)
    }
    app.log.info({ instanceId: id, gameCode: current.gameCode, installPath, forceReinstall }, '实例开始执行 SteamCMD 手动更新')
    return success({ isSuccess: true, taskId: getInstallTaskId(id) }, request)
  }

  app.post('/app/instance/allocate-ports', async (request): Promise<ApiSuccessResponse<{ gamePort: number }> | ApiErrorResponse> => {
    const body = instanceActionBodySchema.safeParse(request.body ?? {})
    if (!body.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const id = body.data.id
    if (!id) return businessError('实例 ID 不能为空', request)
    const authorized = await authorizeInstance(request, id, 'instance:ports')
    if (authorized.error) return authorized.error
    const current = await getGameInstanceById(id)
    if (!current) return businessError('实例不存在', request, ErrorCode.NOT_FOUND)
    if (current.nodeId !== LOCAL_NODE_ID) return businessError('当前仅支持本地节点执行实例命令', request)
    if (current.gameCode.trim() !== DST_APP_ID) return businessError('当前仅支持饥荒（343050）实例自动分配端口', request)
    const installPath = normalizeInstallPath(current.installPath ?? undefined) || await getDefaultSteamInstallPath(current.gameCode, current.id)
    const installPathError = validateInstallPath(installPath)
    if (installPathError) return businessError(installPathError, request)
    const applied = await applyDstPortAutoAllocate({ instanceId: id, nodeId: current.nodeId, installPath })
    if (!applied.ok) return businessError(applied.message, request)
    return success({ gamePort: applied.gamePort }, request)
  })

  app.post('/app/instance/auto-start', async (request): Promise<ApiSuccessResponse<{ isSuccess: boolean, autoStart: boolean }> | ApiErrorResponse> => {
    const body = instanceAutoStartBodySchema.safeParse(request.body ?? {})
    if (!body.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const { id, autoStart } = body.data
    const authorized = await authorizeInstance(request, id, 'instance:lifecycle')
    if (authorized.error) return authorized.error
    const current = await getGameInstanceById(id)
    if (!current) return businessError('实例不存在', request, ErrorCode.NOT_FOUND)
    if (current.nodeId !== LOCAL_NODE_ID) return businessError('当前仅支持本地节点执行实例命令', request)
    const updated = await updateGameInstanceAutoStart(id, autoStart)
    if (!updated) return businessError('实例不存在', request, ErrorCode.NOT_FOUND)
    return success({ isSuccess: true, autoStart: updated.autoStart }, request)
  })

  app.post('/app/instance/delete', async (request): Promise<ApiSuccessResponse<{ isSuccess: boolean }> | ApiErrorResponse> => {
    const body = instanceActionBodySchema.safeParse(request.body ?? {})
    if (!body.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const id = body.data.id
    if (!id) return businessError('实例 ID 不能为空', request)
    const authorized = await authorizeInstance(request, id, 'instance:delete')
    if (authorized.error) return authorized.error
    if (isScheduledUpdateActive(id)) return businessError('实例正在执行定时更新，请先停止实例以取消更新', request)
    const current = await getGameInstanceById(id)
    if (!current) return businessError('实例不存在', request, ErrorCode.NOT_FOUND)
    if (current.nodeId !== LOCAL_NODE_ID) return businessError('当前仅支持本地节点执行实例命令', request)
    if (current.status === 'pending_install' || current.status === 'installing' || isInstallJobActive(id)) {
      try { await cancelInstallJob(id) }
      catch (error) { return businessError(error instanceof Error ? error.message : '安装任务清理失败，请稍后再次停止', request) }
    }
    const runtimeError = await requireContainerRuntime(request)
    if (runtimeError) return runtimeError
    if (current.status === 'running' || current.containerId) {
      await markInstanceManualStop(id)
      try {
        app.log.info({ instanceId: id }, '删除实例前自动停止运行中的容器')
        await stopInstanceContainer(id)
        await removeInstanceContainer(id)
      }
      catch (error) {
        return businessError(error instanceof Error ? error.message : '删除前停止实例失败', request)
      }
    }
    else {
      await removeInstanceContainer(id)
    }
    clearInstallJobTracking(id)
    deleteInstallLogFile(getInstallLogsDirPath(), id)
    const installPath = normalizeInstallPath(current.installPath ?? undefined)
      || await getDefaultSteamInstallPath(current.gameCode, current.id)
    const installPathError = validateInstallPath(installPath)
    if (installPathError) return businessError(installPathError, request)
    const backupSettings = await getSystemBackupSettings()
    if (backupSettings.autoBackupBeforeDelete && fs.existsSync(path.join(installPath, 'klei-storage'))) {
      const backupResult = await createInstanceBackup({
        app,
        instanceId: id,
        kind: 'pre_delete',
        note: `删除实例前自动备份（${current.name}）`,
        saveBeforeArchive: false,
      })
      if (backupResult.ok) app.log.info({ instanceId: id, backupId: backupResult.backup?.id }, '删除前自动备份完成')
      else app.log.warn({ instanceId: id, message: backupResult.message }, '删除前自动备份失败，继续执行删除')
    }
    const deleted = await deleteGameInstanceById(id)
    if (!deleted) return businessError('实例不存在', request, ErrorCode.NOT_FOUND)
    const remainingOnNode = await listGameInstances({ nodeId: current.nodeId })
    if (hasProtectedInstallPathReference(installPath, remainingOnNode, { excludeInstanceId: id })) {
      app.log.warn({ instanceId: id, installPath }, '检测到其他实例仍共享该安装目录，已跳过物理目录删除以保护现有存档')
    }
    else if (fs.existsSync(installPath)) {
      try {
        fs.rmSync(installPath, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 })
      }
      catch (error) {
        const message = error instanceof Error ? error.message : '删除实例目录失败'
        app.log.warn({ instanceId: id, installPath, error: message }, '实例记录已删除，但实例目录清理失败，请手动处理')
      }
    }
    instanceConsoleLogStore.removeInstance(id)
    await removePlayerProfilesByInstance(id).catch((error) => {
      app.log.warn({ instanceId: id, error }, '清理实例玩家档案失败')
    })
    await deleteInstanceGrantsByInstanceId(id).catch((error) => {
      app.log.warn({ instanceId: id, error }, '清理实例授权失败')
    })
    await deleteAiSessionsByInstanceId(id).catch((error) => {
      app.log.warn({ instanceId: id, error }, '清理实例 AI 诊断会话失败')
    })
    await deleteInstanceModVersionsByInstanceId(id).catch((error) => {
      app.log.warn({ instanceId: id, error }, '清理实例 Mod 历史版本记录失败')
    })
    return success({ isSuccess: true }, request)
  })
}
