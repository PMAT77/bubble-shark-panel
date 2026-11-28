import { getContainerRuntime } from './index'
import { buildMasterContainerName, buildCavesContainerName, buildShardContainerName, shardNameCandidates } from './naming'
import { getGameInstanceById } from '../../shared/db'
import { readInstanceWorldRegistry } from '../game-adapter/dst/world-registry'
import { resolveInstanceInstallPath } from '../game-adapter/dst/cluster-service'

/** DB 停止状态之外，再确认运行时没有仍在运行的分片。 */
export async function assertInstanceRuntimeStopped(instanceId: string, additionalWorldIds: string[] = []): Promise<void> {
  const runtime = getContainerRuntime()
  const instance = await getGameInstanceById(instanceId)
  if (instance && (!['stopped', 'error'].includes(instance.status) || ['queued', 'running'].includes(instance.lastStartupReport?.status ?? ''))) throw new Error('请先停止实例并完成启动任务清理')
  const names = new Set([buildMasterContainerName(instanceId), buildCavesContainerName(instanceId)])
  for (const id of additionalWorldIds) names.add(buildShardContainerName(instanceId, id))
  if (instance) for (const world of readInstanceWorldRegistry(instanceId, resolveInstanceInstallPath(instance)).worlds) names.add(buildShardContainerName(instanceId, world.id))
  for (const id of Object.keys(instance?.lastStartupReport?.worlds ?? {})) names.add(buildShardContainerName(instanceId, id))
  for (const name of [...names].flatMap(shardNameCandidates)) {
    const ref = await runtime.findByName(name)
    if (ref) {
      const state = await runtime.inspect(ref)
      if (state.running || state.restarting || state.probeFailed) throw new Error('实例世界仍在运行或状态未知，请先停止全部世界')
    }
  }
}
