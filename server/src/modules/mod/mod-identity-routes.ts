import { ErrorCode } from '../../../../shared/constants/error-code'
import type { FastifyInstance } from 'fastify'
import type { ApiErrorResponse, ApiSuccessResponse } from '../../../../shared/contracts/api'
import type { ModIdentityResolveResult } from '../../../../shared/contracts/mod'
import {
  modIdentityResolvePayloadSchema,
  modInstanceParamsSchema,
} from '../../../../shared/contracts/mod'
import { resolveLocalDstInstance } from '../../shared/dst/local-dst-instance'
import { businessError, success } from '../../shared/http/response'
import { resolveInstanceModIdentity } from './mod-identity-service'
import { authorizeModInstance, MOD_INSTANCE_MESSAGES } from './mod-view-helpers'

/**
 * 订阅后按创意工坊元数据补齐名称/封面。
 *
 * 独立于「检查更新」：不写版本字段、不受 6 小时节流影响，失败也不影响订阅与下载。
 */
export function registerModIdentityRoutes(app: FastifyInstance) {
  app.post('/app/instances/:instanceId/mods/resolve-identity', async (request): Promise<ApiSuccessResponse<ModIdentityResolveResult> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:install')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modInstanceParamsSchema.safeParse(request.params)
    const parsedBody = modIdentityResolvePayloadSchema.safeParse(request.body ?? {})
    if (!parsedParams.success || !parsedBody.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = parsedParams.data.instanceId
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) {
      return resolved.error
    }
    const result = await resolveInstanceModIdentity({
      instanceId,
      workshopIds: parsedBody.data.workshopIds,
    })
    if (!result.upstreamOk && result.message) {
      request.log.warn({ instanceId, message: result.message }, '订阅后补齐 Mod 元数据失败，保留占位信息')
    }
    return success(result, request)
  })
}
