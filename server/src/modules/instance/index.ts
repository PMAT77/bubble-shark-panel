import { validateInstallPath } from './install-path-validation'
import { reconcileInstanceRuntimeState } from './runtime-reconciliation'
import { instanceStartSource } from './start-source'
import { shardStartPayloadSchema } from '../../../../shared/contracts/shard'
import { readClusterShardEnabledFromInstall } from '../../infra/game-adapter/dst/shard-service'
import { startMemoryProtectionWatch, stopMemoryProtectionWatch } from './memory-watch'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { withInstanceContentActivity } from '../../shared/instance-content/operation'
import type { ApiErrorResponse, ApiSuccessResponse } from '../../../../shared/contracts/api'
import type {
  PlayerSummariesDto,
  RoomSummariesDto,
  WorldSummariesDto,
} from '../../../../shared/contracts/dst-summary'
import {
  createInstanceBodySchema,
  instanceActionBodySchema,
  instanceIdsBodySchema,
  instanceListQuerySchema,
  instanceStatusCountsQuerySchema,
} from '../../../../shared/contracts/instance'
import type {
  InstanceListQuery,
  InstanceStatusCounts,
  InstanceSummaryItem,
  InstallableGameItem,
} from '../../../../shared/contracts/instance'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { hasInstanceWorldManifest } from '../../infra/game-adapter/dst/world-registry'
import path from 'node:path'
import process from 'node:process'
import {
  createGameInstance,
  deleteGameInstanceById,
  getGameInstanceById,
  getServerNodeById,
  getSystemSteamcmdConfig,
  listGameInstances,
  removePlayerProfilesByInstance,
  updateGameInstanceRuntime,
} from '../../shared/db/index'
import {
  deleteInstallLogFile,
} from '../../shared/instance-install/log-store'
import { registerInstanceInstallLogRoutes } from './install-log-routes'
import { isSteamcmdAppUpdateBusy } from '../../infra/container/steamcmd-app-update-queue'
import { isSteamcmdImagePresent } from '../../infra/container'
import {
  buildDstStartBlockedMessage,
  diagnoseDstInstallReadiness,
} from '../../infra/game-adapter/dst/install-readiness'
import { DST_APP_ID } from '../../infra/game-adapter/dst/constants'
import { ensureDstLayout } from '../../infra/game-adapter/dst/cluster-config'
import { syncInstanceModFilesFromDb } from '../mod/mod-file-sync-service'
import { createInstanceBackup } from '../backup/backup-service'
import { addUserInstanceGrants, deleteInstanceGrantsByInstanceId, getSystemBackupSettings } from '../../shared/db/index'
import { allocateDstGamePort, collectReservedDstPortsOnNode, isDstPortBlockAvailable } from './dst-port-service'
import { withDstPortOperation } from '../../shared/instance/dst-port-operation'
import { collectDstPortBlock } from '../../infra/game-adapter/dst/port-allocation'
import { findHostUdpPortConflicts } from '../../infra/game-adapter/dst/port-conflict'
import { registerDstContainerCommandPort } from '../../shared/instance/dst-container-command-port'
import { applyDstPortAutoAllocate, resolveDstGamePortForStart } from './dst-port-sync'
import { ErrorCode } from '../../../../shared/constants/error-code'
import type { PermissionKey } from '../../../../shared/constants/permissions'
import {
  ensureContainerRuntimeReady,
  isInstanceContainerRunning,
  removeInstanceContainer,
  resolveDefaultInstanceInstallPath,
  resolveInstanceContainerRef,
  readRecentInstanceContainerLogLines,
  sendInstanceContainerCommand,
  startInstanceContainer,
  stopInstanceContainer,
  recoverInstanceStartup,
} from './container-lifecycle'
import { registerInstanceResourceRoutes } from './resource-settings'
import { cancelStartupTask, currentStartupTask, getStartupSnapshot, startupIsActive, suspendStartupTasks } from './startup-state'
import { instanceResourcesQuerySchema } from '../../../../shared/contracts/instance-resources'
import {
  cancelInstallJob,
  clearInstallJobTracking,
  getInstallLogsDirPath,
  getSteamcmdLoginCredentials,
  getInstallHostMemoryPressure,
  isAnyInstallJobActive,
  isInstallJobActive,
  reconcileOrphanedSteamcmdOnPanelReady,
  shouldAllowInstallDespiteUpToDate,
  startInstallJob,
  getInstallTaskId,
  projectInstanceInstallTask,
} from './install-service'
import { prepareInstallPathForRuntime } from './install-path'
import { registerInstanceScheduledOps } from './scheduled-entry'
import { cancelScheduledUpdate, cleanupInterruptedScheduledUpdate, isScheduledUpdateActive, runScheduledUpdate } from './scheduled-update'
import { registerWorldMaintenanceStart } from './world-maintenance-entry'
import { buildInternalInstanceRequest, registerPluginInstanceOps } from './instance-plugin-ops'
import { startInstanceExitWatch } from './exit-watch'
import { businessError, success, unauthorized } from '../../shared/http/response'
import { hostMemoryPressureError } from '../../shared/http/host-memory-pressure-error'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { registerInstanceMetricsRoute } from './metrics'
import { registerMigrationExportRoutes } from './migration-export-routes'
import { registerInstanceRoutes } from './instance-routes'
import { getPlayerSummaries, getRoomSummaries, getWorldSummaries, toInstanceSummaryItem } from './dst-summary'
import type { InstanceUpdateCheckJobStatus } from './update-check'
import {
  enqueueInstanceUpdateCheck,
  getInstanceUpdateCheckJobStatus,
  refreshInstanceUpdateStatus,
  resolveStartBlockedByPendingUpdate,
  resolveSteamcmdCommandForUpdateCheck,
  scheduleInstanceUpdateChecks,
} from './update-check'
import { authorizeInstance, requirePermission, resolveAnyReadPermission, resolveAuthorizedContext, resolveInstanceScope, resolveVisibleInstanceIds } from '../system/auth'
import { loadServerConfig } from '../../shared/config'

