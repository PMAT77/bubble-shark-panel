import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it, type TestContext } from 'node:test'
import { worldDirectorySchema, worldManifestSchema, worldRegistrySchema, type WorldManifest } from '../../../../../shared/contracts/world'
import { withInstanceContentOperation } from '../../../shared/instance-content/operation'
import { buildServerIni, defaultCavesServerIniFields, defaultMasterServerIniFields } from './server-ini'
import { ensureDstCavesShardConfig, ensureDstClusterConfig } from './cluster-config'
import { resolveClusterRoot, resolveShardRoot } from './shard-layout'
import { buildDstCavesShardContainerSpec, buildDstMasterShardContainerSpec, buildDstWorldContainerSpec } from './runtime-spec'
import { buildShardContainerName } from '../../container/naming'
import { allocateDstGamePortFromReserved, applyDstPortBlockToInstall, collectReservedDstPortsFromInstances } from './port-allocation'
import { getShardList } from './shard-service'
import { saveClusterConfig } from './cluster-service'
import { readInstanceWorldRegistry, resolveInstanceWorld, resolveWorldDirectory, WORLD_MANIFEST_FILE, writeInstanceWorldManifest } from './world-registry'

const instanceId = 'registry-test'
function fixture(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-world-registry-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}
function seed(t: TestContext): { install: string, root: string, manifest: WorldManifest } {
  const install = fixture(t)
  ensureDstClusterConfig(install, { gamePort: 10999 })
  ensureDstCavesShardConfig(install)
  const root = resolveClusterRoot(install)
  const clusterIni = path.join(root, 'cluster.ini')
  fs.writeFileSync(clusterIni, fs.readFileSync(clusterIni, 'utf8').replace('shard_enabled = false', 'shard_enabled = true'))
  const ini = path.join(root, 'Caves', 'server.ini')
  fs.writeFileSync(ini, fs.readFileSync(ini, 'utf8').replace('[SHARD]', '[SHARD]\nid = 223456789'))
  return { install, root, manifest: { version: 1, worlds: readInstanceWorldRegistry(instanceId, install).worlds.map(({ id, directory, displayName, kind, role, enabled }) => ({ id, directory, displayName, kind, role, enabled })) } }
}
function addSurface(root: string, manifest: WorldManifest): void {
  const directory = 'ForestTwo'
  fs.mkdirSync(path.join(root, directory))
  const fields = { ...defaultCavesServerIniFields(defaultMasterServerIniFields(11004)), shardName: '第二地上' }
  fs.writeFileSync(path.join(root, directory, 'server.ini'), buildServerIni(fields, '[SHARD]\nid = 323456789\n'))
  fs.writeFileSync(path.join(root, directory, 'worldgenoverride.lua'), 'return { preset = "SURVIVAL_TOGETHER" }')
  manifest.worlds.push({ id: 'world-forest-two', directory, displayName: '第二地上', kind: 'surface', role: 'secondary', enabled: true })
}
const save = (install: string, manifest: WorldManifest) => withInstanceContentOperation(instanceId, async () => writeInstanceWorldManifest(instanceId, install, manifest))

it('reads a legacy single-world view without creating any directories or metadata', (t) => {
  const install = fixture(t)
  const result = readInstanceWorldRegistry(instanceId, install)
  assert.equal(worldRegistrySchema.safeParse(result).success, true)
  assert.equal(result.source, 'legacy')
  assert.equal(result.worlds.length, 1)
  assert.equal(result.worlds[0]!.id, 'master')
  assert.equal(result.worlds[0]!.configured, false)
  assert.deepEqual(fs.readdirSync(install), [])
  assert.throws(() => resolveInstanceWorld(instanceId, install, 'does-not-exist'), /不存在指定世界/)
  assert.throws(() => resolveShardRoot(install, 'not-caves' as never))
})

it('preserves configured disabled caves and lists additional worlds without taking them over', (t) => {
  const { install, root, manifest } = seed(t)
  addSurface(root, manifest)
  const ini = path.join(root, 'cluster.ini')
  fs.writeFileSync(ini, fs.readFileSync(ini, 'utf8').replace('shard_enabled = true', 'shard_enabled = false'))
  const result = readInstanceWorldRegistry(instanceId, install)
  assert.equal(result.worlds[1]!.configured, true)
  assert.equal(result.worlds[1]!.enabled, false)
  assert.equal(result.unmanaged[0]!.directory, 'ForestTwo')
  assert.equal(result.unmanaged[0]!.kind, 'surface')
  assert.equal(result.unmanaged[0]!.isMaster, false)
  assert.equal(fs.existsSync(path.join(root, WORLD_MANIFEST_FILE)), false)
})

