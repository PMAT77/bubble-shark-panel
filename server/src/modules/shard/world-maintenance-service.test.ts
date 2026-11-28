import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, it, type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import type { DbBackup } from '../../shared/db'
import type { ResolvedLocalDstInstance } from '../../shared/dst/local-dst-instance'
import type { WorldMaintenancePayload } from '../../../../shared/contracts/world-maintenance'
import { beginWorldMaintenance, continueWorldMaintenance, recoverWorldMaintenance, maintenanceDependencies as deps, waitWorldMaintenanceForTest } from './world-maintenance-service'
import { maintenanceRecords, resetMaintenanceStoreForTest, generationSeedGuard } from './world-maintenance-store'
import { resolveShardSaveDir } from '../../infra/game-adapter/dst/shard-layout'
import { listShardSnapshots } from '../../infra/game-adapter/dst/world-maintenance'
import { readWorldSeeds, writeObservedWorldSeed, markObservedWorldSeedStale, readObservedWorldSeed } from '../../infra/game-adapter/dst/panel-config-meta'
import { withInstanceContentOperation } from '../../shared/instance-content/operation'
import { buildServerIni } from '../../infra/game-adapter/dst/server-ini'
import { buildWorldgenOverride } from '../../infra/game-adapter/dst/worldgen-override'
import { resolveClusterRoot } from '../../infra/game-adapter/dst/shard-layout'
import { recordMaintenanceSavePoint } from '../../infra/game-adapter/dst/maintenance-save-points'
import { managedMaintenanceOptions } from './world-maintenance-service'
import type { WorldDefinition } from '../../../../shared/contracts/world'
const masterSession = '49156F29BABC4C94'
const dirs: string[] = []
const app = Fastify()
const actor = { id: randomUUID(), account: 'maintainer' }
const oldAudit = process.env.BSP_OPERATION_AUDIT_ROOT
function fixture(t: TestContext) {
  const installPath = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-maintenance-flow-'))
  dirs.push(installPath)
  process.env.BSP_OPERATION_AUDIT_ROOT = path.join(installPath, 'audit')
  const cluster = path.join(installPath, 'klei-storage', 'DoNotStarveTogether', 'Cluster_1')
  fs.mkdirSync(cluster, { recursive: true })
  fs.writeFileSync(path.join(cluster, 'cluster.ini'), '[SHARD]\nshard_enabled = false\n[NETWORK]\noffline_cluster = true\n')
  const save = resolveShardSaveDir(installPath, 'master')
  fs.mkdirSync(path.join(save, 'session', masterSession), { recursive: true })
  fs.writeFileSync(path.join(save, 'shardindex'), `return {session_id="${masterSession}"}`)
  for (const n of [6, 7, 8]) {
    const file = path.join(save, 'session', masterSession, String(n).padStart(10, '0'))
    fs.writeFileSync(file, 'world')
    fs.writeFileSync(`${file}.meta`, `return {clock={cycles=${n === 6 ? 3 : 4}}}`)
  }
  const instance = { id: randomUUID(), name: '测试房间', installPath, status: 'running', resourceConfig: { masterMemoryMb: null, cavesMemoryMb: null, shardReadyWaitSec: 1 } } as ResolvedLocalDstInstance
  let actualSession = masterSession
  let actualSnapshot = 8
  let loadId = randomUUID()
  let saves = 0
  let sends = 0
  t.mock.method(deps, 'getInstance', async () => instance)
  t.mock.method(deps, 'inspect', async () => ({ unitExists: true, snapshot: { running: true } }))
  t.mock.method(deps, 'query', async () => ({ master: { loadId, ready: true, remoteConnected: true, sessionId: actualSession, snapshotId: actualSnapshot, seed: readWorldSeeds(installPath).master ?? '123', shardId: '1' } }))
  t.mock.method(deps, 'acknowledge', async () => 'accepted' as const)
  t.mock.method(deps, 'save', async () => { saves += 1 })
  t.mock.method(deps, 'backup', async () => ({ ok: true, backup: { id: randomUUID() } as DbBackup }))
  t.mock.method(deps, 'syncMods', async () => {})
  t.mock.method(deps, 'send', async (_id: string, command: string) => {
    sends += 1
    loadId = randomUUID()
    const target = /v.snapshot_id==(\d+)/.exec(command)
    if (target) {
      actualSnapshot = Number(target[1])
      for (const row of listShardSnapshots(installPath, 'master')) if (row.snapshotId > actualSnapshot) {
        const file = path.join(save, 'session', masterSession, String(row.snapshotId).padStart(10, '0'))
        fs.rmSync(file); fs.rmSync(`${file}.meta`)
      }
    }
    else {
      actualSession = '1111111111111111'
      fs.writeFileSync(path.join(save, 'shardindex'), `return {session_id="${actualSession}"}`)
    }
    return { ok: true }
  })
  const payload = (action: 'rollback' | 'reset' | 'save' = 'rollback'): WorldMaintenancePayload => action === 'rollback'
    ? { instanceId: instance.id, requestId: randomUUID(), action, sessionId: masterSession, snapshotId: 6, backupBefore: true }
    : action === 'reset' ? { instanceId: instance.id, requestId: randomUUID(), action, confirmName: instance.name, backupBefore: true }
      : { instanceId: instance.id, requestId: randomUUID(), action, backupBefore: true }
  const begin = (p = payload()) => beginWorldMaintenance({ app, instance, actor, payload: p })
  const record = () => maintenanceRecords(installPath).at(-1)!
  return { instance, begin, payload, record, save, counts: () => ({ saves, sends }), setActual: (session: string, snapshot: number) => { actualSession = session; actualSnapshot = snapshot } }
}
async function waitForState(f: ReturnType<typeof fixture>, state: string) {
  for (let i = 0; i < 200; i += 1) {
    if (f.record().state === state) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail(`未到达状态 ${state}，实际 ${f.record().state}: ${f.record().message}`)
}
afterEach(() => {
  resetMaintenanceStoreForTest()
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  if (oldAudit === undefined) delete process.env.BSP_OPERATION_AUDIT_ROOT
  else process.env.BSP_OPERATION_AUDIT_ROOT = oldAudit
})

function managedFixture(t: TestContext) {
  const f = fixture(t)
  const cluster = resolveClusterRoot(f.instance.installPath)
  fs.writeFileSync(path.join(cluster, 'cluster.ini'), '[SHARD]\nshard_enabled=true\n[NETWORK]\noffline_cluster=true\n')
  const definitions: WorldDefinition[] = [
    { id: 'lobby', directory: 'Lobby', displayName: '主地上', role: 'master', kind: 'surface', enabled: true },
    { id: 'forest', directory: 'Forest', displayName: '第二地上', role: 'secondary', kind: 'surface', enabled: true },
    { id: 'under', directory: 'Under', displayName: '洞穴', role: 'secondary', kind: 'caves', enabled: true },
    { id: 'archive', directory: 'Archive', displayName: '停用世界', role: 'secondary', kind: 'caves', enabled: false },
  ]
  fs.writeFileSync(path.join(cluster, '.bsp-worlds.json'), JSON.stringify({ version: 1, worlds: definitions }))
  const targets = definitions.map((world, index) => {
    const n = 4 + index * 10
    const folder = path.join(cluster, world.directory)
    const sessionId = (index + 1).toString().repeat(16)
    const save = path.join(folder, 'save')
    const sessionDir = path.join(save, 'session', sessionId)
    fs.mkdirSync(sessionDir, { recursive: true })
    fs.writeFileSync(path.join(folder, 'server.ini'), buildServerIni({
      isMaster: world.role === 'master', shardName: world.directory, serverPort: 31000 + index * 3,
      steamAuthPort: 31001 + index * 3, steamMasterPort: 31002 + index * 3,
    }, `[SHARD]\nid = ${index + 1}\n`))
    fs.writeFileSync(path.join(folder, 'worldgenoverride.lua'), buildWorldgenOverride(world.kind === 'surface' ? 'SURVIVAL_TOGETHER' : 'DST_CAVE'))
    fs.writeFileSync(path.join(save, 'shardindex'), `return {session_id="${sessionId}"}`)
    for (const number of [n, n + 1]) {
      const file = path.join(sessionDir, String(number).padStart(10, '0'))
      fs.writeFileSync(file, 'world')
      fs.writeFileSync(`${file}.meta`, 'return {clock={cycles=8}}')
    }
    return { worldId: world.id, sessionId, snapshotId: n, save, sessionDir, world }
  })
  const active = targets.filter(item => item.world.enabled)
  const primary = active[0]!
  const point = { id: randomUUID(), savedAt: new Date().toISOString(), primaryWorldId: primary.worldId,
    worlds: active.map(({ worldId, sessionId, snapshotId }) => ({ worldId, sessionId, snapshotId })) }
  recordMaintenanceSavePoint(f.instance.installPath, point)
  const fired: { id: string, snapshot: number }[] = []
  const live = new Map(active.map((item, index) => [item.worldId, {
    loadId: randomUUID(), sessionId: item.sessionId, snapshotId: item.snapshotId + 1,
    ready: true, remoteConnected: true, seed: '123', shardId: String(index + 1),
  }]))
  t.mock.method(deps, 'queryManaged', async () => structuredClone(Object.fromEntries(live)))
  t.mock.method(deps, 'send', async (_instanceId: string, command: string, worldId: string) => {
    const target = active.find(item => item.worldId === worldId)!
    const snapshot = Number(/v.snapshot_id==(\d+)/.exec(command)?.[1])
    const latestFile = path.join(target.sessionDir, String(target.snapshotId + 1).padStart(10, '0'))
    fs.rmSync(latestFile)
    fs.rmSync(`${latestFile}.meta`)
    const world = live.get(worldId)!
    world.snapshotId = snapshot
    world.loadId = randomUUID()
    fired.push({ id: worldId, snapshot })
    return { ok: true }
  })
  const rollback = () => f.begin({ ...f.payload(), action: 'rollback', pointId: point.id, sessionId: primary.sessionId, snapshotId: primary.snapshotId })
  return { ...f, cluster, definitions, targets, active, point, rollback, fired, live }
}

it('多世界逐一回到同一记录的不同编号，主世界最后执行', async t => {
  const f = managedFixture(t)
  const op = f.rollback()
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'completed', f.record().message ?? '')
  assert.deepEqual(f.fired, [{ id: 'forest', snapshot: 14 }, { id: 'under', snapshot: 24 }, { id: 'lobby', snapshot: 4 }])
  assert.equal(op.targetPoint?.id, f.point.id)
})

