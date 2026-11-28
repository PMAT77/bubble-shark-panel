import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { before, after, it, type TestContext } from 'node:test'
import type { WorldDefinition } from '../../../../shared/contracts/world'
import { initDatabase, closeDatabase, createGameInstance, getGameInstanceById, updateGameInstanceRuntime, listInstanceMods, upsertInstanceMod } from '../../shared/db'
import { resolveClusterRoot } from '../../infra/game-adapter/dst/shard-layout'
import { buildServerIni, readServerIni } from '../../infra/game-adapter/dst/server-ini'
import { buildWorldgenOverride } from '../../infra/game-adapter/dst/worldgen-override'
import { inspectMigrationContents, writeMigrationBundle, readMigrationBundle } from '../../infra/game-adapter/dst/migration-bundle'
import { readArchiveMods } from '../../infra/game-adapter/dst/world-archive'
import { extractArchive } from '../../infra/backup/archive'
import { getContainerRuntime, buildShardContainerName, type ContainerRef } from '../../infra/container'
import { instanceConsoleLogStore as logs } from '../../shared/instance-runtime/console-log-store'
import { createStartupTask, initializeStartupWorlds, persistStartupTask, releaseStartupTask } from '../instance/startup-state'
import { createInstanceBackup, restoreInstanceBackup, archiveStableWorldSave } from './backup-service'
import { probeSaveImportSource, importSaveToInstance } from './import-service'
import { assertInstanceRuntimeStopped } from '../../infra/container/instance-stopped'
import { readMaintenanceSavePoints } from '../../infra/game-adapter/dst/maintenance-save-points'
import { sendMaintenanceAnnounce } from '../console/maintenance-routes'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-world-archives-'))
const app = { log: { info() {}, warn() {}, error() {} } } as never
const worlds: WorldDefinition[] = [
  { id: 'lobby', directory: 'Lobby', displayName: '大厅', kind: 'surface', role: 'master', enabled: true },
  { id: 'under', directory: 'Under', displayName: '地下', kind: 'caves', role: 'secondary', enabled: true },
  { id: 'forest-two', directory: 'ForestTwo', displayName: '第二地上', kind: 'surface', role: 'secondary', enabled: true },
  { id: 'stored', directory: 'Stored', displayName: '停用世界', kind: 'caves', role: 'secondary', enabled: false },
]
let seq = 0
before(async () => {
  process.env.BSP_BACKUPS_ROOT = path.join(root, 'backups')
  await initDatabase(path.join(root, 'db.sqlite'), path.resolve('server/drizzle'), { adminUsername: 'admin', adminPassword: '123456', seedDevelopmentUsers: false })
})
after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }); delete process.env.BSP_BACKUPS_ROOT })

function sourceCluster() {
  const cluster = path.join(root, `source-${seq++}`, 'Cluster_7')
  const basePort = 30000 + seq * 30
  fs.mkdirSync(cluster, { recursive: true })
  fs.writeFileSync(path.join(cluster, 'cluster.ini'), `[NETWORK]\ncluster_name = 多世界\n[SHARD]\nshard_enabled = true\nmaster_port = ${14000 + seq}\ncustom_cluster = preserved\n`)
  fs.writeFileSync(path.join(cluster, '.bsp-worlds.json'), JSON.stringify({ version: 1, worlds }))
  for (const [index, world] of worlds.entries()) {
    const directory = path.join(cluster, world.directory)
    fs.mkdirSync(path.join(directory, 'save'), { recursive: true })
    fs.writeFileSync(path.join(directory, 'server.ini'), buildServerIni({ isMaster: world.role === 'master', shardName: world.displayName, serverPort: basePort + index * 3, steamAuthPort: basePort + index * 3 + 1, steamMasterPort: basePort + index * 3 + 2 }, `[SHARD]\nid = ${100 + index}\n[EXTENSION]\nkeep = yes\n`))
    fs.writeFileSync(path.join(directory, 'worldgenoverride.lua'), buildWorldgenOverride(world.kind === 'surface' ? 'SURVIVAL_TOGETHER' : 'DST_CAVE'))
    fs.writeFileSync(path.join(directory, 'modoverrides.lua'), 'return {}\n')
    fs.writeFileSync(path.join(directory, 'save', 'world'), `original-${world.id}`)
  }
  return cluster
}
async function target(t: TestContext, source?: string) {
  const installPath = path.join(root, `target-${seq++}`)
  fs.mkdirSync(path.join(installPath, 'bin64'), { recursive: true })
  fs.writeFileSync(path.join(installPath, 'bin64', 'dontstarve_dedicated_server_nullrenderer_x64'), 'binary')
  if (source) fs.cpSync(source, resolveClusterRoot(installPath), { recursive: true })
  const instance = await createGameInstance({ nodeId: 'local-node', gameCode: '343050', name: '目标', status: 'stopped', installPath, gamePort: 26000 })
  t.mock.method(getContainerRuntime(), 'findByName', async () => undefined)
  return instance
}

