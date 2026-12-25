import type { FastifyInstance, FastifyReply } from 'fastify'
import { ErrorCode } from '../../../../shared/constants/error-code'
import { appendOperationAudit } from '../../shared/audit/operation-audit'
import { loadServerConfig } from '../../shared/config'
import { isApiTokenRaw } from '../../shared/db/index'
import { extractBearerToken } from '../../shared/http/token'
import { resolveAuthorizedContext } from '../system/auth'
import {
  MCP_PROTOCOL_VERSION,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  invokeMcpTool,
  listVisibleMcpTools,
} from './tools'

interface JsonRpcRequest {
  jsonrpc?: unknown
  id?: string | number | null
  method?: unknown
  params?: Record<string, unknown>
}

function sendJsonRpcResult(reply: FastifyReply, id: string | number | null, result: unknown) {
  return reply.status(200).header('Content-Type', 'application/json; charset=utf-8').send({
    jsonrpc: '2.0',
    id,
    result,
  })
}

function sendJsonRpcError(
  reply: FastifyReply,
  httpStatus: number,
  id: string | number | null,
  code: number,
  message: string,
) {
  return reply.status(httpStatus).header('Content-Type', 'application/json; charset=utf-8').send({
    jsonrpc: '2.0',
    id,
    error: { code, message },
  })
}

/**
 * 面板内置 MCP Server（无状态 Streamable HTTP / JSON-RPC 2.0）。
 * 严格要求 `Authorization: Bearer bsp_pat_...`；不引入外部 MCP SDK 依赖。
 */
export function registerMcpProtocolRoutes(app: FastifyInstance): void {
  app.post('/mcp', async (request, reply) => {
    const body = (request.body ?? {}) as JsonRpcRequest
    const rpcId = typeof body.id === 'string' || typeof body.id === 'number' || body.id === null
      ? body.id
      : null

    const bearer = extractBearerToken(request.headers.authorization)
    if (!bearer || !isApiTokenRaw(bearer)) {
      reply.header('WWW-Authenticate', 'Bearer realm="BubbleSharkPanel MCP"')
      return sendJsonRpcError(reply, 401, rpcId, -32001, '请使用 Authorization: Bearer bsp_pat_... 提供有效的个人访问令牌')
    }

    const auth = await resolveAuthorizedContext(request)
    if (auth.error || !auth.context || auth.context.authMethod !== 'pat' || !auth.context.pat) {
      const status = auth.error?.code === ErrorCode.FORBIDDEN || auth.error?.code === ErrorCode.FORCE_PASSWORD_CHANGE
        ? 403
        : 401
      if (status === 401) {
        reply.header('WWW-Authenticate', 'Bearer realm="BubbleSharkPanel MCP"')
      }
      return sendJsonRpcError(reply, status, rpcId, status === 401 ? -32001 : -32003, auth.error?.error || '令牌无效或无权访问')
    }

    if (body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return sendJsonRpcError(reply, 400, rpcId, -32600, '无效的 JSON-RPC 2.0 请求')
    }

    const method = body.method
    const params = body.params && typeof body.params === 'object' ? body.params : {}

    if (method === 'notifications/initialized' || (method.startsWith('notifications/') && body.id === undefined)) {
      return reply.status(202).send()
    }

    if (method === 'initialize') {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
      const negotiated = MCP_SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : MCP_PROTOCOL_VERSION
      return sendJsonRpcResult(reply, rpcId, {
        protocolVersion: negotiated,
        capabilities: {
          tools: {
            listChanged: false,
          },
        },
        serverInfo: {
          name: 'bubblesharkpanel-mcp',
          version: loadServerConfig().releaseVersion || '1.4.2',
        },
      })
    }

    if (method === 'ping') {
      return sendJsonRpcResult(reply, rpcId, {})
    }

    if (method === 'tools/list') {
      return sendJsonRpcResult(reply, rpcId, {
        tools: listVisibleMcpTools(auth.context),
      })
    }

    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name.trim() : ''
      if (!toolName) {
        return sendJsonRpcError(reply, 400, rpcId, -32602, '缺少 tools/call 参数 name')
      }
      const toolArgs = params.arguments
      const startedAt = Date.now()
      const outcome = await invokeMcpTool({
        app,
        auth: auth.context,
        name: toolName,
        args: toolArgs,
      })

      if (outcome.isWrite || outcome.denied) {
        appendOperationAudit({
          account: `${auth.context.user.account} [PAT:${auth.context.pat.name}]`,
          userId: auth.context.user.id,
          method: 'POST',
          path: `/mcp/tools/${toolName}`,
          body: toolArgs,
          statusCode: outcome.ok ? 200 : (outcome.denied ? 403 : 400),
          envelope: outcome.ok
            ? undefined
            : {
                code: outcome.denied ? ErrorCode.MCP_TOOL_FORBIDDEN : ErrorCode.BUSINESS_RULE_VIOLATION,
                error: outcome.text,
              },
          durationMs: Date.now() - startedAt,
          requestId: String(request.id),
        })
      }

      return sendJsonRpcResult(reply, rpcId, {
        isError: !outcome.ok,
        content: [{ type: 'text', text: outcome.text }],
      })
    }

    return sendJsonRpcError(reply, 404, rpcId, -32601, `不支持的 MCP 方法：${method}`)
  })

  // 无状态 Streamable HTTP 服务不维持独立 SSE 推流或会话删除，显式返回 405 Method Not Allowed
  app.route({
    method: ['GET', 'DELETE'],
    url: '/mcp',
    handler: async (_request, reply) => {
      return reply
        .status(405)
        .header('Allow', 'POST')
        .send({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000, message: '当前无状态 MCP 端点仅支持 POST 请求' },
        })
    },
  })
}