it('快照到期时整组不可用，已发送部分世界的回档不会重发', async t => {
  const f = managedFixture(t)
  const missing = path.join(f.active[2]!.sessionDir, '0000000024')
  fs.rmSync(missing)
  assert.match(managedMaintenanceOptions(f.instance)!.points[0]!.unavailableReason!, /洞穴/)
  assert.throws(f.rollback, /快照已过期/)
  fs.writeFileSync(missing, 'world')
  t.mock.method(deps, 'acknowledge', async (_id: string, worldId: string) => worldId === 'under' ? 'rejected' : 'accepted')
  const op = f.rollback()
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'unknown')
  assert.deepEqual(f.fired.map(item => item.id), ['forest', 'under'])
  recoverWorldMaintenance(app, f.instance)
  assert.equal(f.fired.length, 2)
})

it('停服重置额外世界保留兄弟与停用世界的存档并核验新种子', async t => {
  const f = managedFixture(t)
  f.instance.status = 'stopped'
  t.mock.method(deps, 'assertStopped', async () => {})
  t.mock.method(deps, 'checkWorldStart', async () => undefined)
  t.mock.method(deps, 'inspect', async () => ({ unitExists: false, snapshot: null }))
  const target = f.targets[1]!
  t.mock.method(deps, 'start', async () => {
    assert.equal(fs.existsSync(target.save), false)
    for (const item of f.targets.filter(item => item !== target)) assert.equal(fs.existsSync(item.sessionDir), true)
    fs.mkdirSync(target.save)
    const newSession = 'ABCDEF0123456789'
    fs.writeFileSync(path.join(target.save, 'shardindex'), `return {session_id="${newSession}"}`)
    const world = f.live.get(target.worldId)!
    world.sessionId = newSession
    world.seed = readWorldSeeds(f.instance.installPath)[target.worldId]!
  })
  const op = f.begin({ ...f.payload('reset'), action: 'regenerate', confirmName: f.instance.name, worldId: target.worldId, worldSeed: '123456' })
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'completed', f.record().message ?? '')
  assert.equal(readObservedWorldSeed(f.instance.installPath, target.worldId)?.seed, '123456')
})

