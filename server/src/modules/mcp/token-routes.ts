import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ErrorCode } from '../../../../shared/constants/error-code'
import {
  MCP_READONLY_SCOPES,
  MCP_SAFE_OPS_SCOPES,
  createApiTokenRequestSchema,
} from '../../../../shared/contracts/api-token'
import {
  createApiTokenRecord,
  findPermissionsByUserId,
  listApiTokensByUser,
  listGrantedInstanceIds,
  revokeApiToken,
} from '../../shared/db/index'
import { v1FromAuthError, v1Fail, v1Ok } from '../../shared/http/v1-response'
import { resolveAuthorizedContext } from '../system/auth'
import { MCP_FORBIDDEN_ACTIONS, MCP_PROTOCOL_VERSION, listMcpToolsMeta } from './tools'

const tokenParamsSchema = z.object({
  tokenId: z.string().trim().min(1).max(64),
})

/** 个人访问令牌（PAT）与 MCP 连接说明路由（禁止使用 PAT 本身管理令牌） */
export function registerApiTokenRoutes(app: FastifyInstance): void {
  app.get('/api/v1/mcp/info', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'settings:read', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const meta = listMcpToolsMeta()
    return v1Ok(reply, {
      endpointPath: '/mcp',
      protocolVersion: MCP_PROTOCOL_VERSION,
      readonlyTools: meta.readonlyTools,
      safeOpsTools: meta.safeOpsTools,
      forbiddenActions: MCP_FORBIDDEN_ACTIONS,
    }, request)
  })

  app.get('/api/v1/tokens', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'settings:read', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const tokens = await listApiTokensByUser(auth.context.user.id)
    return v1Ok(reply, { tokens }, request)
  })

  app.post('/api/v1/tokens', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'settings:write', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsed = createApiTokenRequestSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return v1Fail(
        reply,
        parsed.error.issues[0]?.message || '请求参数无效',
        ErrorCode.INVALID_PARAMS,
        request,
        400,
      )
    }

    const grantedIds = await listGrantedInstanceIds(auth.context.user.id)
    const grantedSet = new Set(grantedIds)
    const instanceIds = parsed.data.instanceScope === 'selected'
      ? [...new Set(parsed.data.instanceIds)]
      : []

    if (parsed.data.instanceScope === 'selected') {
      if (instanceIds.length === 0) {
        return v1Fail(reply, '请选择至少一个允许访问的实例', ErrorCode.INVALID_PARAMS, request, 400)
      }
      if (instanceIds.some(id => !grantedSet.has(id))) {
        return v1Fail(reply, '包含无权访问的实例 ID', ErrorCode.FORBIDDEN, request, 403)
      }
    }

    const userPermSet = new Set(await findPermissionsByUserId(auth.context.user.id))
    const targetScopes = parsed.data.mcpProfile === 'safe-ops'
      ? MCP_SAFE_OPS_SCOPES
      : MCP_READONLY_SCOPES
    // 令牌作用域只取「目标档位 ∩ 创建者当前权限」，防止提权
    const effectiveScopes = targetScopes.filter(scope => userPermSet.has(scope))

    const { record, rawToken } = await createApiTokenRecord({
      userId: auth.context.user.id,
      name: parsed.data.name,
      mcpProfile: parsed.data.mcpProfile,
      scopes: effectiveScopes,
      instanceScope: parsed.data.instanceScope,
      instanceIds,
      expiresInDays: parsed.data.expiresInDays ?? null,
    })

    return v1Ok(reply, { token: record, rawToken }, request, 201)
  })

  app.delete('/api/v1/tokens/:tokenId', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'settings:write', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsedParams = tokenParamsSchema.safeParse(request.params ?? {})
    if (!parsedParams.success) {
      return v1Fail(reply, '令牌 ID 无效', ErrorCode.INVALID_PARAMS, request, 400)
    }
    const revoked = await revokeApiToken(parsedParams.data.tokenId, auth.context.user.id)
    if (!revoked) {
      return v1Fail(reply, '令牌不存在', ErrorCode.NOT_FOUND, request, 404)
    }
    return v1Ok(reply, { revoked: true, tokenId: parsedParams.data.tokenId }, request)
  })
}
