import type { FastifyInstance } from 'fastify'
import { ErrorCode } from '../../../../shared/constants/error-code'
import { lobbyTokenSavePayloadSchema } from '../../../../shared/contracts/lobby'
import { normalizeClusterToken, validateClusterToken } from '../../infra/game-adapter/dst/cluster-token'
import { getLobbyTokenStatus } from '../../infra/game-adapter/dst/klei-lobby'
import { saveSystemLobbyToken } from '../../shared/db'
import { businessError, success } from '../../shared/http/response'
import { requireAnyReadPermission, requirePermission } from './auth'

export function registerLobbyTokenRoutes(app: FastifyInstance) {
  app.get('/app/system/lobby-token', async (request) => {
    const denied = await requireAnyReadPermission(request, ['settings:read', 'lobby:read'])
    if (denied) {
      return denied
    }
    try {
      return success(await getLobbyTokenStatus(), request)
    }
    catch (error) {
      return businessError(error instanceof Error ? error.message : '读取大厅查询令牌状态失败', request)
    }
  })

  app.put('/app/system/lobby-token', async (request) => {
    const denied = await requirePermission(request, 'settings:write')
    if (denied) {
      return denied
    }
    const parsed = lobbyTokenSavePayloadSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return businessError('Klei 令牌参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const raw = parsed.data.lobbyToken
    if (raw === null || raw.trim() === '') {
      await saveSystemLobbyToken(null)
      return success(await getLobbyTokenStatus(), request)
    }
    const normalized = normalizeClusterToken(raw)
    const tokenError = validateClusterToken(normalized)
    if (tokenError) {
      return businessError(tokenError, request, ErrorCode.INVALID_PARAMS)
    }
    try {
      await saveSystemLobbyToken(normalized)
      return success(await getLobbyTokenStatus(), request)
    }
    catch (error) {
      return businessError(error instanceof Error ? error.message : '保存大厅查询令牌失败', request)
    }
  })
}
