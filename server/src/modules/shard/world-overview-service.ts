import type { InstanceWorldOverview } from '../../../../shared/contracts/world-config'
import type { ResolvedLocalDstInstance } from '../../shared/dst/local-dst-instance'
import { queryInstanceWorldRuntime } from '../../shared/instance/world-query-plan'
import { hasGeneratedWorld, resolveClusterRoot } from '../../infra/game-adapter/dst/shard-layout'
import { getShardList } from '../../infra/game-adapter/dst/shard-service'
import { inspectClusterWorlds } from '../../infra/game-adapter/dst/world-catalog'
import { readInstanceWorldRegistry, resolveWorldDirectory } from '../../infra/game-adapter/dst/world-registry'
import { defaultWorldgenPreset } from '../../infra/game-adapter/dst/worldgen-override'

export async function readInstanceWorldOverview(instance: ResolvedLocalDstInstance): Promise<InstanceWorldOverview> {
  const registry = readInstanceWorldRegistry(instance.id, instance.installPath)
  if (registry.source === 'legacy') {
    if (instance.lastStartupReport?.worlds) throw new Error('世界清单缺失，无法确认完整世界集合')
    return { source: registry.source, data: await getShardList(instance) }
  }

  const worlds = await queryInstanceWorldRuntime(instance, registry)
  const configurations = inspectClusterWorlds(resolveClusterRoot(instance.installPath))
  const states = new Map(worlds.map(world => [world.id, world.state]))
  const entries = registry.worlds.map(({ id, directory, displayName, kind, role, enabled, configured, worldgenPreset }) => {
    const config = configurations.find(item => item.directory === directory)
    const defaultPreset = defaultWorldgenPreset(kind === 'surface' ? 'master' : 'caves')
    return {
      id, displayName, kind, role, enabled, configured,
      containerStatus: states.get(id) ?? 'unknown' as const,
      serverPort: config?.settings.serverPort ?? null,
      worldgenPreset,
      worldGenerated: hasGeneratedWorld(resolveWorldDirectory(instance.installPath, { directory })),
      customized: Boolean(config?.hasWorldgenOverrides || (worldgenPreset && worldgenPreset !== defaultPreset)),
    }
  })
  return { source: 'manifest', data: { worlds: entries } }
}