it('整房间重置的第二个目录替换失败时恢复已经移动的存档', async t => {
  const f = managedFixture(t)
  f.instance.status = 'stopped'
  t.mock.method(deps, 'assertStopped', async () => {})
  t.mock.method(deps, 'checkWorldStart', async () => undefined)
  t.mock.method(deps, 'inspect', async () => ({ unitExists: false, snapshot: null }))
  t.mock.method(deps, 'start', async () => { assert.fail('清理失败后不能启动游戏') })
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (from === f.targets[1]!.save) throw new Error('测试存档移动失败')
    rename(from, to)
  })
  const op = f.begin(f.payload('reset'))
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'failed')
  assert.match(f.record().message!, /测试存档移动失败/)
  assert.equal(f.record().commandAttempted, false)
  for (const item of f.targets) assert.equal(fs.existsSync(item.sessionDir), true)
})
it('回档前备份不新增保存点，回到确认的编号和天数', async (t) => {
  const f = fixture(t)
  const op = f.begin()
  assert.equal(op.targetWorldDay, 4)
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'completed')
  assert.deepEqual(f.counts(), { saves: 0, sends: 1 })
  assert.equal(listShardSnapshots(f.instance.installPath, 'master')[0]?.snapshotId, 6)
})
it('重置与回档前的自动备份记录操作账号名', async (t) => {
  for (const action of ['rollback', 'reset'] as const) {
    const f = fixture(t)
    const backup = t.mock.method(deps, 'backup', async (_options: Parameters<typeof deps.backup>[0]) => ({ ok: true, backup: { id: randomUUID() } as DbBackup }))
    const op = f.begin(f.payload(action))
    await waitWorldMaintenanceForTest(op.id)
    assert.equal(f.record().state, 'completed')
    assert.equal(backup.mock.calls.length, 1)
    assert.equal(backup.mock.calls[0].arguments[0].createdBy, actor.account)
    assert.equal(backup.mock.calls[0].arguments[0].kind, action === 'rollback' ? 'pre_rollback' : 'pre_reset')
  }
})
it('相同请求 ID 不会重复保存或重复回档，参数变化拒绝复用', async (t) => {
  const f = fixture(t)
  const payload = f.payload('save')
  const first = f.begin(payload)
  assert.equal(f.begin(payload).id, first.id)
  await waitWorldMaintenanceForTest(first.id)
  assert.equal(f.begin(payload).id, first.id)
  assert.equal(f.counts().saves, 1)
  assert.throws(() => f.begin({ ...payload, backupBefore: false }), /请求 ID/)
})
it('列表目标已被淘汰时中止，不使用 c_rollback 的补偿规则猜测目标', (t) => {
  const f = fixture(t)
  const file = path.join(f.save, 'session', masterSession, '0000000006')
  fs.rmSync(file)
  assert.throws(() => f.begin(), /列表已过期/)
  assert.equal(f.counts().sends, 0)
})
it('备份失败暂停；再次确认跳过备份后仍执行原目标', async (t) => {
  const f = fixture(t)
  t.mock.method(deps, 'backup', async () => ({ ok: false, message: '磁盘空间不足' }))
  const op = f.begin()
  await waitForState(f, 'awaiting_confirmation')
  assert.equal(f.counts().sends, 0)
  continueWorldMaintenance(f.instance, f.record(), true)
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'completed')
  assert.equal(f.record().backupSkipped, true)
  assert.equal(f.counts().saves, 0)
})
it('跳过备份不能绕过目标消失；取消不发送危险命令', async (t) => {
  const f = fixture(t)
  t.mock.method(deps, 'backup', async () => ({ ok: false, message: '归档失败' }))
  const op = f.begin()
  await waitForState(f, 'awaiting_confirmation')
  fs.rmSync(path.join(f.save, 'session', masterSession, '0000000006'))
  continueWorldMaintenance(f.instance, f.record(), true)
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'failed')
  assert.equal(f.counts().sends, 0)
})
it('确认过期后拒绝继续，用户可取消等待中的操作', async (t) => {
  const f = fixture(t)
  t.mock.method(deps, 'backup', async () => ({ ok: false, message: '归档失败' }))
  const op = f.begin()
  await waitForState(f, 'awaiting_confirmation')
  f.record().confirmationExpiresAt = new Date(Date.now() - 1).toISOString()
  assert.throws(() => continueWorldMaintenance(f.instance, f.record(), true), /失效/)
  f.record().confirmationExpiresAt = new Date(Date.now() + 1000).toISOString()
  continueWorldMaintenance(f.instance, f.record(), false)
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'cancelled')
  assert.equal(f.counts().sends, 0)
})
it('重置前保存超时不会创建备份或执行生成命令', async (t) => {
  const f = fixture(t)
  t.mock.method(deps, 'save', async () => { throw new Error('洞穴保存超时') })
  const op = f.begin(f.payload('reset'))
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'failed')
  assert.match(f.record().message!, /保存超时/)
  assert.equal(f.counts().sends, 0)
})
it('生成命令结果不确定时保留检查点，不自动重发或还原种子', async (t) => {
  const f = fixture(t)
  t.mock.method(deps, 'send', async () => ({ ok: false, message: '连接中断，结果未知' }))
  const op = f.begin({ instanceId: f.instance.id, requestId: randomUUID(), action: 'regenerate', shard: 'master', worldSeed: '42', confirmName: f.instance.name, backupBefore: true })
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'unknown')
  assert.equal(readWorldSeeds(f.instance.installPath).master, '42')
  recoverWorldMaintenance(app, f.instance)
  assert.throws(() => f.begin(f.payload('reset')), /结果未确认/)
})
it('命令发送前配置同步失败，恢复本次种子修改', async (t) => {
  const f = fixture(t)
  let count = 0
  t.mock.method(deps, 'syncMods', async () => { if (++count === 1) throw new Error('配置不可写') })
  const op = f.begin({ instanceId: f.instance.id, requestId: randomUUID(), action: 'regenerate', shard: 'master', worldSeed: '42', confirmName: f.instance.name, backupBefore: true })
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'failed')
  assert.equal(readWorldSeeds(f.instance.installPath).master, undefined)
  assert.equal(f.counts().sends, 0)
})
it('面板重启恢复检查点时只核验，不再次发送命令', async (t) => {
  const f = fixture(t)
  const op = f.begin()
  await waitWorldMaintenanceForTest(op.id)
  const record = f.record()
  record.state = 'running'; record.phase = 'executing'; record.deadlineAt = new Date(Date.now() + 1000).toISOString()
  fs.writeFileSync(path.join(f.instance.installPath, '.bsp-world-maintenance.json'), JSON.stringify([record]))
  resetMaintenanceStoreForTest()
  const before = f.counts()
  recoverWorldMaintenance(app, f.instance)
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'completed')
  assert.deepEqual(f.counts(), before)
})
it('运行状态未知不能跳过校验，也不能删除磁盘存档', async (t) => {
  const f = fixture(t)
  t.mock.method(deps, 'inspect', async () => ({ unitExists: true, snapshot: null }))
  const op = f.begin(f.payload('reset'))
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'failed')
  assert.equal(listShardSnapshots(f.instance.installPath, 'master').length, 3)
  assert.equal(f.counts().sends, 0)
})

