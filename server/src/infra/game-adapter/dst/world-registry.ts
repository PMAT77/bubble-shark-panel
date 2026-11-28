import fs from 'node:fs'
import path from 'node:path'
import { worldDefinitionSchema, worldDirectorySchema, worldIdSchema, worldManifestSchema, type WorldDefinition, type WorldManifest, type WorldRegistryDto } from '../../../../../shared/contracts/world'
import { ownsInstanceContentOperation } from '../../../shared/instance-content/operation'
import { backupFile, writeFileAtomic } from './atomic-write'
import { parseClusterIni } from './cluster-ini'
import { DST_CLUSTER_NAME, DST_CONF_DIR, DST_STORAGE_DIR } from './constants'
import { inspectClusterWorlds, type ClusterWorldInspection } from './world-catalog'

export const WORLD_MANIFEST_FILE = '.bsp-worlds.json'

export function hasInstanceWorldManifest(installPath: string): boolean {
  try { fs.lstatSync(path.join(installPath, DST_STORAGE_DIR, DST_CONF_DIR, DST_CLUSTER_NAME, WORLD_MANIFEST_FILE)); return true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function checkedDirectory(root: string, segments: string[]): string {
  let current = root
  for (const segment of segments) {
    current = path.join(current, segment)
    try {
      const stat = fs.lstatSync(current)
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('世界路径包含非目录或符号链接')
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return current
}

function clusterRoot(installPath: string): string {
  return checkedDirectory(installPath, [DST_STORAGE_DIR, DST_CONF_DIR, DST_CLUSTER_NAME])
}

/** 只接受已解析的世界定义；不存在的目录也检查每一级既有父目录。 */
export function resolveWorldDirectory(installPath: string, world: Pick<WorldDefinition, 'directory'>): string {
  return checkedDirectory(clusterRoot(installPath), [worldDirectorySchema.parse(world.directory)])
}

function readFile(file: string): string | null {
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('世界配置文件无效或超过 1 MiB')
    return fs.readFileSync(file, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function readManifest(root: string): WorldManifest | null {
  const content = readFile(path.join(root, WORLD_MANIFEST_FILE))
  if (content === null) return null
  try { return worldManifestSchema.parse(JSON.parse(content)) }
  catch { throw new Error('世界清单无效或版本不受支持，请保留文件并检查清单') }
}

function clusterSettings(root: string) {
  const content = readFile(path.join(root, 'cluster.ini'))
  return content === null ? null : parseClusterIni(content).fields
}

function legacyWorlds(inspections: ClusterWorldInspection[], shardEnabled: boolean): WorldDefinition[] {
  const master = inspections.find(world => world.directory === 'Master')
  const caves = inspections.find(world => world.directory === 'Caves')
  const result: WorldDefinition[] = [{ id: 'master', directory: 'Master', displayName: master?.settings.shardName ?? '地上', kind: 'surface', role: 'master', enabled: true }]
  if (caves || shardEnabled) result.push({ id: 'caves', directory: 'Caves', displayName: caves?.settings.shardName ?? '洞穴', kind: 'caves', role: 'secondary', enabled: shardEnabled })
  return result
}

function worldView(definition: WorldDefinition, actual: ClusterWorldInspection | undefined): WorldRegistryDto['worlds'][number] {
  const issues = [...actual?.warnings ?? []]
  const configured = actual?.configured ?? false
  if (!configured) issues.push('世界配置缺失或无法读取')
  if (configured && actual?.settings.isMaster === null) issues.push('世界配置未声明主从角色')
  if (configured && [actual?.settings.serverPort, actual?.settings.steamAuthPort, actual?.settings.steamMasterPort].some(port => port == null)) issues.push('世界端口未配置完整')
  if (actual?.settings.isMaster != null && actual.settings.isMaster !== (definition.role === 'master')) issues.push('世界角色与 server.ini 不一致')
  if (actual?.kind != null && actual.kind !== definition.kind) issues.push('地图类型与世界清单不一致')
  return { ...definition, configured, gameShardId: actual?.settings.shardId ?? null,
    worldgenPreset: actual?.worldgenPreset ?? null, issues }
}

/** GET 路径只合成兼容视图，损坏清单不回退；发现额外目录不意味着接管。 */
export function readInstanceWorldRegistry(instanceId: string, installPath: string): WorldRegistryDto {
  const root = clusterRoot(installPath)
  return readClusterWorldRegistry(instanceId, root)
}

/** 上传暂存与归档校验共用解析规则，不把源集群路径伪装成安装目录。 */
export function readClusterWorldRegistry(instanceId: string, root: string): WorldRegistryDto {
  if (fs.existsSync(root) && (!fs.lstatSync(root).isDirectory() || fs.lstatSync(root).isSymbolicLink())) throw new Error('世界集群路径不是普通目录')
  const manifest = readManifest(root)
  const inspections = inspectClusterWorlds(root)
  const definitions = manifest?.worlds ?? legacyWorlds(inspections, clusterSettings(root)?.shardEnabled ?? false)
  const worlds = definitions.map((world) => {
    checkedDirectory(root, [world.directory])
    return worldView(world, inspections.find(actual => actual.directory === world.directory))
  })
  const managed = new Set(definitions.map(world => world.directory))
  return { instanceId, source: manifest ? 'manifest' : 'legacy', worlds,
    unmanaged: inspections.filter(world => !managed.has(world.directory)).map(world => ({
      directory: world.directory, displayName: world.settings.shardName ?? world.directory,
      kind: world.kind, isMaster: world.settings.isMaster, gameShardId: world.settings.shardId, issues: world.warnings,
    })) }
}

/** 标识只能在当前实例的清单内解析，不能当目录名或映射到默认洞穴。 */
export function resolveInstanceWorld(instanceId: string, installPath: string, worldId: string): WorldDefinition {
  const id = worldIdSchema.parse(worldId)
  const world = readInstanceWorldRegistry(instanceId, installPath).worlds.find(item => item.id === id)
  if (!world) throw new Error('该实例不存在指定世界')
  return worldDefinitionSchema.strip().parse(world)
}

/** 接管与启动共用同一份磁盘校验，不能只信任清单中声明的角色和端口。 */
export function validateWorldManifestOnDisk(installPath: string, input: WorldManifest): WorldManifest {
  return validateClusterWorldManifest(clusterRoot(installPath), input)
}

export function validateClusterWorldManifest(root: string, input: WorldManifest): WorldManifest {
  const manifest = worldManifestSchema.parse(input)
  const settings = clusterSettings(root)
  const inspections = inspectClusterWorlds(root)
  const ids = new Set<string>()
  const ports = new Set<number>(settings?.shardEnabled ? [settings.masterPort] : [])
  for (const world of manifest.worlds) {
    const worldRoot = checkedDirectory(root, [world.directory])
    const actual = inspections.find(item => item.directory === world.directory)
    const view = worldView(world, actual)
    if (!view.configured || view.issues.length || actual?.kind !== world.kind || actual.settings.isMaster === null) throw new Error(`${world.displayName}：世界配置与清单不一致，请先核对配置`)
    if (world.enabled && world.role === 'secondary' && !settings?.shardEnabled) throw new Error('启用从世界前必须开启集群分片互联')
    const id = actual.settings.shardId ?? (world.role === 'master' ? '1' : null)
    if (id !== null) {
      if (ids.has(id)) throw new Error('游戏分片 ID 重复，不能接管这些世界')
      ids.add(id)
    }
    else {
      const save = checkedDirectory(worldRoot, ['save'])
      if (fs.existsSync(save) && fs.readdirSync(save).length) throw new Error('已有存档的从世界缺少游戏分片 ID，不能自动接管')
    }
    for (const port of [actual.settings.serverPort, actual.settings.steamAuthPort, actual.settings.steamMasterPort]) {
      if (port === null || ports.has(port)) throw new Error('世界端口缺失或重复，不能保存清单')
      ports.add(port)
    }
  }
  return manifest
}

/** 内容锁由业务入口取得；尚未开放接管写接口，后续接管先备份整个集群再调用。 */
export function writeInstanceWorldManifest(instanceId: string, installPath: string, input: WorldManifest): void {
  if (!ownsInstanceContentOperation(instanceId)) throw new Error('保存世界清单需要实例内容锁')
  const manifest = worldManifestSchema.parse(input)
  const current = readInstanceWorldRegistry(instanceId, installPath)
  for (const previous of current.worlds.filter(world => current.source === 'manifest' || world.configured)) {
    const next = manifest.worlds.find(world => world.id === previous.id)
    if (!next || next.directory !== previous.directory || next.role !== previous.role || next.kind !== previous.kind) throw new Error('已有世界的标识、目录、角色和地图类型不能修改或移除')
  }
  validateWorldManifestOnDisk(installPath, manifest)
  const root = clusterRoot(installPath)
  const file = path.join(root, WORLD_MANIFEST_FILE)
  backupFile(file)
  writeFileAtomic(file, `${JSON.stringify(manifest, null, 2)}\n`)
}

/** 过渡期旧用例不可默默忽略清单里的额外世界；停止与归档仍须允许执行。 */
export function assertLegacyWorldLayout(installPath: string, desiredShardEnabled?: boolean): void {
  if (!hasInstanceWorldManifest(installPath)) return
  const root = clusterRoot(installPath)
  const manifest = readManifest(root)
  if (!manifest) return
  if (manifest.worlds.some(world => world.id !== 'master' && world.id !== 'caves')) throw new Error('此操作暂不支持多世界实例，请保留世界清单与存档')
  const cavesEnabled = manifest.worlds.some(world => world.id === 'caves' && world.enabled)
  if (cavesEnabled !== (desiredShardEnabled ?? clusterSettings(root)?.shardEnabled ?? false)) throw new Error('世界清单与房间的分片开关不一致，请先核对世界启用状态')
}