it('materializes a validated three-world manifest under the content lock without touching game files', async (t) => {
  const { install, root, manifest } = seed(t)
  addSurface(root, manifest)
  const ini = path.join(root, 'ForestTwo', 'server.ini')
  const before = fs.readFileSync(ini, 'utf8')
  assert.throws(() => writeInstanceWorldManifest(instanceId, install, manifest), /内容锁/)
  await save(install, manifest)
  const result = readInstanceWorldRegistry(instanceId, install)
  assert.equal(result.source, 'manifest')
  assert.equal(result.worlds.length, 3)
  assert.equal(result.unmanaged.length, 0)
  assert.equal(worldRegistrySchema.safeParse(result).success, true)
  assert.equal(result.worlds[2]!.gameShardId, '323456789')
  const resolved = resolveInstanceWorld(instanceId, install, 'world-forest-two')
  assert.equal(resolveWorldDirectory(install, resolved), path.join(root, 'ForestTwo'))
  manifest.worlds[2]!.displayName = '第二地上改名'
  await save(install, manifest)
  assert.equal(readInstanceWorldRegistry(instanceId, install).worlds[2]!.displayName, '第二地上改名')
  assert.equal(fs.readFileSync(ini, 'utf8'), before)
  assert.ok(fs.readdirSync(root).some(name => name.startsWith(`${WORLD_MANIFEST_FILE}.bak.`)))
})

it('rejects topology conflicts, path traversal and reserved identity reuse at the shared contract', (t) => {
  const { manifest } = seed(t)
  for (const directory of ['../outside', '/absolute', 'C:escape', 'nested/world', '.', '..', '-console', 'bad\nname']) assert.equal(worldDirectorySchema.safeParse(directory).success, false)
  for (const patch of [
    { worlds: [manifest.worlds[0]!, manifest.worlds[0]!] },
    { worlds: [{ ...manifest.worlds[0]!, enabled: false }] },
    { worlds: [{ ...manifest.worlds[0]!, directory: 'Other' }] },
    { version: 2 },
  ]) assert.equal(worldManifestSchema.safeParse({ ...manifest, ...patch }).success, false)
})

it('does not overwrite a malformed or future-version manifest through legacy fallback', async (t) => {
  const { install, root, manifest } = seed(t)
  const file = path.join(root, WORLD_MANIFEST_FILE)
  for (const content of ['broken json', JSON.stringify({ ...manifest, version: 2 })]) {
    fs.writeFileSync(file, content)
    assert.throws(() => readInstanceWorldRegistry(instanceId, install), /清单无效/)
    await assert.rejects(save(install, manifest), /清单无效/)
    assert.equal(fs.readFileSync(file, 'utf8'), content)
  }
})

it('refuses to rename a directory, change terrain or drop a managed world', async (t) => {
  const { install, root, manifest } = seed(t)
  addSurface(root, manifest)
  await save(install, manifest)
  const original = fs.readFileSync(path.join(root, WORLD_MANIFEST_FILE), 'utf8')
  for (const field of ['directory', 'kind', 'role'] as const) {
    const next = structuredClone(manifest)
    Object.assign(next.worlds[2]!, { [field]: field === 'directory' ? 'Elsewhere' : field === 'kind' ? 'caves' : 'master' })
    await assert.rejects(save(install, next))
  }
  await assert.rejects(save(install, { ...manifest, worlds: manifest.worlds.slice(0, 2) }), /不能修改或移除/)
  assert.equal(fs.readFileSync(path.join(root, WORLD_MANIFEST_FILE), 'utf8'), original)
})

it('rejects duplicate game IDs, conflicting ports and mismatched disk roles before writing a manifest', async (t) => {
  for (const [from, to, message] of [
    ['323456789', '223456789', /ID 重复/],
    ['11005', '10999', /端口缺失或重复/],
    ['is_master = false', 'is_master = true', /世界配置与清单不一致/],
  ] as const) {
    const { install, root, manifest } = seed(t)
    addSurface(root, manifest)
    const file = path.join(root, 'ForestTwo', 'server.ini')
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(from, to))
    await assert.rejects(save(install, manifest), message)
    assert.equal(fs.existsSync(path.join(root, WORLD_MANIFEST_FILE)), false)
  }
})