it('归档异常也暂停等待确认，不继续危险操作', async (t) => {
  const f = fixture(t)
  t.mock.method(deps, 'backup', async () => { throw new Error('归档进程异常退出') })
  const op = f.begin()
  await waitForState(f, 'awaiting_confirmation')
  assert.equal(f.counts().sends, 0)
  continueWorldMaintenance(f.instance, f.record(), false)
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'cancelled')
})
it('游戏拒绝保存中的回档时不重载，不将未执行结果记作不确定', async (t) => {
  const f = fixture(t)
  t.mock.method(deps, 'acknowledge', async () => 'rejected' as const)
  const op = f.begin()
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'failed')
  assert.equal(f.record().commandAttempted, false)
})

function enableCaves(f: ReturnType<typeof fixture>) {
  const cluster = path.dirname(path.dirname(f.save))
  fs.writeFileSync(path.join(cluster, 'cluster.ini'), '[SHARD]\nshard_enabled = true\n[NETWORK]\noffline_cluster = true\n')
  const caves = resolveShardSaveDir(f.instance.installPath, 'caves')
  fs.mkdirSync(path.dirname(caves), { recursive: true })
  fs.writeFileSync(path.join(path.dirname(caves), 'server.ini'), '[SHARD]\nis_master = false\n')
  fs.cpSync(f.save, caves, { recursive: true })
  const session = '66BD68AFE6767E46'
  fs.renameSync(path.join(caves, 'session', masterSession), path.join(caves, 'session', session))
  fs.writeFileSync(path.join(caves, 'shardindex'), `return {session_id="${session}"}`)
  return session
}
it('洞穴明确拒绝目标时不再发送地上回档请求', async (t) => {
  const f = fixture(t); const cavesSession = enableCaves(f)
  const probe = { loadId: randomUUID(), ready: true, remoteConnected: true, snapshotId: 8, seed: '123', shardId: '1' }
  t.mock.method(deps, 'query', async () => ({ master: { ...probe, sessionId: masterSession }, caves: { ...probe, sessionId: cavesSession } }))
  const sent: string[] = []
  t.mock.method(deps, 'send', async (_id: string, _command: string, shard: 'master' | 'caves') => { sent.push(shard); return { ok: true } })
  t.mock.method(deps, 'acknowledge', async () => 'rejected' as const)
  const op = f.begin({ ...f.payload(), cavesSessionId: cavesSession } as WorldMaintenancePayload)
  await waitWorldMaintenanceForTest(op.id)
  assert.deepEqual(sent, ['caves'])
  assert.equal(f.record().state, 'failed')
  assert.equal(f.record().commandAttempted, false)
})
it('洞穴已执行而地上拒绝时记为结果不确定，禁止自动重复回档', async (t) => {
  const f = fixture(t); const cavesSession = enableCaves(f)
  const probe = { loadId: randomUUID(), ready: true, remoteConnected: true, snapshotId: 8, seed: '123', shardId: '1' }
  t.mock.method(deps, 'query', async () => ({ master: { ...probe, sessionId: masterSession }, caves: { ...probe, sessionId: cavesSession } }))
  const sent: string[] = []
  t.mock.method(deps, 'send', async (_id: string, _command: string, shard: 'master' | 'caves') => { sent.push(shard); return { ok: true } })
  t.mock.method(deps, 'acknowledge', async (_id: string, shard: 'master' | 'caves') => shard === 'caves' ? 'accepted' as const : 'rejected' as const)
  const op = f.begin({ ...f.payload(), cavesSessionId: cavesSession } as WorldMaintenancePayload)
  await waitWorldMaintenanceForTest(op.id)
  assert.deepEqual(sent, ['caves', 'master'])
  assert.equal(f.record().state, 'unknown')
  assert.equal(f.record().commandAttempted, true)
  assert.throws(() => f.begin(f.payload('reset')), /结果未确认/)
})

