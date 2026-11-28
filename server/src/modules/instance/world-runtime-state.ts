import type { InstanceStartupWorld } from '../../../../shared/contracts/instance-resources'
import type { ContainerRuntime } from '../../infra/container/types'
import { buildShardContainerName } from '../../infra/container/naming'
import type { DbGameInstance } from '../../shared/db'
import { getStartupSnapshot } from './startup-state'

export function recordedInstanceWorlds(instance: DbGameInstance): Array<{ id: string, checkpoint: InstanceStartupWorld }> {
  return Object.entries(getStartupSnapshot(instance.id, instance.lastStartupReport)?.worlds ?? {}).map(([id, checkpoint]) => ({ id, checkpoint }))
}

/** 只接受当前实例的资源名；保留历史品牌名，且原样返回 Native Adapter 注册过的引用。 */
export async function findRecordedWorldRef(runtime: ContainerRuntime, instanceId: string, id: string, checkpoint?: InstanceStartupWorld) {
  const canonical = buildShardContainerName(instanceId, id)
  const candidates = new Set([canonical, canonical.replace(/^(bsp|gsh)-/, 'bsp-'), canonical.replace(/^(bsp|gsh)-/, 'gsh-')])
  const recorded = checkpoint?.runtimeRef?.name
  if (recorded && candidates.has(recorded)) {
    const ref = await runtime.findByName(recorded)
    if (ref) return ref
  }
  return runtime.findByName(canonical)
}