it('rejects adopting an existing saved secondary world whose game identity is missing', async (t) => {
  const { install, root, manifest } = seed(t)
  addSurface(root, manifest)
  const file = path.join(root, 'ForestTwo', 'server.ini')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('id = 323456789', ''))
  fs.mkdirSync(path.join(root, 'ForestTwo', 'save'))
  fs.writeFileSync(path.join(root, 'ForestTwo', 'save', 'shardindex'), 'saved')
  await assert.rejects(save(install, manifest), /缺少游戏分片 ID/)
})

it('rejects linked world paths and a linked ancestor even if the target world does not exist', (t) => {
  const { install, root } = seed(t)
  const outside = fixture(t)
  const another = fixture(t)
  const links = [path.join(root, 'ForestTwo'), path.join(another, 'klei-storage')]
  for (const link of links) fs.symlinkSync(outside, link, 'junction')
  try {
    assert.throws(() => resolveWorldDirectory(install, { directory: 'ForestTwo' }), /符号链接/)
    assert.throws(() => resolveWorldDirectory(another, { directory: 'Missing' }), /符号链接/)
    assert.deepEqual(fs.readdirSync(outside), [])
  }
  finally { for (const link of links) fs.unlinkSync(link) }
})

it('builds each adopted world against the same game installation with distinct stable runtime identities', async (t) => {
  const { install, root, manifest } = seed(t)
  addSurface(root, manifest)
  fs.mkdirSync(path.join(install, 'bin64'))
  fs.writeFileSync(path.join(install, 'bin64', 'dontstarve_dedicated_server_nullrenderer_x64'), 'binary')
  await save(install, manifest)
  const before = fs.readdirSync(root)
  const input = { instanceId, hostInstallPath: install, image: 'dst-test' }
  const specs = manifest.worlds.map(world => buildDstWorldContainerSpec({ ...input, worldId: world.id })!)
  assert.equal(new Set(specs.map(spec => spec.name)).size, 3)
  assert.equal(new Set(specs.map(spec => spec.cmd[0])).size, 1)
  assert.equal(specs[2]!.hostInstallPath, install)
  assert.equal(specs[2]!.shard, 'world-forest-two')
  assert.equal(specs[2]!.cmd[specs[2]!.cmd.indexOf('-shard') + 1], 'ForestTwo')
  assert.deepEqual(specs[2]!.ports?.map(port => port.hostPort), [11005, 8773, 12353])
  assert.deepEqual(specs[0], buildDstMasterShardContainerSpec({ ...input, clusterInput: {} }))
  assert.deepEqual(specs[1], buildDstCavesShardContainerSpec({ ...input, clusterInput: {} }))
  assert.deepEqual(fs.readdirSync(root), before)
  assert.throws(() => buildShardContainerName(instanceId, '../outside'))
  assert.throws(() => buildDstWorldContainerSpec({ ...input, worldId: 'unknown' }), /不存在指定世界/)
  manifest.worlds[2]!.enabled = false
  await save(install, manifest)
  assert.throws(() => buildDstWorldContainerSpec({ ...input, worldId: 'world-forest-two' }), /已停用/)
})

it('reserves the extra worlds and interconnect ports and keeps existing filtering semantics', (t) => {
  const { install, root, manifest } = seed(t)
  addSurface(root, manifest) // 未接管世界同样预留，不能被另一个实例占走
  const instances = [{ id: instanceId, status: 'stopped', installPath: install }]
  const ports = collectReservedDstPortsFromInstances(instances)
  for (const port of [10999, 11000, 11005, 8773, 12353, 10888]) assert.ok(ports.has(port))
  assert.equal(allocateDstGamePortFromReserved(ports), 11009)
  assert.equal(collectReservedDstPortsFromInstances(instances, instanceId).size, 0)
  assert.equal(collectReservedDstPortsFromInstances(instances, undefined, { onlyRunning: true }).size, 0)
})

it('prevents legacy settings and port writers from silently changing only part of a multi-world instance', async (t) => {
  const { install, root, manifest } = seed(t)
  addSurface(root, manifest)
  await save(install, manifest)
  const file = path.join(root, 'Master', 'server.ini')
  const before = fs.readFileSync(file, 'utf8')
  assert.throws(() => applyDstPortBlockToInstall(install, 12000), /暂不支持多世界/)
  assert.throws(() => saveClusterConfig({ installPath: install } as never, { shardEnabled: false } as never), /暂不支持多世界/)
  await assert.rejects(getShardList({ installPath: install } as never), /暂不支持多世界/)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
})
