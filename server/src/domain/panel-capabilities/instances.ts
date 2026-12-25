import type { FastifyInstance } from 'fastify'
import { getGameInstanceById, listGameInstances } from '../../shared/db/index'
import { resolvePluginInstanceOps } from '../../modules/instance/instance-plugin-ops'

export interface InstanceSummaryItem {
  id: string
  name: string
  gameCode: string
  status: string
  gamePort: number | null
  queryPort: number | null
  runtimeFailureKind?: string | null
}

/** 查询全部实例摘要（MCP / 插件共用，无 HTTP 耦合） */
export async function listInstancesSummary(): Promise<InstanceSummaryItem[]> {
  const instances = await listGameInstances()
  return instances.map(instance => ({
    id: instance.id,
    name: instance.name,
    gameCode: instance.gameCode,
    status: instance.status,
    gamePort: instance.gamePort ?? null,
    queryPort: instance.queryPort ?? null,
    runtimeFailureKind: instance.runtimeFailureKind ?? null,
  }))
}

/** 查询单个实例摘要 */
export async function getInstanceOverview(instanceId: string): Promise<InstanceSummaryItem | null> {
  const instance = await getGameInstanceById(instanceId)
  if (!instance) {
    return null
  }
  return {
    id: instance.id,
    name: instance.name,
    gameCode: instance.gameCode,
    status: instance.status,
    gamePort: instance.gamePort ?? null,
    queryPort: instance.queryPort ?? null,
    runtimeFailureKind: instance.runtimeFailureKind ?? null,
  }
}

/** 执行实例生命周期动作：严守 memory_protection 防护锁，绝不自动/由插件强启被保护停止的实例 */
export async function executeInstanceLifecycle(
  app: FastifyInstance,
  instanceId: string,
  operation: 'start' | 'stop' | 'restart',
): Promise<{ ok: boolean, message: string }> {
  const instance = await getGameInstanceById(instanceId)
  if (!instance) {
    return { ok: false, message: '实例不存在' }
  }
  if ((operation === 'start' || operation === 'restart') && instance.runtimeFailureKind === 'memory_protection') {
    return {
      ok: false,
      message: '该实例因内存保护停止，禁止自动或外部通道强启；请排查内存余量后在面板手动启动',
    }
  }
  const ops = resolvePluginInstanceOps()
  if (!ops) {
    return { ok: false, message: '实例模块尚未就绪，无法执行实例操作' }
  }
  const result = await ops[operation](app, instanceId)
  return result.ok
    ? { ok: true, message: result.message ?? '操作已受理' }
    : { ok: false, message: result.message ?? '实例操作失败' }
}
