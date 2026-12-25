import { ErrorCode } from '../../../../shared/constants/error-code'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { PermissionKey } from '../../../../shared/constants/permissions'
import type { ApiErrorResponse, ApiSuccessResponse } from '../../../../shared/contracts/api'
import type {
  PlayerSummariesDto,
  RoomSummariesDto,
  WorldSummariesDto,
} from '../../../../shared/contracts/dst-summary'
import type {
  InstallableGameItem,
  InstanceListQuery,
  InstanceStatusCounts,
  InstanceSummaryItem,
} from '../../../../shared/contracts/instance'
import {
  instanceListQuerySchema,
  instanceStatusCountsQuerySchema,
} from '../../../../shared/contracts/instance'
import { instanceResourcesQuerySchema } from '../../../../shared/contracts/instance-resources'
import { getGameInstanceById, listGameInstances } from '../../shared/db/index'
import { businessError, success } from '../../shared/http/response'
import {
  authorizeInstance,
  requirePermission,
  resolveAnyReadPermission,
  resolveInstanceScope,
  resolveVisibleInstanceIds,
} from '../system/auth'
import { ensureContainerRuntimeReady, recoverInstanceStartup, resolveDefaultInstanceInstallPath } from './container-lifecycle'
import { getPlayerSummaries, getRoomSummaries, getWorldSummaries, toInstanceSummaryItem } from './dst-summary'
import { projectInstanceInstallTask } from './install-service'
import { reconcileInstanceRuntimeState } from './runtime-reconciliation'
import { getStartupSnapshot } from './startup-state'

export const LOCAL_NODE_ID = 'local-node'

export const INSTALLABLE_GAMES: InstallableGameItem[] = [
  {
    appId: '343050',
    name: '饥荒联机（Dedicated Server）',
    steamcmdLoginMode: 'anonymous',
  },
]

export function normalizePort(value: number | undefined): number | null {
  if (typeof value === 'undefined') {
    return null
  }
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    return null
  }
  return value
}

export function normalizeInstallPath(value: string | undefined): string {
  return value?.trim() ?? ''
}

export function resolveInstallableGameByAppId(value: string | undefined): InstallableGameItem | undefined {
  const appId = value?.trim() ?? ''
  return INSTALLABLE_GAMES.find(game => game.appId === appId)
}

export async function getDefaultSteamInstallPath(_gameCode: string, instanceId: string): Promise<string> {
  return resolveDefaultInstanceInstallPath(instanceId)
}

export async function checkContainerInstallReady(): Promise<{ ok: boolean, message?: string }> {
  return ensureContainerRuntimeReady()
}

export async function requireContainerRuntime(request: FastifyRequest): Promise<ApiErrorResponse | undefined> {
  const runtimeReady = await checkContainerInstallReady()
  if (!runtimeReady.ok) {
    return businessError(runtimeReady.message ?? '游戏运行时未就绪', request)
  }
}

async function verifyAuthorized(
  request: FastifyRequest,
  permission: PermissionKey = 'instance:read',
): Promise<ApiErrorResponse | undefined> {
  return requirePermission(request, permission)
}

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
    ...projectInstanceInstallTask(instance),
    startup: getStartupSnapshot(instance.id, instance.lastStartupReport),
  })), request)
}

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

/** 实例列表、状态统计、模块投影摘要、可安装游戏与启动进度查询路由 */
export function registerInstanceQueryRoutes(app: FastifyInstance) {
  app.get('/app/instance/startup', async (request) => {
    const parsed = instanceResourcesQuerySchema.safeParse(request.query)
    if (!parsed.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const auth = await authorizeInstance(request, parsed.data.id, 'instance:read')
    if (auth.error) return auth.error
    const instance = await getGameInstanceById(parsed.data.id)
    if (!instance) return businessError('实例不存在', request, ErrorCode.NOT_FOUND)
    await recoverInstanceStartup(app, instance)
    return success(getStartupSnapshot(instance.id, instance.lastStartupReport), request)
  })

  app.post('/app/instance/list', async (request) => {
    const body = instanceListQuerySchema.safeParse(request.body ?? {})
    if (!body.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    return handleListInstances(app, request, body.data)
  })

  app.post('/app/instance/status-counts', async (request): Promise<ApiSuccessResponse<InstanceStatusCounts> | ApiErrorResponse> => {
    const body = instanceStatusCountsQuerySchema.safeParse(request.body ?? {})
    if (!body.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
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
    const visible = new Set(scope.instanceIds)
    return success(countInstanceStatus(instances.filter(item => visible.has(item.id))), request)
  })

  app.post('/app/instance/room-summaries', async (request): Promise<ApiSuccessResponse<RoomSummariesDto> | ApiErrorResponse> => {
    const body = instanceListQuerySchema.safeParse(request.body ?? {})
    if (!body.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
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
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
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
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const resolved = await resolveVisibleInstances(app, request, 'player:read', body.data)
    if (resolved.error || !resolved.instances) {
      return resolved.error ?? businessError('无法确定可见实例范围', request)
    }
    return success(await getPlayerSummaries(resolved.instances), request)
  })

  app.post('/app/instance/options', async (request): Promise<ApiSuccessResponse<InstanceSummaryItem[]> | ApiErrorResponse> => {
    const body = instanceListQuerySchema.safeParse(request.body ?? {})
    if (!body.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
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
}