it('probes and imports custom-primary worlds, retains disabled saves and reserves every target port', async t => {
  const source = sourceCluster()
  const clusterIni = path.join(source, 'cluster.ini')
  fs.writeFileSync(clusterIni, fs.readFileSync(clusterIni, 'utf8').replace('[NETWORK]', '[NETWORK]\noffline_cluster = true'))
  const probe = probeSaveImportSource(source)
  assert.equal(probe.ok, true, probe.message)
  assert.deepEqual(probe.result!.candidates[0]!.worlds?.map(world => world.id), worlds.map(world => world.id))
  assert.equal(probe.result!.candidates[0]!.warnings.some(warning => /Master|不会启动.*ForestTwo/.test(warning)), false)
  const instance = await target(t)
  const reserved = await target(t, source)
  const imported = await importSaveToInstance({ instanceId: instance.id, sourceClusterPath: source })
  assert.equal(imported.ok, true, imported.message)
  assert.deepEqual(imported.result!.importedShards, [])
  assert.deepEqual(imported.result!.importedWorlds, worlds)
  const ports = new Set<number>()
  const reservedPorts = worlds.flatMap(world => { const fields = readServerIni(fs.readFileSync(path.join(source, world.directory, 'server.ini'), 'utf8')); return [fields.serverPort, fields.steamAuthPort, fields.steamMasterPort] })
  for (const [index, world] of worlds.entries()) {
    const directory = path.join(resolveClusterRoot(instance.installPath!), world.directory)
    const ini = fs.readFileSync(path.join(directory, 'server.ini'), 'utf8')
    assert.match(ini, new RegExp(`id = ${100 + index}`)); assert.match(ini, /keep = yes/)
    assert.equal(readServerIni(ini).isMaster, world.role === 'master')
    assert.ok(readServerIni(ini).serverPort! >= 10998 && readServerIni(ini).serverPort! <= 11018)
    assert.equal(fs.readFileSync(path.join(directory, 'save', 'world'), 'utf8'), `original-${world.id}`)
    for (const port of [readServerIni(ini).serverPort!, readServerIni(ini).steamAuthPort!, readServerIni(ini).steamMasterPort!]) {
      assert.equal(ports.has(port), false); assert.equal(reservedPorts.includes(port), false); ports.add(port)
    }
  }
  assert.match(fs.readFileSync(path.join(resolveClusterRoot(instance.installPath!), 'cluster.ini'), 'utf8'), /custom_cluster = preserved/)
  assert.ok(reserved.installPath)
})

it('backs up and restores the complete set, replaces extra directories and clears the previous startup identity', async t => {
  const instance = await target(t, sourceCluster())
  const backup = await createInstanceBackup({ instanceId: instance.id })
  assert.equal(backup.ok, true, backup.message)
  assert.deepEqual(JSON.parse(backup.backup!.shards!).worlds, worlds)
  const cluster = resolveClusterRoot(instance.installPath!)
  fs.mkdirSync(path.join(cluster, 'OldWorld'), { recursive: true })
  fs.writeFileSync(path.join(cluster, 'OldWorld', 'stale'), 'must disappear')
  fs.writeFileSync(path.join(cluster, 'Stored', 'save', 'world'), 'changed')
  const task = createStartupTask(instance.id)
  initializeStartupWorlds(task, worlds); task.snapshot.status = 'success'
  await persistStartupTask(task); releaseStartupTask(task)
  const restored = await restoreInstanceBackup({ app, backupId: backup.backup!.id })
  assert.equal(restored.ok, true, restored.message)
  assert.ok(restored.safetyBackup)
  assert.equal(fs.existsSync(path.join(cluster, 'OldWorld')), false)
  assert.equal(fs.readFileSync(path.join(cluster, 'Stored', 'save', 'world'), 'utf8'), 'original-stored')
  assert.equal((await getGameInstanceById(instance.id))!.lastStartupReport, null)
})