it('停止后生成遇到明确启动失败时结束 loading，不自动再次清理或启动', async (t) => {
  const f = fixture(t); f.instance.status = 'stopped'
  t.mock.method(deps, 'inspect', async () => ({ unitExists: false, snapshot: null }))
  let starts = 0
  t.mock.method(deps, 'start', async () => { starts += 1; throw new Error('启动失败：端口已占用') })
  const op = f.begin(f.payload('reset'))
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'failed')
  assert.match(f.record().message!, /启动失败/)
  assert.equal(starts, 1)
  recoverWorldMaintenance(app, f.instance)
  assert.equal(starts, 1)
})

it('生成后的异步启动取消或失败时立即结束核验并释放操作锁，保留结果待确认', async (t) => {
  for (const status of ['cancelled', 'failed'] as const) {
    const f = fixture(t); f.instance.status = 'stopped'
    f.instance.resourceConfig!.shardReadyWaitSec = 300
    t.mock.method(deps, 'inspect', async () => ({ unitExists: false, snapshot: null }))
    let starts = 0
    t.mock.method(deps, 'start', async () => {
      starts += 1
      f.instance.lastStartupReport = { status, startedAt: new Date().toISOString(), diagnosis: { message: '洞穴连接失败' } } as NonNullable<typeof f.instance.lastStartupReport>
    })
    t.mock.method(deps, 'query', async () => { throw new Error('终止的启动不应继续查询世界') })
    const op = f.begin(f.payload('reset'))
    await waitWorldMaintenanceForTest(op.id)
    assert.equal(f.record().state, 'unknown')
    assert.equal(f.record().phase, 'finished')
    assert.match(f.record().message!, status === 'cancelled' ? /启动已取消/ : /洞穴连接失败/)
    assert.equal(starts, 1)
    assert.equal(f.counts().sends, 0)
    await withInstanceContentOperation(f.instance.id, async () => {})
    recoverWorldMaintenance(app, f.instance)
    assert.equal(starts, 1)
  }
})

