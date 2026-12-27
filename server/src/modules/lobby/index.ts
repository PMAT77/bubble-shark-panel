import type { FastifyInstance } from 'fastify'
import { ErrorCode } from '../../../../shared/constants/error-code'
import {
  lobbyRoomDetailQuerySchema,
  lobbySearchQuerySchema,
} from '../../../../shared/contracts/lobby'
import {
  fetchLobbyRegions,
  fetchLobbyRoomDetail,
  searchLobbyRooms,
} from '../../infra/game-adapter/dst/klei-lobby'
import { listGameInstances } from '../../shared/db'
import { businessError, success } from '../../shared/http/response'
import { requirePermission, resolveAuthorizedContext, resolveVisibleInstanceIds } from '../system/auth'

/**
 * lobby 模块：Klei 官方联机大厅房间检索、本面板公开服高亮核验与单房详情。
 */
export function registerLobbyModule(app: FastifyInstance) {
  app.get('/app/dst/lobby/regions', async (request) => {
    const denied = await requirePermission(request, 'lobby:read')
    if (denied) {
      return denied
    }
    try {
      return success(await fetchLobbyRegions(), request)
    }
    catch (error) {
      return businessError(error instanceof Error ? error.message : '获取 Klei 大厅大区列表失败', request)
    }
  })

  app.get('/app/dst/lobby/rooms', async (request) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'lobby:read' })
    if (auth.error || !auth.context) {
      return auth.error
    }
    const parsed = lobbySearchQuerySchema.safeParse(request.query ?? {})
    if (!parsed.success) {
      return businessError('检索参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    try {
      const visibleIds = new Set(await resolveVisibleInstanceIds(request, auth.context.user.id))
      const allInstances = await listGameInstances()
      const visibleInstances = allInstances.filter(item => visibleIds.has(item.id))
      return success(await searchLobbyRooms(parsed.data, visibleInstances), request)
    }
    catch (error) {
      return businessError(error instanceof Error ? error.message : '检索 Klei 联机大厅失败', request)
    }
  })

  app.get('/app/dst/lobby/detail', async (request) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'lobby:read' })
    if (auth.error || !auth.context) {
      return auth.error
    }
    const parsed = lobbyRoomDetailQuerySchema.safeParse(request.query ?? {})
    if (!parsed.success) {
      return businessError('房间详情请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    try {
      const visibleIds = new Set(await resolveVisibleInstanceIds(request, auth.context.user.id))
      const allInstances = await listGameInstances()
      const visibleInstances = allInstances.filter(item => visibleIds.has(item.id))
      return success(await fetchLobbyRoomDetail(parsed.data, visibleInstances), request)
    }
    catch (error) {
      return businessError(error instanceof Error ? error.message : '获取大厅房间详情失败', request)
    }
  })
}