const LOCAL_NODE_ID = 'local-node'

/**
 * 实例级启动锁：同一实例的启动必须串行。
 * 并发调用（双击、多标签页、前端重试）会同时读到「容器未运行」，随后各自创建同名容器，
 * 第二个因重名失败并把实例误标成 error，而实例其实已在运行。
 */
const instanceStartLocks = new Set<string>()
const INSTALLABLE_GAMES: InstallableGameItem[] = [
  {
    appId: '343050',
    name: '饥荒联机（Dedicated Server）',
    steamcmdLoginMode: 'anonymous',
  },
]

/**
 * 实例模块的鉴权入口（**不带实例维度**）。
 *
 * 默认 `instance:read`：列表、可安装游戏清单、状态计数这类「聚合读」用它。
 * **针对某个实例的操作不要用它**，改用 `authorizeInstance`——
 * 后者在权限点之外还会校验该账号对这个实例的授权，并拒绝游客角色的写操作。
 */
async function verifyAuthorized(
  request: FastifyRequest,
  permission: PermissionKey = 'instance:read',
): Promise<ApiErrorResponse | undefined> {
  return requirePermission(request, permission)
}

function normalizePort(value: number | undefined): number | null {
  if (typeof value === 'undefined') {
    return null
  }
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    return null
  }
  return value
}

function normalizeInstallPath(value: string | undefined): string {
  return value?.trim() ?? ''
}

function resolveInstallableGameByAppId(value: string | undefined): InstallableGameItem | undefined {
  const appId = value?.trim() ?? ''
  return INSTALLABLE_GAMES.find(game => game.appId === appId)
}

async function getDefaultSteamInstallPath(_gameCode: string, instanceId: string): Promise<string> {
  return resolveDefaultInstanceInstallPath(instanceId)
}

async function checkContainerInstallReady(): Promise<{ ok: boolean, message?: string }> {
  return ensureContainerRuntimeReady()
}

async function requireContainerRuntime(request: FastifyRequest): Promise<ApiErrorResponse | undefined> {
  const runtimeReady = await checkContainerInstallReady()
  if (!runtimeReady.ok) {
    return businessError(runtimeReady.message ?? '游戏运行时未就绪', request)
  }
}

/**
 * 列表类路由的公共前半段：**判这张列表自己的读权限** + 按实例授权过滤 + 把运行态同步到最新。
 *
 * `permission` 是这张列表自己的读权限点（房间列表 `room:read`、世界列表 `world:read`、
 * 玩家列表 `player:read`），**不是** `instance:read`——那正是这次解耦的关键：
 * 一个模块的列表只需要它自己的读权限，否则"看房间"会被迫等于"能看实例管理"。
 */
async function resolveVisibleInstances(
  app: FastifyInstance,
  request: FastifyRequest,
  permission: PermissionKey,
  payload: InstanceListQuery,
): Promise<{ error?: ApiErrorResponse, instances?: Awaited<ReturnType<typeof listGameInstances>> }> {
  const scope = await resolveInstanceScope(request, permission)
  if (scope.error || !scope.instanceIds) {
    return { error: scope.error ?? businessError('无法确定可见实例范围', request) }
  }
  await reconcileInstanceRuntimeState(app)
  const instances = await listGameInstances({
    nodeId: payload.nodeId?.trim() || undefined,
    status: payload.status,
    keyword: payload.keyword?.trim() || undefined,
  })
  // 可见范围是**过滤条件**而不是提示：没被授权的实例，连"存在过"都不该出现
  const visible = new Set(scope.instanceIds)
  return { instances: instances.filter(item => visible.has(item.id)) }
}

async function handleListInstances(
  app: FastifyInstance,
  request: FastifyRequest,
  payload: InstanceListQuery,
): Promise<ApiSuccessResponse<Awaited<ReturnType<typeof listGameInstances>>> | ApiErrorResponse> {
  const resolved = await resolveVisibleInstances(app, request, 'instance:read', payload)
  if (resolved.error || !resolved.instances) {
    return resolved.error ?? businessError('无法确定可见实例范围', request)
  }
  return success(resolved.instances.map(instance => ({
    ...projectInstanceInstallTask(instance), startup: getStartupSnapshot(instance.id, instance.lastStartupReport),
  })), request)
}

