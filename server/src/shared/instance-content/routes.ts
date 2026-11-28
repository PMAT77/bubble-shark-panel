import type { FastifyInstance } from 'fastify'
import { withInstanceContentActivity } from './operation'
import { businessError } from '../http/response'

/** 覆盖整段 handler 的 await 窗口，避免鉴权与写入之间被内容事务插入。 */
export function registerInstanceContentRouteGuards(app: FastifyInstance): void {
  app.addHook('onRoute', (route) => {
    // 订阅列表在鉴权后自行保护校准与补全，实例忙时仍能读取数据。
    const modList = route.url === '/app/instances/:instanceId/mods' && ['GET', 'HEAD'].includes(String(route.method))
    const modRoute = route.url.startsWith('/app/instances/:instanceId/mods') && !route.url.includes('/import') && !modList
    const otherWrite = !['GET', 'HEAD'].includes(String(route.method)) && /^\/app\/instance\/(files|cluster|shards)(\/|$)/.test(route.url)
    const lifecycleWrite = /^\/app\/instance\/(start|restart|update|allocate-ports|delete)$/.test(route.url)
    if (!modRoute && !otherWrite && !lifecycleWrite) return
    // 删除处理器先确认 SteamCMD 已停止，再清理实例内容。
    const allowInstallCleanup = route.url === '/app/instance/delete'
    const handler = route.handler
    route.handler = async function (request, reply) {
      const params = request.params as { instanceId?: string }
      const body = request.body as { instanceId?: string, id?: string } | undefined
      const query = request.query as { instanceId?: string }
      const id = params?.instanceId ?? body?.instanceId ?? body?.id ?? query?.instanceId
      if (!id) return handler.call(this, request, reply)
      try { return await withInstanceContentActivity(id, async () => handler.call(this, request, reply), { allowInstallCleanup }) }
      catch (error) { return businessError(error instanceof Error ? error.message : '实例文件操作失败', request) }
    }
  })
}