it('refuses restore and import when an extra world is still alive or has unknown state', async t => {
  const instance = await target(t, sourceCluster())
  const backup = await createInstanceBackup({ instanceId: instance.id })
  const runtime = getContainerRuntime()
  t.mock.method(runtime, 'findByName', async (name: string) => name === buildShardContainerName(instance.id, 'forest-two') ? { id: name, name } : undefined)
  t.mock.method(runtime, 'inspect', async (ref: ContainerRef) => ({ ...ref, running: false, probeFailed: true }))
  await assert.rejects(assertInstanceRuntimeStopped(instance.id), /状态未知/)
  assert.equal((await restoreInstanceBackup({ app, backupId: backup.backup!.id })).ok, false)
  assert.equal((await importSaveToInstance({ instanceId: instance.id, sourceClusterPath: sourceCluster() })).ok, false)
  assert.equal(fs.readFileSync(path.join(resolveClusterRoot(instance.installPath!), 'ForestTwo', 'save', 'world'), 'utf8'), 'original-forest-two')
})

it('round trips all worlds through an offline migration bundle', async t => {
  const source = sourceCluster()
  const archive = path.join(root, `bundle-${seq++}.tar.gz`)
  await writeMigrationBundle({ clusterPath: source, archivePath: archive, inspected: await inspectMigrationContents([], false, async () => null), includeMods: false, reportText: 'test' })
  const extracted = path.join(root, `extract-${seq++}`); await extractArchive(archive, extracted)
  const instance = await target(t)
  const result = await importSaveToInstance({ instanceId: instance.id, sourceClusterPath: path.join(extracted, 'Cluster_7') })
  assert.equal(result.ok, true, result.message)
  assert.equal(fs.readFileSync(path.join(resolveClusterRoot(instance.installPath!), 'Stored', 'save', 'world'), 'utf8'), 'original-stored')
  assert.deepEqual(result.result!.importedWorlds, worlds)
})

it('rejects inconsistent Mod configurations without replacing the target cluster', async t => {
  const source = sourceCluster()
  fs.writeFileSync(path.join(source, 'ForestTwo', 'modoverrides.lua'), 'return {["workshop-123"]={enabled=true}}')
  assert.match(probeSaveImportSource(source).message!, /Mod 配置存在差异/)
  const instance = await target(t, sourceCluster())
  const before = fs.readFileSync(path.join(resolveClusterRoot(instance.installPath!), '.bsp-worlds.json'), 'utf8')
  const result = await importSaveToInstance({ instanceId: instance.id, sourceClusterPath: source })
  assert.equal(result.ok, false); assert.match(result.message!, /Mod 配置存在差异/)
  assert.equal(fs.readFileSync(path.join(resolveClusterRoot(instance.installPath!), '.bsp-worlds.json'), 'utf8'), before)
})

it('retries an archive when a disabled extra world changes during packing', async () => {
  const source = sourceCluster(); const install = path.join(root, `stable-${seq++}`)
  fs.cpSync(source, resolveClusterRoot(install), { recursive: true })
  const file = path.join(resolveClusterRoot(install), 'Stored', 'save', 'world')
  const archive = path.join(root, `stable-${seq++}.tar.gz`)
  let calls = 0
  await archiveStableWorldSave(path.join(install, 'klei-storage'), archive, undefined, async () => {
    fs.writeFileSync(archive, 'archive'); if (++calls === 1) fs.writeFileSync(file, 'changed-disabled-world')
  })
  assert.equal(calls, 2)
})

