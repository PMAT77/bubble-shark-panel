import type { FastifyReply, FastifyRequest } from 'fastify'
import type { ApiErrorResponse } from '../../../../shared/contracts/api'
import type { ErrorCodeValue } from '../../../../shared/constants/error-code'
import { ErrorCode } from '../../../../shared/constants/error-code'

/** `/api/v1/*` 标准化响应信封（真实 HTTP 状态码 + 统一 ok/code/data/error/requestId 结构） */
export interface V1ApiResponse<T> {
  ok: boolean
  code: ErrorCodeValue
  data: T | null
  error: string | null
  requestId?: string
  details?: Record<string, unknown>
}

/** 将既有鉴权错误映射为准确的 HTTP 状态码：未认证=401，无权限/游客写拒/改密拦截=403 */
export function httpStatusForAuthError(error: ApiErrorResponse): 401 | 403 {
  if (error.status === 0 || error.code === ErrorCode.UNAUTHORIZED || error.code === ErrorCode.TOKEN_INVALID || error.code === ErrorCode.TOKEN_REVOKED) {
    return 401
  }
  return 403
}

/** `/api/v1/*` 成功响应 */
export function v1Ok<T>(
  reply: FastifyReply,
  data: T,
  request?: FastifyRequest,
  statusCode = 200,
): FastifyReply {
  const body: V1ApiResponse<T> = {
    ok: true,
    code: ErrorCode.OK,
    data,
    error: null,
    ...(request?.id ? { requestId: request.id } : {}),
  }
  return reply.status(statusCode).send(body)
}

/** `/api/v1/*` 失败响应 */
export function v1Fail(
  reply: FastifyReply,
  message: string,
  code: ErrorCodeValue,
  request?: FastifyRequest,
  statusCode = 400,
  details?: Record<string, unknown>,
): FastifyReply {
  const body: V1ApiResponse<null> = {
    ok: false,
    code,
    data: null,
    error: message,
    ...(request?.id ? { requestId: request.id } : {}),
    ...(details ? { details } : {}),
  }
  return reply.status(statusCode).send(body)
}

/** 将既有 RBAC `ApiErrorResponse` 转换为 `/api/v1/*` 标准响应 */
export function v1FromAuthError(
  reply: FastifyReply,
  authError: ApiErrorResponse,
  request?: FastifyRequest,
): FastifyReply {
  const statusCode = httpStatusForAuthError(authError)
  return v1Fail(
    reply,
    authError.error || (statusCode === 401 ? '登录状态失效，请重新登录' : '当前账号无权限执行该操作'),
    authError.code,
    request,
    statusCode,
    Object.keys(authError.data).length > 0 ? authError.data : undefined,
  )
}
