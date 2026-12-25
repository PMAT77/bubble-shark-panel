import { ErrorCode } from '../../../../shared/constants/error-code'
import type { FastifyInstance } from 'fastify'
import type { ApiErrorResponse, ApiSuccessResponse } from '../../../../shared/contracts/api'
import { worldRegistryQuerySchema, type WorldRegistryDto } from '../../../../shared/contracts/world'
import { readInstanceWorldRegistry } from '../../infra/game-adapter/dst/world-registry'
import { resolveLocalDstInstance } from '../../shared/dst/local-dst-instance'
import { businessError, success } from '../../shared/http/response'
import { authorizeInstance } from '../system/auth'

export function registerWorldRegistryRoutes(app: FastifyInstance) {
  app.get('/app/instance/worlds', async (request): Promise<ApiSuccessResponse<WorldRegistryDto> | ApiErrorResponse> => {
    const query = worldRegistryQuerySchema.safeParse(request.query ?? {})
    if (!query.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const authorized = await authorizeInstance(request, query.data.instanceId, 'world:read')
    if (authorized.error) return authorized.error
    const resolved = await resolveLocalDstInstance(query.data.instanceId, request, { ensureClusterDirectory: false })
    if (!resolved.ok) return resolved.error
    try {
      const registry = readInstanceWorldRegistry(resolved.instance.id, resolved.instance.installPath)
      if (resolved.instance.lastStartupReport?.worlds && registry.source !== 'manifest') throw new Error('世界清单缺失，无法确认完整世界集合')
      return success(registry, request)
    }
    catch (error) { return businessError(error instanceof Error ? error.message : '读取世界清单失败', request) }
  })
}