/** 单次遍历统计各状态实例数（全量口径，供统计卡使用） */
function countInstanceStatus(
  instances: Awaited<ReturnType<typeof listGameInstances>>,
): InstanceStatusCounts {
  const counts: InstanceStatusCounts = {
    total: 0,
    pendingInstall: 0,
    running: 0,
    stopped: 0,
    installing: 0,
    error: 0,
  }
  for (const item of instances) {
    counts.total++
    switch (item.status) {
      case 'pending_install':
        counts.pendingInstall++
        break
      case 'running':
        counts.running++
        break
      case 'stopped':
        counts.stopped++
        break
      case 'installing':
        counts.installing++
        break
      case 'error':
        counts.error++
        break
    }
  }
  return counts
}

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
  app.get('/app/instance/startup', async (request) => {
    const parsed = instanceResourcesQuerySchema.safeParse(request.query)
    if (!parsed.success) return businessError('请求参数无效', request)
    const auth = await authorizeInstance(request, parsed.data.id, 'instance:read')
    if (auth.error) return auth.error
    const instance = await getGameInstanceById(parsed.data.id)
    if (!instance) return businessError('实例不存在', request)
    await recoverInstanceStartup(app, instance)
    return success(getStartupSnapshot(instance.id, instance.lastStartupReport), request)
  })
  // 迁移包导出：把实例存档整理成另一台机器可直接导入的包（报告与打包共用集群迁移模块）
  registerMigrationExportRoutes(app)
  app.post('/app/instance/list', async (request) => {
    const body = instanceListQuerySchema.safeParse(request.body ?? {})
    if (!body.success) {
      return businessError('请求参数无效', request)
    }
    return handleListInstances(app, request, body.data)
  })

  // 统计卡计数：跟随节点/关键词范围，不受 status 筛选影响，前端切换状态标签时数字保持稳定
  app.post('/app/instance/status-counts', async (request): Promise<ApiSuccessResponse<InstanceStatusCounts> | ApiErrorResponse> => {
    const body = instanceStatusCountsQuerySchema.safeParse(request.body ?? {})
    if (!body.success) {
      return businessError('请求参数无效', request)
    }
    const scope = await resolveInstanceScope(request, 'instance:read')
    if (scope.error || !scope.instanceIds) {
      return scope.error ?? businessError('无法确定可见实例范围', request)
    }
    await reconcileInstanceRuntimeState(app)
    const instances = await listGameInstances({
      nodeId: body.data.nodeId?.trim() || undefined,
      keyword: body.data.keyword?.trim() || undefined,
    })
    // 计数也要过滤：否则无权账号能从"共 5 个实例"这类数字里推断出别的实例存在
    const visible = new Set(scope.instanceIds)
    return success(countInstanceStatus(instances.filter(item => visible.has(item.id))), request)
  })

  /**
   * 三个「按模块投影」的列表接口：房间 / 世界 / 玩家。
   *
   * 为什么不是一个共用接口：菜单可见性的唯一判据是**读权限点**，而这些列表页各有自己的
   * 读权限。共用一个要求 `instance:read` 的接口，就会逼出"取消「查看实例」把房间/世界/玩家
   * （以及 Mod/备份/计划任务/成员管理）的菜单一起收走"这种耦合。拆开之后，每个模块自己的
   * 读权限就够用，返回的数据也只剩这一页要用的字段。
   */
  app.post('/app/instance/room-summaries', async (request): Promise<ApiSuccessResponse<RoomSummariesDto> | ApiErrorResponse> => {
    const body = instanceListQuerySchema.safeParse(request.body ?? {})
    if (!body.success) {
      return businessError('请求参数无效', request)
    }
    const resolved = await resolveVisibleInstances(app, request, 'room:read', body.data)
    if (resolved.error || !resolved.instances) {
      return resolved.error ?? businessError('无法确定可见实例范围', request)
    }
    return success(await getRoomSummaries(resolved.instances), request)
  })

  app.post('/app/instance/world-summaries', async (request): Promise<ApiSuccessResponse<WorldSummariesDto> | ApiErrorResponse> => {
    const body = instanceListQuerySchema.safeParse(request.body ?? {})
    if (!body.success) {
      return businessError('请求参数无效', request)
    }
    const resolved = await resolveVisibleInstances(app, request, 'world:read', body.data)
    if (resolved.error || !resolved.instances) {
      return resolved.error ?? businessError('无法确定可见实例范围', request)
    }
    return success(await getWorldSummaries(resolved.instances), request)
  })

  app.post('/app/instance/player-summaries', async (request): Promise<ApiSuccessResponse<PlayerSummariesDto> | ApiErrorResponse> => {
    const body = instanceListQuerySchema.safeParse(request.body ?? {})
    if (!body.success) {
      return businessError('请求参数无效', request)
    }
    const resolved = await resolveVisibleInstances(app, request, 'player:read', body.data)
    if (resolved.error || !resolved.instances) {
      return resolved.error ?? businessError('无法确定可见实例范围', request)
    }
    return success(await getPlayerSummaries(resolved.instances), request)
  })

  /**
   * 实例标识选项：给「要在界面上选一个实例」的模块用——Mod 订阅、建存档备份、
   * 建计划任务、给成员分配实例。
   *
   * 只返回 `instanceSummaryItemSchema`（id / 名称 / 游戏 / 状态 / 最近错误），
   * **不含安装路径、端口与节点**；范围照旧按实例授权过滤。
   * 权限是"任一能在界面上看到实例的读权限点"，所以这些模块的菜单只需要自己的那个读权限。
   */
  app.post('/app/instance/options', async (request): Promise<ApiSuccessResponse<InstanceSummaryItem[]> | ApiErrorResponse> => {
    const body = instanceListQuerySchema.safeParse(request.body ?? {})
    if (!body.success) {
      return businessError('请求参数无效', request)
    }
    const auth = await resolveAnyReadPermission(request, [
      'instance:read',
      'mod:read',
      'backup:read',
      'schedule:read',
      'member:read',
      'player:read',
    ])
    if (auth.error || !auth.context) {
      return auth.error ?? businessError('无法确定可见实例范围', request)
    }
    const visible = new Set(await resolveVisibleInstanceIds(request, auth.context.user.id))
    await reconcileInstanceRuntimeState(app)
    const instances = await listGameInstances({
      nodeId: body.data.nodeId?.trim() || undefined,
      status: body.data.status,
      keyword: body.data.keyword?.trim() || undefined,
    })
    return success(
      instances.filter(item => visible.has(item.id)).map(toInstanceSummaryItem),
      request,
    )
  })

  app.get('/app/instance/games', async (request): Promise<ApiSuccessResponse<InstallableGameItem[]> | ApiErrorResponse> => {
    const authError = await verifyAuthorized(request)
    if (authError) {
      return authError
    }
    return success(INSTALLABLE_GAMES, request)
  })

  registerInstanceInstallLogRoutes(app)

  app.post('/app/instance/create', async (request): Promise<ApiSuccessResponse<Awaited<ReturnType<typeof createGameInstance>>> | ApiErrorResponse> => {
    // 创建不针对已有实例，所以不需要实例授权；但要用到创建者身份去补授权，因此取完整上下文
    const createAuth = await resolveAuthorizedContext(request, { permissions: 'instance:create' })
    if (createAuth.error || !createAuth.context) {
      return createAuth.error ?? unauthorized(request)
    }
    const creatorUserId = createAuth.context.user.id
    const parsed = createInstanceBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return businessError('请求参数无效', request)
    }
    const body = parsed.data
    const nodeId = body.nodeId
    const name = body.name
    const gameCode = body.gameCode
    const manualInstallPath = normalizeInstallPath(body.installPath)
    if (!nodeId) {
      return businessError('请选择节点', request)
    }
    if (nodeId !== LOCAL_NODE_ID) {
      return businessError('当前仅支持在本地节点创建实例', request)
    }
    if (!name) {
      return businessError('实例名称不能为空', request)
    }
    if (!gameCode) {
      return businessError('请选择游戏 AppID', request)
    }
    const selectedGame = resolveInstallableGameByAppId(gameCode)
    if (!selectedGame) {
      return businessError('游戏 AppID 不在可安装列表中', request)
    }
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
    if (installPathError) {
      return businessError(installPathError, request)
    }
    const node = await getServerNodeById(nodeId)
    if (!node) {
      return businessError('节点不存在', request)
    }
    if (!manualInstallPath) {
      app.log.info({
        nodeId,
        gameCode: selectedGame.appId,
        installPath,
      }, '创建实例未填写安装目录，已回退到默认实例数据目录')
    }
    const create = async () => {
      let gamePort = normalizePort(body.gamePort)
      if (gameCode === DST_APP_ID) {
        if (gamePort === null) gamePort = await allocateDstGamePort(nodeId)
        else {
          const reserved = await collectReservedDstPortsOnNode(nodeId)
          if (!isDstPortBlockAvailable(gamePort, reserved)) throw new Error('游戏端口对应的端口组无效或已被预留')
          const conflicts = await findHostUdpPortConflicts(collectDstPortBlock(gamePort))
          if (conflicts.length) throw new Error(`端口 ${conflicts.join('、')} 已被占用`)
        }
      }
      return createGameInstance({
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
      })
    }
    let instance
    try {
      instance = await (gameCode === DST_APP_ID ? withDstPortOperation(nodeId, create) : create())
    }
    catch (error) {
      return businessError(error instanceof Error ? error.message : '无法分配游戏端口', request)
    }
    const { gamePort } = instance
    app.log.info({
      instanceId,
      gameCode,
      installPath,
      gamePort,
      steamcmdCommand,
    }, '实例已创建，后台开始执行 SteamCMD 安装')
    // 先授权再启动，后台任务即使很快结束，创建者也能看到实例及失败原因。
    try { await addUserInstanceGrants(creatorUserId, [instance.id], creatorUserId) }
    catch (error) { await deleteGameInstanceById(instance.id); throw error }
    const started = startInstallJob(app, {
      instanceId,
      appId: gameCode,
      instanceName: name,
      gamePort,
      installPath,
      steamcmdCommand,
      steamcmdCredentials,
    })
    if (started !== 'started') {
      // 兜底回收：安装任务没能起来就不要留下这条记录，
      // 否则用户看到「创建成功」而实例永远停在等待安装。
      await deleteGameInstanceById(instanceId)
      if (started === 'busy') {
        return businessError('该实例已有安装任务进行中', request)
      }
      const blockedPressure = getInstallHostMemoryPressure()
      if (blockedPressure) {
        return hostMemoryPressureError(blockedPressure, request)
      }
      return businessError('宿主机内存不足，无法启动安装', request)
    }
    return success({ ...instance, installTaskId: getInstallTaskId(instance.id), taskId: getInstallTaskId(instance.id) }, request)
  })

  app.post('/app/instance/check-updates', async (request): Promise<ApiSuccessResponse<InstanceUpdateCheckJobStatus> | ApiErrorResponse> => {
    const body = instanceIdsBodySchema.safeParse(request.body ?? {})
    if (!body.success) {
      return businessError('请求参数无效', request)
    }
    const scope = await resolveInstanceScope(request, 'instance:update')
    if (scope.error || !scope.instanceIds) {
      return scope.error ?? businessError('无法确定可见实例范围', request)
    }
    const requested = body.data.ids
    if (requested && requested.length > 0) {
      // 批量接口不做部分执行：只更新其中几个会让用户以为漏选了实例
      const visible = new Set(scope.instanceIds)
      if (requested.some(id => !visible.has(id))) {
        return businessError('没有该实例的访问权限', request, ErrorCode.FORBIDDEN)
      }
    }
    const steamcmdCommand = await resolveSteamcmdCommandForUpdateCheck()
    /**
     * 缺省（不传 ids）此前表示「**全部实例**」——对一个只能看到两个实例的账号来说，
     * 那等于让它批量更新别人机器上的实例。现在缺省是「全部**可见**实例」。
     */
    const instanceIds = requested && requested.length > 0 ? requested : [...scope.instanceIds]
    const status = enqueueInstanceUpdateCheck({
      steamcmdCommand,
      instanceIds,
      force: false,
      validateRuntime: checkContainerInstallReady,
    })
    return success(status, request)
  })

  app.get('/app/instance/check-updates/status', async (request): Promise<ApiSuccessResponse<InstanceUpdateCheckJobStatus> | ApiErrorResponse> => {
    const scope = await resolveInstanceScope(request, 'instance:read')
    if (scope.error || !scope.instanceIds) {
      return scope.error ?? businessError('无法确定可见实例范围', request)
    }
    const status = getInstanceUpdateCheckJobStatus()
    if (!status.result) {
      return success(status, request)
    }
    // 结果里逐条带实例名与版本，不过滤就等于把别人的实例清单一并交了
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
    if (!body.success) {
      return businessError('请求参数无效', request)
    }
    const id = body.data.id
    if (!id) {
      return businessError('实例 ID 不能为空', request)
    }
    const authorized = await authorizeInstance(request, id, 'instance:update')
    if (authorized.error) {
      return authorized.error
    }
    const current = await getGameInstanceById(id)
    if (!current) {
      return businessError('实例不存在', request)
    }
    if (current.nodeId !== LOCAL_NODE_ID) {
      return businessError('当前仅支持本地节点执行实例命令', request)
    }
    if (current.status === 'running') {
      return businessError('请先停止实例后再更新服务端', request)
    }
    if (current.status === 'pending_install' || current.status === 'installing' || isInstallJobActive(id)) {
      return businessError('实例正在安装中，请稍后再试', request)
    }
    if (isInstallJobActive(id)) {
      return businessError('该实例已有安装任务进行中', request)
    }
    const installPath = normalizeInstallPath(current.installPath ?? undefined)
      || await getDefaultSteamInstallPath(current.gameCode, current.id)
    const installPathError = validateInstallPath(installPath)
    if (installPathError) {
      return businessError(installPathError, request)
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
      const checked = await refreshInstanceUpdateStatus(current, {
        steamcmdCommand,
        forceRemote: false,
      })
      if (checked.updateCheckError || !checked.localBuildId || !checked.remoteBuildId) {
        return businessError(`无法确认服务端版本：${checked.updateCheckError ?? '请先检查更新'}`, request)
      }
      if (
        checked.localBuildId
        && checked.remoteBuildId
        && checked.localBuildId === checked.remoteBuildId
        && !checked.updateAvailable
      ) {
        return businessError(
          `当前已是最新版本（Build ${checked.localBuildId}），无需更新`,
          request,
        )
      }
    }
    // 备份在同一后台任务和文件活动上下文中执行，失败必须停止更新。
    const backupSettings = await getSystemBackupSettings()
    // 须在 startInstallJob 之前写入 installing：本地复制可在数百毫秒内完成，
    // 若后置写入会覆盖 finalize 已设置的 stopped，重启后面板会误判为安装中断。
    await updateGameInstanceRuntime(id, {
      status: 'installing',
      lastCommand: '正在准备更新服务端...',
      lastError: null,
      installPercent: null,
      installLogStatus: 'running',
    })
    const started = startInstallJob(app, {
      instanceId: id,
      kind: current.lastErrorPhase === 'install' || current.installLogStatus === 'cancelled' ? 'install' : 'update',
      backupBeforeUpdate: backupSettings.autoBackupBeforeUpdate && fs.existsSync(path.join(installPath, 'klei-storage')),
      appId: current.gameCode,
      instanceName: current.name,
      gamePort: current.gamePort,
      installPath,
      steamcmdCommand,
      steamcmdCredentials,
      forceSteamcmd: true,
    })
    if (started === 'busy' || started === 'blocked') {
      // 状态已经写成 installing 而任务没起来：必须写回原状态，否则实例卡在「安装中」，
      // 启动与再次更新都会被拒绝，只能等刷新列表时由 reconcile 改成 error。
      await updateGameInstanceRuntime(id, {
        status: current.status,
        installLogStatus: null,
        installPercent: null,
      })
    }
    if (started === 'busy') {
      return businessError('该实例已有安装任务进行中', request)
    }
    if (started === 'blocked') {
      const blockedPressure = getInstallHostMemoryPressure()
      if (blockedPressure) {
        return hostMemoryPressureError(blockedPressure, request)
      }
      return businessError('宿主机内存不足，无法启动安装', request)
    }
    app.log.info({
      instanceId: id,
      gameCode: current.gameCode,
      installPath,
      forceReinstall,
    }, '实例开始执行 SteamCMD 手动更新')
    return success({ isSuccess: true, taskId: getInstallTaskId(id) }, request)
  }

  app.post('/app/instance/allocate-ports', async (request): Promise<ApiSuccessResponse<{ gamePort: number }> | ApiErrorResponse> => {
    const body = instanceActionBodySchema.safeParse(request.body ?? {})
    if (!body.success) {
      return businessError('请求参数无效', request)
    }
    const id = body.data.id
    if (!id) {
      return businessError('实例 ID 不能为空', request)
    }
    const authorized = await authorizeInstance(request, id, 'instance:ports')
    if (authorized.error) {
      return authorized.error
    }
    const current = await getGameInstanceById(id)
    if (!current) {
      return businessError('实例不存在', request)
    }
    if (current.nodeId !== LOCAL_NODE_ID) {
      return businessError('当前仅支持本地节点执行实例命令', request)
    }
    if (current.gameCode.trim() !== DST_APP_ID) {
      return businessError('当前仅支持饥荒（343050）实例自动分配端口', request)
    }
    const installPath = normalizeInstallPath(current.installPath ?? undefined) || await getDefaultSteamInstallPath(current.gameCode, current.id)
    const installPathError = validateInstallPath(installPath)
    if (installPathError) {
      return businessError(installPathError, request)
    }
    const applied = await applyDstPortAutoAllocate({
      instanceId: id,
      nodeId: current.nodeId,
      installPath,
    })
    if (!applied.ok) {
      return businessError(applied.message, request)
    }
    return success({ gamePort: applied.gamePort }, request)
  })

  app.post('/app/instance/start', async (request): Promise<ApiSuccessResponse<{ isSuccess: boolean, taskId?: string }> | ApiErrorResponse> => {
    try {
      return await handleInstanceStart(request)
    }
    catch (error) {
      const message = error instanceof Error ? error.message : '启动实例失败'
      request.log.error({ err: error }, '启动实例时发生未处理异常')
      return businessError(message, request)
    }
  })

  app.post('/app/instance/shards/start', async (request) => {
    const body = shardStartPayloadSchema.safeParse(request.body ?? {})
    if (!body.success) return businessError('请求参数无效', request)
    const authorized = await authorizeInstance(request, body.data.instanceId, 'instance:lifecycle')
    if (authorized.error) return authorized.error
    request.body = { ...body.data, id: body.data.instanceId }
    return handleInstanceStart(request, { target: body.data.shard })
  })

  async function handleInstanceStart(request: FastifyRequest, options?: { skipAuth?: boolean, target?: 'master' | 'caves' }): Promise<ApiSuccessResponse<{ isSuccess: boolean, taskId?: string }> | ApiErrorResponse> {
    const id = (request.body as { id?: string } | undefined)?.id
    if (!id) return handleInstanceStartUnlocked(request, options)
    try { return await withInstanceContentActivity(id, () => handleInstanceStartUnlocked(request, options)) }
    catch (error) { return businessError(error instanceof Error ? error.message : '启动实例失败', request) }
  }

  async function handleInstanceStartUnlocked(request: FastifyRequest, options?: { skipAuth?: boolean, target?: 'master' | 'caves' }): Promise<ApiSuccessResponse<{ isSuccess: boolean, taskId?: string }> | ApiErrorResponse> {
    const body = instanceActionBodySchema.safeParse(request.body ?? {})
    if (!body.success) {
      return businessError('请求参数无效', request)
    }
    const id = body.data.id
    // skipAuth 是**内部调用**通道（计划任务、插件生命周期）：它们的授权由调用方保证，
    // 不走用户鉴权。这条分支的存在正是为什么它需要被显式写出来，而不是靠请求头绕。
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
      return businessError('实例不存在', request)
    }
    if (current.nodeId !== LOCAL_NODE_ID) {
      return businessError('当前仅支持本地节点执行实例命令', request)
    }
    if (startupIsActive(getStartupSnapshot(id, current.lastStartupReport))) {
      return businessError('该实例正在排队或启动中', request)
    }
    const pendingCleanup = currentStartupTask(id)
    if (current.runtimeFailureKind === 'memory_protection' && (options?.skipAuth || instanceStartSource.getStore() === 'automatic')) return businessError('实例已内存保护停止，需要用户手动检查资源后启动', request)
    if (current.runtimeFailureKind === 'memory_protection' && !current.lastStartupReport?.protectionStop?.cleanupCompleted) return businessError('内存保护清理未完成，请先再次停止实例', request)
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
      // 三者的失败文案相同，但排障必须知道是哪一类占用；定时更新被拒时会直接停用任务。
      app.log.info({ instanceId: id, ownInstall, anyInstall, steamcmdBusy }, '实例启动被 SteamCMD/安装互斥拒绝')
      return businessError('当前有实例正在安装或更新游戏文件（SteamCMD），请等待完成后再启动', request)
    }
    if (current.lastStartupReport?.worlds || current.installPath && hasInstanceWorldManifest(current.installPath)) {
      const updateBlockMessage = await resolveStartBlockedByPendingUpdate(current)
      if (updateBlockMessage) return businessError(updateBlockMessage, request)
      const started = await startInstanceContainer(app, {
        instanceId: id, gameCode: current.gameCode, installPath: current.installPath ?? '', instanceName: current.name,
        gamePort: current.gamePort, target: options?.target ?? 'all',
        source: options?.skipAuth || instanceStartSource.getStore() === 'automatic' ? 'automatic' : 'manual',
      })
      return started.ok ? success({ isSuccess: true, taskId: started.taskId }, request) : businessError(started.message, request)
    }
    if (await isInstanceContainerRunning(id)) {
      if (options?.target === 'master') return businessError('主世界已经运行', request)
      if (!options?.target && (!current.installPath || !readClusterShardEnabledFromInstall(current.installPath) || await isInstanceContainerRunning(id, 'caves'))) return success({ isSuccess: true }, request)
      const started = await startInstanceContainer(app, {
        instanceId: id, gameCode: current.gameCode, installPath: current.installPath ?? '', instanceName: current.name,
        gamePort: current.gamePort, target: options?.target ?? 'all',
        source: options?.skipAuth || instanceStartSource.getStore() === 'automatic' ? 'automatic' : 'manual',
      })
      return started.ok ? success({ isSuccess: true, taskId: started.taskId }, request) : businessError(started.message, request)
    }
    if (options?.target === 'caves') return businessError('请先启动主世界并等待就绪', request)
    const installPath = normalizeInstallPath(current.installPath ?? undefined) || await getDefaultSteamInstallPath(current.gameCode, current.id)
    const installPathError = validateInstallPath(installPath)
    if (installPathError) {
      await updateGameInstanceRuntime(id, {
        status: 'error',
        lastError: installPathError,
        lastErrorPhase: 'install',
      })
      return businessError(installPathError, request)
    }
    const ensureDirError = prepareInstallPathForRuntime(installPath)
    if (ensureDirError) {
      const errorMessage = `安装目录创建失败: ${ensureDirError}`
      await updateGameInstanceRuntime(id, {
        status: 'error',
        lastError: errorMessage,
        lastErrorPhase: 'install',
      })
      return businessError(errorMessage, request)
    }
    if (!fs.existsSync(installPath)) {
      const errorMessage = '安装路径不存在，请重新执行实例安装'
      await updateGameInstanceRuntime(id, {
        status: 'error',
        lastError: errorMessage,
        lastErrorPhase: 'install',
      })
      return businessError(errorMessage, request)
    }
    let installPathStat: fs.Stats
    try {
      installPathStat = fs.statSync(installPath)
    }
    catch {
      const errorMessage = `安装路径不存在或不可访问: ${installPath}`
      await updateGameInstanceRuntime(id, {
        status: 'error',
        lastError: errorMessage,
        lastErrorPhase: 'install',
      })
      return businessError(errorMessage, request)
    }
    if (!installPathStat.isDirectory()) {
      const errorMessage = `安装路径不是目录: ${installPath}`
      await updateGameInstanceRuntime(id, {
        status: 'error',
        lastError: errorMessage,
        lastErrorPhase: 'install',
      })
      return businessError(errorMessage, request)
    }
    const steamcmdImageReady = await isSteamcmdImagePresent()
    const installReadiness = current.gameCode.trim() === DST_APP_ID
      ? diagnoseDstInstallReadiness(installPath)
      : {
        ready: false,
        code: 'missing_game_files' as const,
        message: '当前仅支持饥荒（343050）实例启动',
      }
    if (!installReadiness.ready) {
      const errorMessage = buildDstStartBlockedMessage(installReadiness, steamcmdImageReady, {
        installLogStatus: current.installLogStatus,
        instanceStatus: current.status,
        lastError: current.lastError,
        lastErrorPhase: current.lastErrorPhase,
      })
      await updateGameInstanceRuntime(id, {
        status: 'error',
        lastError: errorMessage,
        lastErrorPhase: 'install',
      })
      return businessError(errorMessage, request)
    }
    let gamePort = current.gamePort
    if (current.gameCode.trim() === DST_APP_ID) {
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
        await updateGameInstanceRuntime(id, {
          status: 'error',
          lastError: portResult.message,
          lastErrorPhase: 'runtime',
        })
        return businessError(portResult.message, request)
      }
      gamePort = portResult.gamePort
    }
    const layoutResult = current.gameCode.trim() === DST_APP_ID
      ? await withDstPortOperation(current.nodeId, async () => ensureDstLayout(installPath, {
        instanceName: current.name,
        gamePort,
      }))
      : { ok: false, message: '当前仅支持饥荒（343050）实例启动' }
    if (!layoutResult.ok) {
      const layoutReadiness = diagnoseDstInstallReadiness(installPath)
      const errorMessage = buildDstStartBlockedMessage(
        layoutReadiness.ready ? installReadiness : layoutReadiness,
        steamcmdImageReady,
        {
          installLogStatus: current.installLogStatus,
          instanceStatus: current.status,
          lastError: current.lastError,
          lastErrorPhase: current.lastErrorPhase,
        },
      )
      await updateGameInstanceRuntime(id, {
        status: 'error',
        lastError: errorMessage,
        lastErrorPhase: 'install',
      })
      return businessError(errorMessage, request)
    }
    if (current.gameCode.trim() === DST_APP_ID) {
      try {
        await syncInstanceModFilesFromDb(id, installPath)
      }
      catch (error) {
        const message = error instanceof Error ? error.message : '同步 Mod 配置失败'
        await updateGameInstanceRuntime(id, {
          status: 'error',
          lastError: message,
          lastErrorPhase: 'runtime',
        })
        return businessError(message, request)
      }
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
      const started = await startInstanceContainer(app, {
        target: options?.target ?? 'all',
        source: options?.skipAuth || instanceStartSource.getStore() === 'automatic' ? 'automatic' : 'manual',
        instanceId: id,
        gameCode: current.gameCode,
        installPath,
        instanceName: current.name,
        gamePort,
      })
      if (!started.ok) {
        await updateGameInstanceRuntime(id, {
          status: 'error',
          lastError: started.message,
          lastErrorPhase: 'runtime',
        })
        return businessError(started.message, request)
      }
      return success({ isSuccess: true, taskId: started.taskId }, request)
    }
    finally {
      instanceStartLocks.delete(id)
    }
  }

  app.post('/app/instance/stop', async (request): Promise<ApiSuccessResponse<{ isSuccess: boolean }> | ApiErrorResponse> => {
    const body = instanceActionBodySchema.safeParse(request.body ?? {})
    if (!body.success) {
      return businessError('请求参数无效', request)
    }
    const id = body.data.id
    if (!id) {
      return businessError('实例 ID 不能为空', request)
    }
    const authorized = await authorizeInstance(request, id, 'instance:lifecycle')
    if (authorized.error) {
      return authorized.error
    }
    await cancelScheduledUpdate(id)
    const current = await getGameInstanceById(id)
    if (!current) {
      return businessError('实例不存在', request)
    }
    if (current.nodeId !== LOCAL_NODE_ID) {
      return businessError('当前仅支持本地节点执行实例命令', request)
    }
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
      app.log.error({
        instanceId: id,
        error: message,
      }, '实例停止失败')
      await updateGameInstanceRuntime(id, {
        status: 'error',
        lastError: message,
        lastErrorPhase: 'runtime',
      })
      return businessError(message, request)
    }
    return success({ isSuccess: true }, request)
  })

  app.post('/app/instance/restart', async (request): Promise<ApiSuccessResponse<{ isSuccess: boolean }> | ApiErrorResponse> => {
    const body = instanceActionBodySchema.safeParse(request.body ?? {})
    if (!body.success) {
      return businessError('请求参数无效', request)
    }
    const id = body.data.id
    const authorized = await authorizeInstance(request, id, 'instance:lifecycle')
    if (authorized.error) {
      return authorized.error
    }
    const { restartInstanceCore } = await import('./restart-instance-core.ts')
    return restartInstanceCore(app, request, id, {
      autoAllocatePorts: body.data.autoAllocatePorts === true,
    })
  })

  // 崩溃感知轮询：DB=running 但运行时无进程时标记异常退出并发布事件（单元测试环境不启动）
  startInstanceExitWatch(app)
  startMemoryProtectionWatch(app)
  app.addHook('onClose', async () => { stopMemoryProtectionWatch() })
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

  // 计划任务内部通道：schedule 模块经注册表调用重启，无需构造带用户 token 的 HTTP 请求
  async function performScheduledRestart(_app: FastifyInstance, instanceId: string): Promise<{ ok: boolean, message?: string }> {
    if (isScheduledUpdateActive(instanceId)) return { ok: false, message: '实例正在执行定时更新，无法重启' }
    const current = await getGameInstanceById(instanceId)
    if (!current) {
      return { ok: false, message: '实例不存在' }
    }
    if (current.runtimeFailureKind === 'memory_protection' || current.lastStartupReport?.caves.protectionStop) return { ok: false, message: '分片内存保护停止后禁止计划任务或插件自动重启' }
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
    const result = await handleInstanceStart(syntheticRequest, { skipAuth: true })
    if ('error' in result && result.error) {
      return { ok: false, message: result.error }
    }
    return { ok: true }
  }

  registerWorldMaintenanceStart(async (_app, instanceId) => {
    const syntheticRequest = buildInternalInstanceRequest(instanceId, 'world-maintenance')
    const result = await handleInstanceStart(syntheticRequest, { skipAuth: true })
    if ('error' in result && result.error) throw new Error(result.error)
  })

  registerInstanceScheduledOps({
    restart: performScheduledRestart,
    update: (currentApp, instanceId, progress) => runScheduledUpdate(currentApp, instanceId, async (id) => {
      const result = await handleInstanceStart(buildInternalInstanceRequest(id, 'schedule-update'), { skipAuth: true })
      if (result.error) return { ok: false, message: result.error }
      const taskId = result.data.taskId
      return typeof taskId === 'string' ? { ok: true, taskId } : { ok: false, message: '启动未返回任务 ID' }
    }, progress),
    recoverUpdate: cleanupInterruptedScheduledUpdate,
  })

  /**
   * 插件实例操作通道：能力服务经此执行 start / stop / restart。
   *
   * 三个动作都复用面板自身的内部逻辑（启动走 `handleInstanceStart`，停止走
   * `stopInstanceContainer` + 状态回写，重启复用计划任务那条已验证的路径），
   * 而不是另写一份"给插件用的"实现——两份实现迟早会在状态回写或安装互斥上出现分歧。
   * 权限由能力服务把关（清单声明 + 宿主授予 + 每次调用记审计），
   * 因此这里按内部请求处理，不需要登录令牌。
   */
  registerPluginInstanceOps({
    start: async (currentApp, instanceId) => {
      const syntheticRequest = buildInternalInstanceRequest(instanceId, 'start')
      const result = await handleInstanceStart(syntheticRequest, { skipAuth: true })
      if ('error' in result && result.error) {
        return { ok: false, message: result.error }
      }
      currentApp.log.info({ instanceId, source: 'plugin' }, '插件请求启动实例')
      return { ok: true, message: '启动命令已受理' }
    },
    stop: async (currentApp, instanceId) => {
      if (isScheduledUpdateActive(instanceId)) return { ok: false, message: '实例正在执行定时更新，请在实例页面停止以取消更新' }
      const current = await getGameInstanceById(instanceId)
      if (!current) {
        return { ok: false, message: '实例不存在' }
      }
      if (current.nodeId !== LOCAL_NODE_ID) {
        return { ok: false, message: '当前仅支持本地节点执行实例命令' }
      }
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

  app.post('/app/instance/delete', async (request): Promise<ApiSuccessResponse<{ isSuccess: boolean }> | ApiErrorResponse> => {
    const body = instanceActionBodySchema.safeParse(request.body ?? {})
    if (!body.success) {
      return businessError('请求参数无效', request)
    }
    const id = body.data.id
    if (!id) {
      return businessError('实例 ID 不能为空', request)
    }
    const authorized = await authorizeInstance(request, id, 'instance:delete')
    if (authorized.error) {
      return authorized.error
    }
    if (isScheduledUpdateActive(id)) return businessError('实例正在执行定时更新，请先停止实例以取消更新', request)
    const current = await getGameInstanceById(id)
    if (!current) {
      return businessError('实例不存在', request)
    }
    if (current.nodeId !== LOCAL_NODE_ID) {
      return businessError('当前仅支持本地节点执行实例命令', request)
    }
    if (current.status === 'pending_install' || current.status === 'installing' || isInstallJobActive(id)) {
      try { await cancelInstallJob(id) }
      catch (error) { return businessError(error instanceof Error ? error.message : '安装任务清理失败，请稍后再次停止', request) }
    }
    const runtimeError = await requireContainerRuntime(request)
    if (runtimeError) {
      return runtimeError
    }
    if (current.status === 'running' || current.containerId) {
      try {
        app.log.info({ instanceId: id }, '删除实例前自动停止运行中的容器')
        await stopInstanceContainer(id)
        await removeInstanceContainer(id)
      }
      catch (error) {
        const message = error instanceof Error ? error.message : '删除前停止实例失败'
        return businessError(message, request)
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
    if (installPathError) {
      return businessError(installPathError, request)
    }
    // 删除前自动备份存档（系统设置可关闭；失败仅告警，不阻断删除）
    const backupSettings = await getSystemBackupSettings()
    if (backupSettings.autoBackupBeforeDelete && fs.existsSync(path.join(installPath, 'klei-storage'))) {
      const backupResult = await createInstanceBackup({
        app,
        instanceId: id,
        kind: 'pre_delete',
        note: `删除实例前自动备份（${current.name}）`,
        saveBeforeArchive: false,
      })
      if (backupResult.ok) {
        app.log.info({ instanceId: id, backupId: backupResult.backup?.id }, '删除前自动备份完成')
      }
      else {
        app.log.warn({ instanceId: id, message: backupResult.message }, '删除前自动备份失败，继续执行删除')
      }
    }
    // 先删数据库记录，再删磁盘目录：目录清理失败时最多留下孤儿文件，
    // 不会出现"记录还在、游戏文件已没"的无法自洽状态。
    const deleted = await deleteGameInstanceById(id)
    if (!deleted) {
      return businessError('实例不存在', request)
    }
    if (fs.existsSync(installPath)) {
      try {
        fs.rmSync(installPath, {
          recursive: true,
          force: true,
          maxRetries: 2,
          retryDelay: 200,
        })
      }
      catch (error) {
        const message = error instanceof Error ? error.message : '删除实例目录失败'
        app.log.warn({ instanceId: id, installPath, error: message }, '实例记录已删除，但实例目录清理失败，请手动处理')
      }
    }
    instanceConsoleLogStore.removeInstance(id)
    // 玩家档案属于这个实例：实例没了就一起清掉，免得面板里留下一堆再也用不到的名字
    await removePlayerProfilesByInstance(id).catch((error) => {
      app.log.warn({ instanceId: id, error }, '清理实例玩家档案失败')
    })
    // 实例授权同理：实例没了，指向它的授权行就是孤儿。留着不会造成越权
    // （鉴权是先查实例再查授权，或反过来都查不到），但成员管理页会显示一个不存在的实例
    await deleteInstanceGrantsByInstanceId(id).catch((error) => {
      app.log.warn({ instanceId: id, error }, '清理实例授权失败')
    })
    return success({ isSuccess: true }, request)
  })

  app.addHook('onReady', async () => {
    try {
      await reconcileOrphanedSteamcmdOnPanelReady(app)
      await reconcileInstanceRuntimeState(app)
    }
    catch (error) {
      app.log.warn({ error }, '实例运行时对齐跳过（运行时不可用或连接失败）')
    }
    scheduleInstanceUpdateChecks(app)
  })
}