it('confirms a hot save from every enabled world using the actual primary identity', async t => {
  const instance = await target(t, sourceCluster()); const cluster = resolveClusterRoot(instance.installPath!)
  await updateGameInstanceRuntime(instance.id, { status: 'running' })
  const runtime = getContainerRuntime(); const armed = new Map<string, string>()
  const session = '0123456789ABCDEF'; const load = '12345678-1234-1234-1234-123456789abc'
  t.mock.method(runtime, 'findByName', async (name: string) => ({ id: name, name }))
  t.mock.method(runtime, 'inspect', async (ref: ContainerRef) => ({ ...ref, running: true }))
  t.mock.method(runtime, 'execStdin', async (ref: ContainerRef, command: string) => {
    const world = worlds.find(world => ref.name === buildShardContainerName(instance.id, world.id))!
    const query = /BSPWORLD:([a-f0-9-]{36})\|/.exec(command)?.[1]
    if (query) logs.appendWorldLine(instance.id, `BSPWORLD:${query}|true|${session}|1|12345|${world.role === 'master' ? '1' : '2'}|true|${load}`, world.id)
    const arm = /BSPSAVEARM:([a-f0-9-]{36})/.exec(command)?.[1]
    if (arm) { armed.set(world.id, arm); logs.appendWorldLine(instance.id, `BSPSAVEARM:${arm}`, world.id) }
    const trigger = /BSPSAVESTART:([a-f0-9-]{36})\|/.exec(command)?.[1]
    if (trigger) {
      assert.equal(world.id, 'lobby')
      logs.appendWorldLine(instance.id, `BSPSAVESTART:${trigger}|2`, world.id)
      for (const world of worlds.filter(world => world.enabled)) {
        const save = path.join(cluster, world.directory, 'save')
        fs.mkdirSync(path.join(save, 'session', session), { recursive: true })
        fs.writeFileSync(path.join(save, 'shardindex'), `return {session_id="${session}"}`)
        const snapshot = 2 + worlds.indexOf(world) * 10
        const file = path.join(save, 'session', session, String(snapshot).padStart(10, '0'))
        fs.writeFileSync(file, 'saved world')
        fs.writeFileSync(`${file}.meta`, 'return {clock={cycles=2}}')
        logs.appendWorldLine(instance.id, `BSPSAVED:${armed.get(world.id)}|${session}|${snapshot}`, world.id)
      }
    }
    return { exitCode: 0, output: '' }
  })
  const result = await createInstanceBackup({ instanceId: instance.id })
  assert.equal(result.ok, true, result.message)
  assert.deepEqual([...armed.keys()], worlds.filter(world => world.enabled).map(world => world.id))
  assert.deepEqual(readMaintenanceSavePoints(instance.installPath!)[0]?.worlds.map(world => [world.worldId, world.snapshotId]), [['lobby', 2], ['under', 12], ['forest-two', 22]])
})

it('sends announcements to enabled worlds and reports which destinations could not be reached', async t => {
  const instance = await target(t, sourceCluster())
  const runtime = getContainerRuntime()
  t.mock.method(runtime, 'findByName', async (name: string) => ({ id: name, name }))
  const failed = buildShardContainerName(instance.id, 'under')
  t.mock.method(runtime, 'inspect', async (ref: ContainerRef) => ({ ...ref, running: ref.name !== failed }))
  const sent: string[] = []
  t.mock.method(runtime, 'execStdin', async (ref: ContainerRef) => {
    sent.push(ref.name)
    return { exitCode: 0, output: '' }
  })
  const result = await sendMaintenanceAnnounce(instance, 'TheNet:Announce("test")')
  assert.equal(result.ok, false)
  assert.match(result.message!, /2\/3.*地下/)
  assert.deepEqual(sent.sort(), ['lobby', 'forest-two'].map(id => buildShardContainerName(instance.id, id)).sort())
})

it('restores the archived Mod configuration into the DB instead of retaining the replaced instance list', async t => {
  const source = sourceCluster()
  for (const world of worlds.filter(world => world.enabled)) fs.writeFileSync(path.join(source, world.directory, 'modoverrides.lua'), 'return {["workshop-123"]={enabled=false, configuration_options={setting="old"}}}')
  const instance = await target(t, source)
  const backup = await createInstanceBackup({ instanceId: instance.id })
  await upsertInstanceMod({ instanceId: instance.id, workshopId: '999', name: 'newer mod', enabled: true, loadOrder: 0, installStatus: 'ready' })
  const result = await restoreInstanceBackup({ app, backupId: backup.backup!.id })
  assert.equal(result.ok, true, result.message)
  const mods = await listInstanceMods(instance.id)
  assert.deepEqual(mods.map(mod => mod.workshopId), ['123'])
  assert.equal(mods[0]!.enabled, false); assert.equal(mods[0]!.installStatus, 'pending')
  assert.equal(JSON.parse(mods[0]!.config!).setting, 'old')
})

