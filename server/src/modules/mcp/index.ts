import type { FastifyInstance } from 'fastify'
import { registerMcpProtocolRoutes } from './protocol'
import { registerApiTokenRoutes } from './token-routes'

/** MCP 与个人访问令牌（PAT）模块入口 */
export function registerMcpModule(app: FastifyInstance): void {
  registerApiTokenRoutes(app)
  registerMcpProtocolRoutes(app)
}
