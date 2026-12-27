import type { FastifyInstance } from 'fastify'
import { ErrorCode } from '../../../../shared/constants/error-code'
import {
  worldTemplateCreatePayloadSchema,
  worldTemplateIdSchema,
  worldTemplateImportPayloadSchema,
  worldTemplateListQuerySchema,
  worldTemplateParseLuaPayloadSchema,
  worldTemplateUpdatePayloadSchema,
} from '../../../../shared/contracts/world-template'
import {
  createWorldTemplate,
  deleteWorldTemplate,
  importWorldTemplates,
  listWorldTemplates,
  parseWorldTemplateLua,
  updateWorldTemplate,
} from '../../infra/game-adapter/dst/world-template-service'
import { businessError, success } from '../../shared/http/response'
import { requirePermission, resolveAuthorizedContext } from '../system/auth'

export function registerWorldTemplateRoutes(app: FastifyInstance) {
  app.get('/app/world-templates', async (request) => {
    const denied = await requirePermission(request, 'world:read')
    if (denied) {
      return denied
    }
    const parsed = worldTemplateListQuerySchema.safeParse(request.query ?? {})
    if (!parsed.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    try {
      return success(await listWorldTemplates(parsed.data.worldKind), request)
    }
    catch (error) {
      return businessError(error instanceof Error ? error.message : '读取世界预设模板失败', request)
    }
  })

  app.post('/app/world-templates', async (request) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'world:write' })
    if (auth.error) {
      return auth.error
    }
    const parsed = worldTemplateCreatePayloadSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      const issue = parsed.error.issues[0]?.message || '模板参数无效'
      return businessError(issue, request, ErrorCode.INVALID_PARAMS)
    }
    try {
      const created = await createWorldTemplate(parsed.data, auth.context!.user.account)
      return success(created, request)
    }
    catch (error) {
      return businessError(error instanceof Error ? error.message : '保存世界预设模板失败', request)
    }
  })

  app.put('/app/world-templates/:templateId', async (request) => {
    const denied = await requirePermission(request, 'world:write')
    if (denied) {
      return denied
    }
    const paramParsed = worldTemplateIdSchema.safeParse((request.params as { templateId?: unknown })?.templateId)
    if (!paramParsed.success) {
      return businessError('模板 ID 无效', request, ErrorCode.INVALID_PARAMS)
    }
    const parsed = worldTemplateUpdatePayloadSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      const issue = parsed.error.issues[0]?.message || '模板参数无效'
      return businessError(issue, request, ErrorCode.INVALID_PARAMS)
    }
    try {
      const updated = await updateWorldTemplate(paramParsed.data, parsed.data)
      return success(updated, request)
    }
    catch (error) {
      return businessError(error instanceof Error ? error.message : '更新世界预设模板失败', request)
    }
  })

  app.delete('/app/world-templates/:templateId', async (request) => {
    const denied = await requirePermission(request, 'world:write')
    if (denied) {
      return denied
    }
    const paramParsed = worldTemplateIdSchema.safeParse((request.params as { templateId?: unknown })?.templateId)
    if (!paramParsed.success) {
      return businessError('模板 ID 无效', request, ErrorCode.INVALID_PARAMS)
    }
    try {
      await deleteWorldTemplate(paramParsed.data)
      return success({ deleted: true as const }, request)
    }
    catch (error) {
      return businessError(error instanceof Error ? error.message : '删除世界预设模板失败', request)
    }
  })

  app.post('/app/world-templates/parse-lua', async (request) => {
    const denied = await requirePermission(request, 'world:write')
    if (denied) {
      return denied
    }
    const parsed = worldTemplateParseLuaPayloadSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      const issue = parsed.error.issues[0]?.message || 'Lua 解析参数无效'
      return businessError(issue, request, ErrorCode.INVALID_PARAMS)
    }
    try {
      return success(parseWorldTemplateLua(parsed.data), request)
    }
    catch (error) {
      return businessError(error instanceof Error ? error.message : '解析 Lua 模板失败', request)
    }
  })

  app.post('/app/world-templates/import', async (request) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'world:write' })
    if (auth.error) {
      return auth.error
    }
    const parsed = worldTemplateImportPayloadSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      const issue = parsed.error.issues[0]?.message || '导入模板参数无效'
      return businessError(issue, request, ErrorCode.INVALID_PARAMS)
    }
    try {
      const result = await importWorldTemplates(parsed.data, auth.context!.user.account)
      return success(result, request)
    }
    catch (error) {
      return businessError(error instanceof Error ? error.message : '导入世界预设模板失败', request)
    }
  })
}
