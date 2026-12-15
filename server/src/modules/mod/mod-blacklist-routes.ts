import type { FastifyInstance } from 'fastify'
import type { ApiErrorResponse, ApiSuccessResponse } from '../../../../shared/contracts/api'
import type {
  GlobalModBlacklistBatchResult,
  GlobalModBlacklistEntryDto,
  GlobalModBlacklistListDto,
  GlobalModBlacklistMutationResult,
} from '../../../../shared/contracts/mod'
import {
  globalModBlacklistAddSchema,
  globalModBlacklistBatchAddSchema,
  globalModBlacklistParamsSchema,
  globalModBlacklistUpdateSchema,
} from '../../../../shared/contracts/mod'
import { isWorldSeedModId } from '../../infra/game-adapter/dst/world-seed'
import { businessError, success } from '../../shared/http/response'
import { requireAnyReadPermission, resolveAuthorizedContext } from '../system/auth'
import {
  addGlobalModBlacklistEntry,
  batchAddGlobalModBlacklistEntries,
  listGlobalModBlacklistEntries,
  removeGlobalModBlacklistEntry,
  updateGlobalModBlacklistEntryReason,
} from './mod-blacklist-service'

/** 全局 Mod 黑名单管理路由 */
export function registerModBlacklistRoutes(app: FastifyInstance): void {
  app.get('/app/mod-blacklist', async (request): Promise<ApiSuccessResponse<GlobalModBlacklistListDto> | ApiErrorResponse> => {
    const authError = await requireAnyReadPermission(request, ['mod:read', 'settings:read'])
    if (authError) {
      return authError
    }
    const items = await listGlobalModBlacklistEntries()
    return success({ items }, request)
  })

  app.post('/app/mod-blacklist', async (request): Promise<ApiSuccessResponse<GlobalModBlacklistMutationResult> | ApiErrorResponse> => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'settings:write' })
    if (auth.error) {
      return auth.error
    }
    if (!auth.context) {
      return businessError('未授权操作', request)
    }
    const parsedBody = globalModBlacklistAddSchema.safeParse(request.body ?? {})
    if (!parsedBody.success) {
      return businessError(parsedBody.error.issues[0]?.message ?? '黑名单参数无效', request)
    }
    if (isWorldSeedModId(parsedBody.data.workshopId)) {
      return businessError('该创意工坊 ID 为面板保留，不能加入全局黑名单', request)
    }
    const result = await addGlobalModBlacklistEntry(parsedBody.data, auth.context.user.account)
    return success(result, request)
  })

  app.post('/app/mod-blacklist/batch', async (request): Promise<ApiSuccessResponse<GlobalModBlacklistBatchResult> | ApiErrorResponse> => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'settings:write' })
    if (auth.error) {
      return auth.error
    }
    if (!auth.context) {
      return businessError('未授权操作', request)
    }
    const parsedBody = globalModBlacklistBatchAddSchema.safeParse(request.body ?? {})
    if (!parsedBody.success) {
      return businessError(parsedBody.error.issues[0]?.message ?? '批量黑名单参数无效', request)
    }
    if (parsedBody.data.entries.some(item => isWorldSeedModId(item.workshopId))) {
      return businessError('包含面板保留创意工坊 ID，不能加入全局黑名单', request)
    }
    const result = await batchAddGlobalModBlacklistEntries(parsedBody.data, auth.context.user.account)
    return success(result, request)
  })

  app.put('/app/mod-blacklist/:workshopId', async (request): Promise<ApiSuccessResponse<GlobalModBlacklistEntryDto> | ApiErrorResponse> => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'settings:write' })
    if (auth.error) {
      return auth.error
    }
    if (!auth.context) {
      return businessError('未授权操作', request)
    }
    const parsedParams = globalModBlacklistParamsSchema.safeParse(request.params)
    if (!parsedParams.success) {
      return businessError(parsedParams.error.issues[0]?.message ?? '工坊 ID 无效', request)
    }
    const parsedBody = globalModBlacklistUpdateSchema.safeParse(request.body ?? {})
    if (!parsedBody.success) {
      return businessError(parsedBody.error.issues[0]?.message ?? '请求参数无效', request)
    }
    const updated = await updateGlobalModBlacklistEntryReason(parsedParams.data.workshopId, parsedBody.data)
    if (!updated) {
      return businessError('该 Mod 不在全局黑名单中', request)
    }
    return success(updated, request)
  })

  app.delete('/app/mod-blacklist/:workshopId', async (request): Promise<ApiSuccessResponse<{ workshopId: string, deleted: boolean }> | ApiErrorResponse> => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'settings:write' })
    if (auth.error) {
      return auth.error
    }
    if (!auth.context) {
      return businessError('未授权操作', request)
    }
    const parsedParams = globalModBlacklistParamsSchema.safeParse(request.params)
    if (!parsedParams.success) {
      return businessError(parsedParams.error.issues[0]?.message ?? '工坊 ID 无效', request)
    }
    const deleted = await removeGlobalModBlacklistEntry(parsedParams.data.workshopId)
    if (!deleted) {
      return businessError('该 Mod 不在全局黑名单中', request)
    }
    return success({
      workshopId: parsedParams.data.workshopId,
      deleted: true,
    }, request)
  })
}
