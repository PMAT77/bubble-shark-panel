import type { WorldRegistryDto, WorldRuntimeView } from '../../../../shared/contracts/world'
import type { DbGameInstance } from '../db'
import { getContainerRuntime } from '../../infra/container'
import { buildShardContainerName } from '../../infra/container/naming'
import { readInstanceWorldRegistry } from '../../infra/game-adapter/dst/world-registry'

/** 控制台、玩家与人数摘要共用清单和探测语义；不创建目录或推测额外世界。 */
export async function queryInstanceWorldRuntime(
  instance: Pick<DbGameInstance, 'id' | 'installPath'> & Partial<Pick<DbGameInstance, 'lastStartupReport'>>,
  registry?: WorldRegistryDto,
): Promise<WorldRuntimeView[]> {
  if (!instance.installPath) return []
  const view = registry ?? readInstanceWorldRegistry(instance.id, instance.installPath)
  if (instance.lastStartupReport?.worlds && view.source !== 'manifest') throw new Error('世界清单缺失，无法确认完整世界集合')
  const runtime = getContainerRuntime()
  return Promise.all(view.worlds.map(async (world): Promise<WorldRuntimeView> => {
    let state: WorldRuntimeView['state'] = 'stopped'
    if (world.enabled || world.configured) {
      try {
        const ref = await runtime.findByName(buildShardContainerName(instance.id, world.id))
        if (ref) {
          const inspected = await runtime.inspect(ref)
          state = inspected.probeFailed || inspected.restarting ? 'unknown' : inspected.running ? 'running' : 'stopped'
        }
      }
      catch { state = 'unknown' }
    }
    return { id: world.id, displayName: world.displayName, kind: world.kind,
      role: world.role, enabled: world.enabled, configured: world.configured, state }
  }))
}