it('rolls back files, port cache, Mod records and startup identity when the final commit fails', async t => {
  const instance = await target(t, sourceCluster())
  const backup = await createInstanceBackup({ instanceId: instance.id })
  const cluster = resolveClusterRoot(instance.installPath!)
  const file = path.join(cluster, 'Stored', 'save', 'world')
  fs.writeFileSync(file, 'current-world-must-survive')
  await upsertInstanceMod({ instanceId: instance.id, workshopId: '999', name: 'current mod', enabled: false, loadOrder: 0, installStatus: 'pending' })
  const task = createStartupTask(instance.id); initializeStartupWorlds(task, worlds); task.snapshot.status = 'success'
  await persistStartupTask(task); releaseStartupTask(task)
  const before = await getGameInstanceById(instance.id); const previousMods = await listInstanceMods(instance.id)
  const write = fs.writeFileSync; let injected = false
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof fs.writeFileSync>) => {
    if (!injected && String(args[0]).includes('journal.json.tmp') && String(args[1]).includes('"state":"committed"')) { injected = true; throw new Error('injected commit failure') }
    return write(...args)
  })
  const result = await restoreInstanceBackup({ app, backupId: backup.backup!.id })
  assert.equal(result.ok, false); assert.match(result.message!, /injected commit failure/)
  assert.equal(injected, true)
  assert.equal(fs.readFileSync(file, 'utf8'), 'current-world-must-survive')
  assert.deepEqual(await listInstanceMods(instance.id), previousMods)
  const after = (await getGameInstanceById(instance.id))!
  assert.equal(after.gamePort, before!.gamePort); assert.deepEqual(after.lastStartupReport, before!.lastStartupReport)
  assert.equal(fs.existsSync(path.join(instance.installPath!, '.bsp-content-transaction')), false)
})

it('rejects custom or nested Mod Lua rather than silently importing an empty list', async t => {
  const source = sourceCluster(); const instance = await target(t)
  for (const content of ['return build_custom_mods()', 'return {["workshop-123"]={enabled=true,configuration_options={complex={nested=true}}}}', 'return {}\nrun_custom_code()']) {
    for (const world of worlds.filter(world => world.enabled)) fs.writeFileSync(path.join(source, world.directory, 'modoverrides.lua'), content)
    const result = await importSaveToInstance({ instanceId: instance.id, sourceClusterPath: source })
    assert.equal(result.ok, false); assert.match(result.message!, /无法安全读取世界 Mod 配置/)
    assert.equal(fs.existsSync(resolveClusterRoot(instance.installPath!)), false)
  }
})

it('rejects a bundle whose world Mod configuration disagrees with its migration metadata', async () => {
  const source = sourceCluster()
  for (const world of worlds.filter(world => world.enabled)) fs.writeFileSync(path.join(source, world.directory, 'modoverrides.lua'), '-- header comment\nreturn {["workshop-123"]={enabled=true,configuration_options={option="kept"}}}')
  const inspected = await inspectMigrationContents([{ workshopId: '123', name: 'test', enabled: true, loadOrder: 0, configurationOptions: { option: 'kept' }, dependencyIds: [], content: null, version: null, localUpdatedAt: null }], false, async () => null)
  const archive = path.join(root, `bundle-${seq++}.tar.gz`)
  await writeMigrationBundle({ clusterPath: source, archivePath: archive, inspected, includeMods: false, reportText: 'test' })
  const extracted = path.join(root, `extract-${seq++}`); await extractArchive(archive, extracted)
  const cluster = path.join(extracted, 'Cluster_7')
  for (const world of worlds.filter(world => world.enabled)) fs.writeFileSync(path.join(cluster, world.directory, 'modoverrides.lua'), 'return {["workshop-123"]={enabled=true,configuration_options={option="changed"}}}')
  await assert.rejects(readMigrationBundle(cluster), /迁移元数据与世界 Mod 配置不一致/)
})

it('compares enabled world Mods independently of order and restores the primary load order', () => {
  const source = sourceCluster()
  const entry = (id: string) => '["workshop-' + id + '"]={enabled=true}'
  for (const world of worlds.filter(world => world.enabled)) {
    const ids = world.role === 'master' ? ['9', '2'] : ['2', '9']
    fs.writeFileSync(path.join(source, world.directory, 'modoverrides.lua'), 'return {' + ids.map(entry).join(',') + '}')
  }
  assert.deepEqual(readArchiveMods(source).map(mod => mod.workshopId), ['9', '2'])
})
