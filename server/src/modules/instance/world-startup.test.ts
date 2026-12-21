import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { before, after, it, type TestContext } from 'node:test'
import Fastify from 'fastify'
import DockerClient from 'dockerode'
import type { ContainerInspect, ContainerRef, ContainerRuntime, ShardContainerSpec } from '../../infra/container/types'
import { buildShardContainerName } from '../../infra/container/naming'
import { getContainerRuntime } from '../../infra/container'
import { protectInstanceMemory, startInstanceContainer, stopInstanceContainer, recoverInstanceStartup } from './container-lifecycle'
import { reconcileManagedWorldRuntime } from './world-runtime-reconciliation'
import { emptyResourceSnapshot } from '../../infra/container/dst-container-resources'
import { buildHostResourceSnapshot } from '../../infra/container/memory-budget'
import { closeDatabase, createGameInstance, deleteGameInstanceById, getGameInstanceById, initDatabase } from '../../shared/db'
import { instanceStartupSnapshotSchema } from '../../../../shared/contracts/instance-resources'
import { resolveClusterRoot } from '../../infra/game-adapter/dst/shard-layout'
import { WORLD_MANIFEST_FILE } from '../../infra/game-adapter/dst/world-registry'
import type { WorldDefinition } from '../../../../shared/contracts/world'
import { cancelStartupTask, createStartupTask, currentStartupTask, persistStartupTask, releaseStartupTask, suspendStartupTasks, waitForStartupTask } from './startup-state'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { ensureDstCavesShardConfig, ensureDstClusterConfig } from '../../infra/game-adapter/dst/cluster-config'
import { buildServerIni, defaultCavesServerIniFields, defaultMasterServerIniFields } from '../../infra/game-adapter/dst/server-ini'
import { inspectMemoryProtection, stopMemoryProtectionWatch } from './memory-watch'
import { cleanupWorldRuntime } from './world-runtime-cleanup'
import { runWorldStartup, type WorldStartupPlan } from './world-startup'
import { stopManagedInstanceWorlds } from './world-stop'

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-world-startup-'))
before(async () => { process.env.BSP_RUNTIME_MODE = 'native'; await initDatabase(path.join(directory, 'test.sqlite'), path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle'), { adminUsername: 'admin', adminPassword: '123456', seedDevelopmentUsers: false }) })
after(() => { closeDatabase(); fs.rmSync(directory, { recursive: true, force: true }) })

async function fixture(t: TestContext) {
  const app = Fastify()
  const id = randomUUID()
  const instance = await createGameInstance({ id, installPath: path.join(directory, id), nodeId: 'local-node', name: '多世界', gameCode: '343050', status: 'stopped' })
  let task = createStartupTask(instance.id)
  const units = new Map<string, ContainerInspect>()
  const events: string[] = []
  let sequence = 0
  const runtime = {
    createShardContainer: async (spec: ShardContainerSpec) => {
      events.push(`create:${spec.shard}`)
      const ref = { id: `unit-${instance.id}-${++sequence}`, name: spec.name, runtimeIdentity: `process-${instance.id}-${sequence}` }
      units.set(ref.name, { ...ref, running: false, restarts: 0 })
      return ref
    },
    start: async (ref: ContainerRef) => { units.get(ref.name)!.running = true },
    stop: async (ref: ContainerRef) => { events.push(`stop:${ref.name}`); units.get(ref.name)!.running = false },
    remove: async (ref: ContainerRef) => { events.push(`remove:${ref.name}`); units.delete(ref.name) },
    findByName: async (name: string) => { const unit = units.get(name); return unit && { id: unit.id, name: unit.name, runtimeIdentity: unit.runtimeIdentity } },
    inspect: async (ref: ContainerRef) => ({ ...units.get(ref.name)! }),
    async *logs() {},
    resourceSnapshot: async (ref: ContainerRef) => ({ ...emptyResourceSnapshot(), runtimeIdentity: units.get(ref.name)?.runtimeIdentity ?? null,
      memoryCurrentMb: 128, memoryPeakMb: 160, oomKillCount: 0, restarts: 0 }),
    hostResources: async () => buildHostResourceSnapshot({ source: 'unknown' }),
    removeShardNetwork: async () => { events.push('remove-network') },
  } as unknown as ContainerRuntime & Required<Pick<ContainerRuntime, 'resourceSnapshot' | 'hostResources'>>
  const worlds: WorldDefinition[] = [
    { id: 'master', directory: 'Master', displayName: '主世界', role: 'master', kind: 'surface', enabled: true },
    { id: 'caves', directory: 'Caves', displayName: '洞穴', role: 'secondary', kind: 'caves', enabled: true },
    { id: 'world-forest', directory: 'Forest', displayName: '第二地上', role: 'secondary', kind: 'surface', enabled: true },
    { id: 'world-disabled', directory: 'Unused', displayName: '停用世界', role: 'secondary', kind: 'caves', enabled: false },
  ]
  const plans: WorldStartupPlan[] = worlds.map(world => ({ world, waitSec: .3, spec: world.enabled ? {
    instanceId: instance.id, shard: world.id, name: buildShardContainerName(instance.id, world.id),
    image: 'fixture', hostInstallPath: directory, cmd: ['game'], workingDir: directory,
  } : undefined }))
  const probe = t.mock.fn(async (_ref: ContainerRef, id: string, remote?: string) => {
    events.push(`probe:${id}:${remote ?? ''}`)
    return { worldReady: true, shardId: id === 'master' ? '1' : id === 'caves' ? '2' : '3', remoteConnected: remote ? true : null }
  })
  const run = (overrides: Partial<Parameters<typeof runWorldStartup>[1]> = {}) => runWorldStartup(app, {
    task, runtime, plans, modCount: 0, isCancelled: () => false, startupFailure: () => null,
    probe, pollIntervalMs: 5, ...overrides,
  })
  t.after(async () => {
    task.controller.abort(); releaseStartupTask(task)
    await app.close(); await deleteGameInstanceById(instance.id)
  })
  await persistStartupTask(task)
  const restore = async () => {
    releaseStartupTask(task)
    const snapshot = structuredClone(task.snapshot)
    snapshot.status = 'running'; snapshot.phase = 'world_loading'; snapshot.activeWorldId = 'world-forest'
    snapshot.phaseDeadlineAt = new Date(Date.now() - 1).toISOString()
    snapshot.worlds!['world-forest']!.state = 'loading'
    snapshot.worlds!['world-forest']!.deadlineAt = snapshot.phaseDeadlineAt
    task = createStartupTask(instance.id, snapshot)
    await persistStartupTask(task)
    return task
  }
  return { app, instance, task, runtime, plans, events, units, probe, run, restore }
}

function bindRuntime(t: TestContext, f: Awaited<ReturnType<typeof fixture>>) {
  const runtime = getContainerRuntime() as typeof f.runtime & Required<Pick<ContainerRuntime, 'emergencyRemove'>>
  for (const method of ['createShardContainer', 'start', 'stop', 'remove', 'inspect', 'findByName', 'removeShardNetwork', 'resourceSnapshot', 'hostResources'] as const) {
    t.mock.method(runtime, method, f.runtime[method]!.bind(f.runtime))
  }
  t.mock.method(runtime, 'ensureShardNetwork', async () => 'fixture-network')
  t.mock.method(runtime, 'emergencyRemove', f.runtime.remove.bind(f.runtime))
  t.mock.method(runtime, 'logs', async function* () {})
  t.mock.method(runtime, 'execStdin', async (ref: ContainerRef, command: string) => {
    const token = /BSPSTART:([a-f0-9-]{36})\|/.exec(command)![1]
    const id = ref.name.endsWith('-world-forest') ? 'world-forest' : ref.name.endsWith('-caves') ? 'caves' : 'master'
    instanceConsoleLogStore.appendWorldLine(f.instance.id, `BSPSTART:${token}|1|${id === 'master' ? '1' : id === 'caves' ? '2' : '3'}|1`, id)
    return { exitCode: 0, output: '' }
  })
  return runtime
}

async function prepareDisk(f: Awaited<ReturnType<typeof fixture>>) {
  const installPath = path.join(directory, f.instance.id)
  ensureDstClusterConfig(installPath, { gamePort: 19001 })
  ensureDstCavesShardConfig(installPath, 19001)
  const root = resolveClusterRoot(installPath)
  const clusterIni = path.join(root, 'cluster.ini')
  fs.writeFileSync(clusterIni, fs.readFileSync(clusterIni, 'utf8').replace('shard_enabled = false', 'shard_enabled = true').replace('offline_cluster = true', 'offline_cluster = false'))
  fs.writeFileSync(path.join(root, 'Caves', 'server.ini'), buildServerIni(defaultCavesServerIniFields(defaultMasterServerIniFields(19001)), '[SHARD]\nid = 2\n'))
  fs.mkdirSync(path.join(root, 'Forest'), { recursive: true })
  fs.writeFileSync(path.join(root, 'Forest', 'server.ini'), buildServerIni(defaultCavesServerIniFields(defaultMasterServerIniFields(19006)), '[SHARD]\nid = 3\n'))
  fs.writeFileSync(path.join(root, 'Forest', 'worldgenoverride.lua'), 'return { preset = "SURVIVAL_TOGETHER" }')
  const worlds = f.plans.filter(plan => plan.world.enabled).map(plan => ({ ...plan.world, resources: { readyWaitSec: 1 } }))
  fs.writeFileSync(path.join(root, WORLD_MANIFEST_FILE), JSON.stringify({ version: 1, worlds }))
  fs.mkdirSync(path.join(installPath, 'bin64'))
  fs.writeFileSync(path.join(installPath, 'bin64', 'dontstarve_dedicated_server_nullrenderer_x64'), 'fixture-binary')
  return (await getGameInstanceById(f.instance.id))!
}

it('runs the public start queue against one installed game and syncs all three world Mod files', async t => {
  const f = await fixture(t)
  bindRuntime(t, f)
  const instance = await prepareDisk(f)
  releaseStartupTask(f.task)
  const accepted = await startInstanceContainer(f.app, { instanceId: instance.id, gameCode: instance.gameCode,
    installPath: instance.installPath!, instanceName: instance.name, gamePort: instance.gamePort, source: 'manual' })
  assert.ok(accepted.ok)
  const task = currentStartupTask(instance.id)!
  t.after(() => releaseStartupTask(task))
  const report = await waitForStartupTask(instance.id, accepted.taskId)
  assert.equal(report.status, 'success', JSON.stringify(report.diagnosis))
  assert.deepEqual(f.events.filter(event => event.startsWith('create:')), ['create:master', 'create:caves', 'create:world-forest'])
  for (const folder of ['Master', 'Caves', 'Forest']) assert.ok(fs.existsSync(path.join(resolveClusterRoot(instance.installPath!), folder, 'modoverrides.lua')))
  assert.equal(fs.existsSync(path.join(instance.installPath!, 'Forest', 'bin64')), false)
  const partial = await startInstanceContainer(f.app, { instanceId: instance.id, gameCode: instance.gameCode,
    installPath: instance.installPath!, instanceName: instance.name, gamePort: null, source: 'manual', target: 'caves' })
  assert.equal(partial.ok, false)
  assert.ok(!partial.ok && partial.message.includes('全部世界'))
})

it('rejects an offline cluster port DST would silently replace before starting a world', async t => {
  const f = await fixture(t)
  bindRuntime(t, f)
  const instance = await prepareDisk(f)
  const clusterIni = path.join(resolveClusterRoot(instance.installPath!), 'cluster.ini')
  fs.writeFileSync(clusterIni, fs.readFileSync(clusterIni, 'utf8').replace('offline_cluster = false', 'offline_cluster = true'))
  releaseStartupTask(f.task)
  const accepted = await startInstanceContainer(f.app, { instanceId: instance.id, gameCode: instance.gameCode,
    installPath: instance.installPath!, instanceName: instance.name, gamePort: instance.gamePort, source: 'manual' })
  assert.ok(accepted.ok)
  const report = await waitForStartupTask(instance.id, accepted.taskId)
  assert.equal(report.status, 'failed')
  assert.match(report.diagnosis?.message ?? '', /10998–11018/)
  assert.equal(f.events.some(event => event.startsWith('create:')), false)
})

it('public recovery preserves the expired third-world deadline and healthy earlier worlds', async t => {
  const f = await fixture(t)
  bindRuntime(t, f)
  await prepareDisk(f)
  await f.run()
  const restored = await f.restore()
  delete restored.snapshot.worlds!['world-disabled']
  await persistStartupTask(restored)
  releaseStartupTask(restored)
  const instance = (await getGameInstanceById(f.instance.id))!
  await recoverInstanceStartup(f.app, instance)
  const recovering = currentStartupTask(instance.id)!
  t.after(() => releaseStartupTask(recovering))
  const report = await waitForStartupTask(instance.id, recovering.snapshot.taskId)
  assert.equal(report.status, 'failed')
  assert.equal(report.worlds!['world-forest']!.state, 'failed')
  assert.equal(f.units.size, 2)
  assert.equal(f.events.filter(event => event.startsWith('create:')).length, 3)
})

it('prepares Docker image, shared bind and one interconnect network for all world specifications', async t => {
  const f = await fixture(t)
  const runtime = bindRuntime(t, f)
  const instance = await prepareDisk(f)
  releaseStartupTask(f.task)
  process.env.BSP_RUNTIME_MODE = 'docker'
  t.after(() => { process.env.BSP_RUNTIME_MODE = 'native' })
  t.mock.method(DockerClient.prototype, 'getImage', () => ({ inspect: async () => ({ Id: 'fixture-image' }) }) as unknown as ReturnType<DockerClient['getImage']>)
  const specs: ShardContainerSpec[] = []
  t.mock.method(runtime, 'createShardContainer', async (spec: ShardContainerSpec) => { specs.push(spec); return f.runtime.createShardContainer(spec) })
  const accepted = await startInstanceContainer(f.app, { instanceId: instance.id, gameCode: instance.gameCode,
    installPath: instance.installPath!, instanceName: instance.name, gamePort: instance.gamePort, source: 'manual' })
  assert.ok(accepted.ok)
  const task = currentStartupTask(instance.id)!
  t.after(() => releaseStartupTask(task))
  const report = await waitForStartupTask(instance.id, accepted.taskId)
  assert.equal(report.status, 'success', JSON.stringify(report.diagnosis))
  assert.equal(specs.length, 3)
  for (const spec of specs) {
    assert.equal(spec.hostInstallPath, instance.installPath)
    assert.equal(spec.containerGameRoot, '/game')
    assert.deepEqual(spec.hostBinds, [`${instance.installPath}:/game`])
    assert.equal(spec.networkName, 'fixture-network')
  }
  assert.ok(fs.readFileSync(path.join(resolveClusterRoot(instance.installPath!), 'cluster.ini'), 'utf8').includes(buildShardContainerName(instance.id, 'master')))
})

it('suspends an in-flight multi-world monitor without removing its processes or resetting its deadline', async t => {
  const f = await fixture(t)
  let suspended = false
  await f.run({ probe: async () => {
    if (!suspended) { suspended = true; await suspendStartupTasks() }
    return null
  } })
  assert.equal(f.task.snapshot.status, 'running')
  assert.equal(f.units.size, 1)
  assert.ok(f.task.snapshot.worlds!.master!.deadlineAt)
  assert.equal(f.events.some(event => event.startsWith('remove:')), false)
})

it('preserves the original recovery checkpoint when runtime inspection is temporarily unavailable', async t => {
  const f = await fixture(t)
  const runtime = bindRuntime(t, f)
  await prepareDisk(f)
  await f.run()
  const restored = await f.restore()
  delete restored.snapshot.worlds!['world-disabled']
  const deadline = new Date(Date.now() + 30_000).toISOString()
  restored.snapshot.phaseDeadlineAt = deadline
  restored.snapshot.worlds!['world-forest']!.deadlineAt = deadline
  await persistStartupTask(restored)
  releaseStartupTask(restored)
  t.mock.method(runtime, 'inspect', async () => { throw new Error('temporary runtime outage') })
  await recoverInstanceStartup(f.app, (await getGameInstanceById(f.instance.id))!)
  for (let i = 0; i < 100 && currentStartupTask(f.instance.id); i++) await delay(5)
  assert.equal(currentStartupTask(f.instance.id), undefined)
  const report = (await getGameInstanceById(f.instance.id))!.lastStartupReport!
  assert.equal(report.taskId, restored.snapshot.taskId)
  assert.equal(report.status, 'running')
  assert.equal(report.phaseDeadlineAt, deadline)
  assert.equal(f.units.size, 3)
})

it('does not turn unknown third-world runtime probes into exit or cleanup decisions', async t => {
  const f = await fixture(t)
  const runtime = bindRuntime(t, f)
  await f.run()
  const inspect = f.runtime.inspect.bind(f.runtime)
  t.mock.method(runtime, 'inspect', async (ref: ContainerRef) => ref.name.endsWith('-world-forest') ? { ...ref, running: false, probeFailed: true } : inspect(ref))
  assert.equal(await reconcileManagedWorldRuntime(f.app, (await getGameInstanceById(f.instance.id))!), null)
  assert.equal(f.units.size, 3)
  assert.equal((await getGameInstanceById(f.instance.id))!.lastStartupReport?.worlds!['world-forest']!.state, 'ready')
})

it('protects the third world through the public memory guard and leaves its siblings running', async t => {
  const f = await fixture(t)
  bindRuntime(t, f)
  await f.run()
  const row = (await getGameInstanceById(f.instance.id))!
  await protectInstanceMemory(f.app, row, { code: 'oom', message: '第二地上 OOM', master: null, caves: null, host: null,
    worlds: { 'world-forest': f.task.snapshot.worlds!['world-forest']!.resources ?? null } }, undefined, { worldId: 'world-forest' })
  const saved = (await getGameInstanceById(row.id))!
  assert.equal(saved.status, 'running')
  assert.equal(saved.lastStartupReport?.status, 'failed')
  assert.equal(saved.lastStartupReport?.worlds!['world-forest']!.protectionStop?.cleanupCompleted, true)
  assert.equal(f.units.size, 2)
  await protectInstanceMemory(f.app, saved, { code: 'host_memory_pressure', message: '宿主压力', master: null, caves: null, host: null })
  assert.equal(f.units.size, 0, '已有从世界保护锁不能阻止整实例保护')
  assert.equal((await getGameInstanceById(row.id))!.runtimeFailureKind, 'memory_protection')
})

it('a world named instance is isolated without treating its ID as the whole-instance scope', async t => {
  const f = await fixture(t)
  bindRuntime(t, f)
  f.plans[2]!.world.id = 'instance'
  f.plans[2]!.spec!.shard = 'instance'
  f.plans[2]!.spec!.name = buildShardContainerName(f.instance.id, 'instance')
  await f.run()
  await protectInstanceMemory(f.app, (await getGameInstanceById(f.instance.id))!, { code: 'oom', message: '实例名边界', master: null, caves: null, host: null }, undefined, { worldId: 'instance' })
  assert.equal(f.units.size, 2)
  assert.equal(f.task.snapshot.worlds!.instance!.protectionStop?.cleanupCompleted, true)
  assert.equal(f.task.snapshot.worlds!.master!.state, 'ready')
})

it('cleans a world created after scoped memory protection invalidates the startup', async t => {
  const f = await fixture(t)
  bindRuntime(t, f)
  const create = f.runtime.createShardContainer.bind(f.runtime)
  let protectedStop = false
  t.mock.method(f.runtime, 'createShardContainer', async (spec: ShardContainerSpec) => {
    if (spec.shard === 'world-forest') {
      await protectInstanceMemory(f.app, (await getGameInstanceById(f.instance.id))!, { code: 'shard_memory_pressure', message: '本轮保护', master: null, caves: null, host: null }, undefined, { worldId: 'world-forest' })
      protectedStop = true
    }
    return create(spec)
  })
  await f.run({ isCancelled: () => protectedStop })
  assert.equal(f.units.size, 2)
  assert.equal(f.task.snapshot.status, 'failed')
  assert.equal(f.task.snapshot.worlds!['world-forest']!.cleanupCompleted, true)
  assert.equal(f.task.snapshot.worlds!['world-forest']!.creationPending, false)
})

it('includes third-world OOM evidence in the periodic memory watch', async t => {
  const f = await fixture(t)
  const runtime = bindRuntime(t, f)
  await f.run()
  const original = f.runtime.resourceSnapshot.bind(f.runtime)
  t.mock.method(runtime, 'resourceSnapshot', async (ref: ContainerRef) => ({ ...await original(ref), oomKillCount: ref.name.endsWith('-world-forest') ? 1 : 0 }))
  t.after(stopMemoryProtectionWatch)
  await inspectMemoryProtection(f.app)
  assert.equal(f.units.size, 2)
  assert.ok((await getGameInstanceById(f.instance.id))!.lastStartupReport?.worlds!['world-forest']!.protectionStop)
})

it('isolates an exited third world and stops all dependents after the primary exits', async t => {
  const f = await fixture(t)
  bindRuntime(t, f)
  await f.run()
  f.units.get(buildShardContainerName(f.instance.id, 'world-forest'))!.running = false
  assert.equal(await reconcileManagedWorldRuntime(f.app, (await getGameInstanceById(f.instance.id))!), true)
  assert.equal(f.units.size, 2)
  let row = (await getGameInstanceById(f.instance.id))!
  assert.equal(row.status, 'running')
  assert.equal(row.lastStartupReport?.worlds!['world-forest']!.state, 'failed')
  f.units.get(buildShardContainerName(f.instance.id, 'master'))!.running = false
  assert.equal(await reconcileManagedWorldRuntime(f.app, row), true)
  assert.equal(f.units.size, 0)
  row = (await getGameInstanceById(f.instance.id))!
  assert.equal(row.status, 'error')
  assert.equal(row.lastStartupReport?.worlds?.master?.state, 'failed')
  assert.equal(row.lastStartupReport?.worlds?.caves?.runtimeRef, undefined)
})

it('starts three worlds sequentially, checks each actual shard connection and persists all checkpoints', async t => {
  const f = await fixture(t)
  await f.run({ onStarted: world => {
    if (world.role === 'secondary') assert.equal(f.task.snapshot.worlds!.master!.state, 'ready')
    assert.notEqual(f.task.snapshot.status, 'success')
  } })
  assert.equal(f.task.snapshot.status, 'success')
  assert.deepEqual(f.events.filter(event => event.startsWith('create:')), ['create:master', 'create:caves', 'create:world-forest'])
  assert.ok(f.events.indexOf('probe:master:2') < f.events.indexOf('create:world-forest'))
  assert.ok(f.events.includes('probe:master:3'))
  assert.equal(f.task.snapshot.worlds!['world-disabled']!.state, 'disabled')
  assert.equal(f.task.snapshot.caves, f.task.snapshot.worlds!.caves)
  const saved = (await getGameInstanceById(f.instance.id))!.lastStartupReport!
  assert.equal(instanceStartupSnapshotSchema.safeParse(saved).success, true)
  assert.equal(saved.worlds!['world-forest']!.state, 'ready')
  assert.ok(saved.worlds!['world-forest']!.runtimeRef)
})

it('treats an unavailable initial runtime probe as unknown and lets the common monitor confirm readiness', async t => {
  const f = await fixture(t)
  const inspect = f.runtime.inspect.bind(f.runtime)
  let first = true
  t.mock.method(f.runtime, 'inspect', async (ref: ContainerRef) => {
    if (first) { first = false; throw new Error('temporary probe failure') }
    return inspect(ref)
  })
  await f.run()
  assert.equal(f.task.snapshot.status, 'success')
  assert.equal(f.units.size, 3)
  assert.equal(f.events.some(event => event.startsWith('remove:')), false)
})

it('keeps the primary and earlier healthy worlds when a later secondary cannot connect', async t => {
  const f = await fixture(t)
  await f.run({ probe: async (_ref, id, remote) => ({ worldReady: true, shardId: id === 'master' ? '1' : id === 'caves' ? '2' : '3', remoteConnected: remote ? remote !== '3' : null }) })
  assert.equal(f.task.snapshot.status, 'failed')
  assert.equal(f.task.snapshot.worlds!['world-forest']!.state, 'failed')
  assert.match(f.task.snapshot.worlds!['world-forest']!.diagnosis!.message, /第二地上/)
  assert.equal(f.task.snapshot.master.state, 'ready')
  assert.equal(f.task.snapshot.caves.state, 'ready')
  assert.equal(f.units.size, 2)
})

const lobbyCollision = '[00:00:21]: [Error] Master Server Broadcast Error: E_ROWID_EXIST'
const lobbyRegistered = '[00:00:40]: Server registered via geo DNS in ap-east-1'

it('reports repeated public lobby failures for the active world and keeps them in its timeout', async t => {
  const f = await fixture(t)
  t.mock.method(f.runtime, 'logs', async function* (ref: ContainerRef, opts: { since: number }) {
    assert.ok(ref.name.endsWith('-master'))
    assert.equal(opts.since, Math.floor(Date.parse(f.task.snapshot.worlds!.master!.startedAt!) / 1000))
    yield { stream: 'stdout', text: lobbyCollision }
    yield { stream: 'stdout', text: lobbyCollision }
  })
  await f.run({ publicLobby: true, lobbyRetryGraceSec: 0, probe: async (ref, id, remote) => remote === '3'
    ? { worldReady: true, shardId: '1', remoteConnected: false }
    : f.probe(ref, id, remote) })
  assert.equal(f.task.snapshot.diagnosis?.code, 'shard_connect_timeout')
  assert.match(f.task.snapshot.diagnosis?.message ?? '', /第二地上.*Klei.*E_ROWID_EXIST.*令牌或端口/)
  assert.equal(f.task.snapshot.worlds!.master!.state, 'ready')
  assert.equal(f.units.size, 2)
})

it('clears the lobby diagnostic on registration recovery while continuing to verify the remote world', async t => {
  const f = await fixture(t)
  let polls = 0
  t.mock.method(f.runtime, 'logs', async function* () {
    yield { stream: 'stdout', text: lobbyCollision }
    yield { stream: 'stdout', text: lobbyCollision }
    if (polls > 1) yield { stream: 'stdout', text: lobbyRegistered }
  })
  await f.run({ publicLobby: true, probe: async (ref, id, remote) => {
    if (remote !== '3') return f.probe(ref, id, remote)
    polls += 1
    if (polls === 2) assert.equal(f.task.snapshot.diagnosis?.code, 'shard_lobby_registration_retry')
    if (polls === 3) assert.equal(f.task.snapshot.diagnosis, null)
    return { worldReady: true, shardId: '1', remoteConnected: polls >= 3 }
  } })
  assert.equal(f.task.snapshot.status, 'success')
  assert.equal(f.task.snapshot.diagnosis, null)
})

it('reports an unavailable primary connection probe separately from an explicit non-connection', async t => {
  const f = await fixture(t)
  let observedConnecting = false
  await f.run({ probe: async (ref, id, remote) => {
    if (remote === '3') {
      if (f.task.snapshot.phase === 'connecting') {
        observedConnecting = true
        assert.equal(f.task.snapshot.diagnosis, null)
      }
      return null
    }
    return f.probe(ref, id, remote)
  } })
  assert.equal(observedConnecting, true)
  assert.equal(f.task.snapshot.diagnosis?.code, 'probe_unavailable')
  assert.match(f.task.snapshot.diagnosis?.message ?? '', /第二地上已加载.*确认主世界的连接状态/)
  assert.equal(f.task.snapshot.worlds!['world-forest']?.masterConfirmation, 'unknown')
  assert.equal(f.units.size, 2)
})

it('preserves a lobby diagnosis when recovering a connection whose original deadline has expired', async t => {
  const f = await fixture(t)
  await f.run()
  const task = await f.restore()
  task.snapshot.phase = 'connecting'
  task.snapshot.diagnosis = { code: 'shard_lobby_registration_retry', message: 'registration retry' }
  task.snapshot.worlds!['world-forest']!.masterConfirmation = 'missing'
  await persistStartupTask(task)
  await f.run({ publicLobby: true })
  assert.equal(task.snapshot.diagnosis?.code, 'shard_connect_timeout')
  assert.match(task.snapshot.diagnosis?.message ?? '', /E_ROWID_EXIST/)
  assert.equal(f.units.size, 2)
})

it('cleans all already-started dependent worlds when the primary fails during the third world load', async t => {
  const f = await fixture(t)
  const inspect = f.runtime.inspect.bind(f.runtime)
  t.mock.method(f.runtime, 'inspect', async (ref: ContainerRef) => {
    if (f.events.includes('create:world-forest') && ref.name.endsWith('-master')) f.units.get(ref.name)!.running = false
    return inspect(ref)
  })
  await f.run()
  assert.equal(f.task.snapshot.status, 'failed')
  assert.equal(f.task.snapshot.master.state, 'failed')
  assert.equal(f.task.snapshot.caves.state, 'stopped')
  assert.equal(f.units.size, 0)
  assert.ok(f.events.filter(event => event.startsWith('remove:')).at(-1)!.endsWith('-master'))
})

it('cancels midway without starting later worlds and cleans the resources from this task', async t => {
  const f = await fixture(t)
  await f.run({ probe: async (...args) => {
    if (args[1] === 'caves') cancelStartupTask(f.instance.id)
    return f.probe(args[0], args[1], args[2])
  } })
  assert.equal(f.task.snapshot.status, 'cancelled')
  assert.equal(f.events.includes('create:world-forest'), false)
  assert.equal(f.units.size, 0)
  assert.equal(f.task.snapshot.worlds!['world-forest']!.state, 'stopped')
})

it('resumes a late world using its original deadline instead of granting another full budget', async t => {
  const f = await fixture(t)
  await f.run()
  const task = await f.restore()
  const started = Date.now()
  await f.run()
  assert.equal(task.snapshot.status, 'failed')
  assert.ok(Date.now() - started < 200)
  assert.equal(task.snapshot.master.state, 'ready')
  assert.equal(task.snapshot.caves.state, 'ready')
  assert.equal(f.units.size, 2)
  assert.equal(f.events.filter(event => event === 'create:world-forest').length, 1)
})

it('refuses to delete a same-named replacement process that appears during cleanup', async t => {
  const f = await fixture(t)
  const spec = f.plans[0]!.spec!
  const ref = await f.runtime.createShardContainer(spec)
  await f.runtime.start(ref)
  t.mock.method(f.runtime, 'stop', async () => {
    f.units.set(ref.name, { id: ref.id, name: ref.name, runtimeIdentity: 'replacement', running: true })
  })
  assert.equal(await cleanupWorldRuntime(f.runtime, ref), false)
  assert.equal(f.units.get(ref.name)!.runtimeIdentity, 'replacement')
  assert.equal(f.events.some(event => event.startsWith('remove:')), false)
})

it('can remove an inactive unit whose runtime cleared its activation identity on stop', async t => {
  const f = await fixture(t)
  const ref = await f.runtime.createShardContainer(f.plans[0]!.spec!)
  await f.runtime.start(ref)
  t.mock.method(f.runtime, 'stop', async () => {
    const unit = f.units.get(ref.name)!
    unit.running = false; delete unit.runtimeIdentity
  })
  assert.equal(await cleanupWorldRuntime(f.runtime, ref), true)
  assert.equal(f.units.size, 0)
})

it('cleans a late create result and cannot overwrite a replacement startup task after cancellation', async t => {
  const f = await fixture(t)
  let created!: () => void; let release!: () => void
  const creating = new Promise<void>(resolve => { created = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const create = f.runtime.createShardContainer.bind(f.runtime)
  t.mock.method(f.runtime, 'createShardContainer', async (spec: ShardContainerSpec) => {
    if (spec.shard === 'caves') { created(); await gate }
    return create(spec)
  })
  const running = f.run()
  await creating
  cancelStartupTask(f.instance.id)
  await assert.rejects(stopManagedInstanceWorlds(f.instance, f.runtime, () => false), /清理未完成/)
  assert.equal(f.task.snapshot.worlds!.caves!.creationPending, true)
  const replacement = createStartupTask(f.instance.id)
  t.after(() => releaseStartupTask(replacement))
  await persistStartupTask(replacement)
  release()
  await running
  assert.equal(f.units.size, 0)
  assert.equal(f.events.includes('create:world-forest'), false)
  const current = (await getGameInstanceById(f.instance.id))!.lastStartupReport!
  assert.equal(current.taskId, replacement.snapshot.taskId)
  assert.equal(current.status, 'queued')
})

it('records a third-world OOM and isolates that world without stopping its healthy siblings', async t => {
  const f = await fixture(t)
  const resources = f.runtime.resourceSnapshot!.bind(f.runtime)
  let samples = 0
  t.mock.method(f.runtime, 'resourceSnapshot', async (ref: ContainerRef) => ({ ...await resources(ref),
    oomKillCount: ref.name.endsWith('-world-forest') && ++samples > 1 ? 1 : 0 }))
  await f.run({ probe: async (ref, id, remote) => id === 'world-forest'
    ? { worldReady: false, shardId: '3', remoteConnected: null } : f.probe(ref, id, remote) })
  const failed = f.task.snapshot.worlds!['world-forest']!
  assert.equal(f.task.snapshot.status, 'failed')
  assert.equal(failed.diagnosis!.code, 'oom')
  assert.equal(failed.resourceDeltas!.oomKillCount, 1)
  assert.equal(failed.cleanupCompleted, true)
  assert.equal(f.task.snapshot.master.state, 'ready')
  assert.equal(f.task.snapshot.caves.state, 'ready')
  assert.equal(f.units.size, 2)
})

it('stops every managed world before removing its network and marks the instance stopped', async t => {
  const f = await fixture(t)
  await f.run()
  assert.equal(await stopManagedInstanceWorlds(f.instance, f.runtime, () => false), true)
  assert.equal(f.units.size, 0)
  const removals = f.events.filter(event => event.startsWith('remove:'))
  assert.equal(removals.length, 3)
  assert.ok(removals.at(-1)!.endsWith('-master'))
  assert.equal(f.events.at(-1), 'remove-network')
  assert.equal((await getGameInstanceById(f.instance.id))!.status, 'stopped')
  assert.ok(Object.values(f.task.snapshot.worlds!).every(world => world.cleanupCompleted))
})

it('keeps failed cleanup identities for a retry and never reports a partial stop as complete', async t => {
  const f = await fixture(t)
  await f.run()
  const remove = f.runtime.remove.bind(f.runtime)
  const failing = t.mock.method(f.runtime, 'remove', async (ref: ContainerRef) => {
    if (ref.name.endsWith('-world-forest')) throw new Error('runtime unavailable')
    return remove(ref)
  })
  await assert.rejects(stopManagedInstanceWorlds(f.instance, f.runtime, () => false), /清理未完成/)
  assert.equal((await getGameInstanceById(f.instance.id))!.status, 'error')
  assert.equal(f.task.snapshot.worlds!['world-forest']!.cleanupCompleted, false)
  assert.ok(f.task.snapshot.worlds!['world-forest']!.runtimeRef)
  assert.equal(f.events.includes('remove-network'), false)
  failing.mock.restore()
  assert.equal(await stopManagedInstanceWorlds(f.instance, f.runtime, () => false), true)
  assert.equal(f.units.size, 0)
})

it('routes the existing instance stop entry through cleanup for all persisted worlds', async t => {
  const f = await fixture(t)
  await f.run()
  const runtime = getContainerRuntime()
  t.mock.method(runtime, 'findByName', f.runtime.findByName.bind(f.runtime))
  t.mock.method(runtime, 'inspect', f.runtime.inspect.bind(f.runtime))
  t.mock.method(runtime, 'stop', f.runtime.stop.bind(f.runtime))
  t.mock.method(runtime, 'remove', f.runtime.remove.bind(f.runtime))
  t.mock.method(runtime, 'removeShardNetwork', f.runtime.removeShardNetwork.bind(f.runtime))
  assert.equal(await stopInstanceContainer(f.instance.id), true)
  assert.equal(f.units.size, 0)
  assert.equal((await getGameInstanceById(f.instance.id))!.status, 'stopped')
})

it('多世界主世界就绪后，旧登录日志不会打断后续世界加载', async t => {
  const f = await fixture(t)
  const oldStartupFailure = t.mock.fn((worldId: string) => worldId === 'master'
    && f.task.snapshot.worlds?.['caves']?.state === 'loading'
    ? { code: 'KLEI_LOGIN_NETWORK_FAILURE', message: '主世界的旧登录失败', evidenceVersion: 2 } as const
    : null)
  await f.run({ startupFailure: oldStartupFailure, runtimeFatalFailure: () => null })
  assert.equal(f.task.snapshot.status, 'success')
  assert.equal(f.task.snapshot.worlds?.['world-forest']?.state, 'ready')
  assert.equal(f.events.some(event => event.startsWith('create:')), true)
})

it('多世界等待后续世界时仍会采纳已就绪主世界的运行期 Lua 故障', async t => {
  const f = await fixture(t)
  await f.run({
    startupFailure: () => null,
    runtimeFatalFailure: worldId => worldId === 'master'
      && f.task.snapshot.worlds?.['caves']?.state === 'loading'
      ? { code: 'lua_error', message: '主世界发生运行期 Lua 错误', evidenceVersion: 2 }
      : null,
  })
  assert.equal(f.task.snapshot.status, 'failed')
  assert.equal(f.task.snapshot.diagnosis?.code, 'lua_error')
  assert.equal(f.task.snapshot.worlds?.['master']?.state, 'failed')
})

it('can stop all recorded worlds even when the on-disk world manifest is damaged', async t => {
  const f = await fixture(t)
  await f.run()
  const installPath = path.join(directory, f.instance.id)
  const root = resolveClusterRoot(installPath); fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(root, WORLD_MANIFEST_FILE), 'damaged')
  assert.equal(await stopManagedInstanceWorlds({ ...f.instance, installPath }, f.runtime, () => false), true)
  assert.equal(f.units.size, 0)
  assert.equal(fs.readFileSync(path.join(root, WORLD_MANIFEST_FILE), 'utf8'), 'damaged')
})

it('still attempts known legacy units but refuses full-stop success when no world inventory can be recovered', async t => {
  const f = await fixture(t)
  await f.run()
  releaseStartupTask(f.task)
  const installPath = path.join(directory, f.instance.id)
  const root = resolveClusterRoot(installPath); fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(root, WORLD_MANIFEST_FILE), 'damaged')
  await assert.rejects(stopManagedInstanceWorlds({ ...f.instance, installPath, lastStartupReport: null }, f.runtime, () => false), /清单不可读/)
  assert.equal(f.units.size, 1)
  assert.ok([...f.units.keys()][0]!.endsWith('-world-forest'))
  assert.equal(f.events.includes('remove-network'), false)
})
