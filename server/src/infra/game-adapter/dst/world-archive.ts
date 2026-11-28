import path from 'node:path'
import { worldDefinitionSchema, type WorldDefinition } from '../../../../../shared/contracts/world'
import { readClusterWorldRegistry, validateClusterWorldManifest } from './world-registry'
import { parseModOverridesEntries } from './mod-config'
import { isWorldSeedModId } from './world-seed'

export function readArchiveWorlds(clusterRoot: string) {
  const registry = readClusterWorldRegistry('archive', clusterRoot)
  if (registry.source === 'manifest') validateClusterWorldManifest(clusterRoot, { version: 1, worlds: registry.worlds.map(world => worldDefinitionSchema.strip().parse(world)) })
  return registry
}

export function archiveWorldDefinitions(clusterRoot: string): WorldDefinition[] {
  return readArchiveWorlds(clusterRoot).worlds.filter(world => world.configured).map(world => worldDefinitionSchema.strip().parse(world))
}

function normalize(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)
}

function readWorldMods(clusterRoot: string, directory: string, strict: boolean) {
  return parseModOverridesEntries(path.join(clusterRoot, directory, 'modoverrides.lua'), { strict })
    .filter(entry => !isWorldSeedModId(entry.workshopId))
}

/** 首版 Mod 为实例级；有差异时报告，不能在导入或再次导出时悄悄覆盖。 */
export function readArchiveMods(clusterRoot: string) {
  const registry = readArchiveWorlds(clusterRoot)
  if (registry.source === 'manifest') return readMatchingWorldMods(clusterRoot, registry.worlds.filter(world => world.enabled))
  const masterMods = readWorldMods(clusterRoot, 'Master', false)
  return masterMods.length ? masterMods : readWorldMods(clusterRoot, 'Caves', false)
}

export function readMatchingWorldMods(clusterRoot: string, worlds: WorldDefinition[]) {
  const primary = worlds.find(world => world.role === 'master')!
  const mods = readWorldMods(clusterRoot, primary.directory, true)
  const signature = (entries: typeof mods) => normalize([...entries].sort((a, b) => a.workshopId.localeCompare(b.workshopId)))
  const expected = signature(mods)
  const different = worlds.filter(world => world !== primary && signature(readWorldMods(clusterRoot, world.directory, true)) !== expected)
  if (different.length) throw new Error(`世界 Mod 配置存在差异：${different.map(world => world.displayName).join('、')}；请先核对，迁移不会自动覆盖这些差异`)
  return mods
}

export function assertArchiveModManifest(clusterRoot: string, mods: Array<{ workshopId: string, enabled: boolean, configurationOptions: unknown }>): void {
  const registry = readArchiveWorlds(clusterRoot)
  if (registry.source !== 'manifest') return
  for (const source of readMatchingWorldMods(clusterRoot, registry.worlds.filter(world => world.enabled))) {
    const declared = mods.find(mod => mod.workshopId === source.workshopId)
    if (!declared || declared.enabled !== source.enabled || normalize(declared.configurationOptions) !== normalize(source.configurationOptions)) throw new Error(`迁移元数据与世界 Mod 配置不一致：${source.workshopId}`)
  }
}