it('历史启动失败不阻止新的世界维护核验', async (t) => {
  const f = fixture(t)
  f.instance.lastStartupReport = { status: 'failed', startedAt: new Date(Date.now() - 60_000).toISOString() } as NonNullable<typeof f.instance.lastStartupReport>
  const op = f.begin(f.payload('reset'))
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'completed')
})

it('无活动任务的旧 stale 标记不阻止真实种子回读，超时生成不无限提示正在生成', async (t) => {
  const f = fixture(t)
  writeObservedWorldSeed(f.instance.installPath, 'master', { seed: '123', sessionId: masterSession, at: new Date().toISOString() })
  markObservedWorldSeedStale(f.instance.installPath, 'master')
  assert.equal(readObservedWorldSeed(f.instance.installPath, 'master')?.stale, true)
  assert.equal(generationSeedGuard(f.instance.installPath, 'master', masterSession), null)
  t.mock.method(deps, 'send', async () => ({ ok: false, message: '发送结果未知' }))
  const op = f.begin(f.payload('reset'))
  await waitWorldMaintenanceForTest(op.id)
  assert.match(generationSeedGuard(f.instance.installPath, 'master', masterSession)!, /未确认生成完成/)
  assert.equal(generationSeedGuard(f.instance.installPath, 'master', '1111111111111111'), null)
})
it('损坏的维护检查点不能当成没有任务并重新执行', (t) => {
  const f = fixture(t)
  fs.writeFileSync(path.join(f.instance.installPath, '.bsp-world-maintenance.json'), 'broken json')
  resetMaintenanceStoreForTest()
  assert.throws(() => f.begin(f.payload('reset')))
  assert.equal(f.counts().sends, 0)
})

it('普通重置先同步已保存种子 Mod；同步失败不发送生成命令', async (t) => {
  const f = fixture(t)
  t.mock.method(deps, 'syncMods', async () => { throw new Error('种子 Mod 配置落位失败') })
  const op = f.begin(f.payload('reset'))
  await waitWorldMaintenanceForTest(op.id)
  assert.equal(f.record().state, 'failed')
  assert.match(f.record().message!, /配置落位失败/)
  assert.equal(f.counts().sends, 0)
})
