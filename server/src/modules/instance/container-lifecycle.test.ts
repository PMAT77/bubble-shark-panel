import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'
import Docker from 'dockerode'
import type { ContainerRuntime, ShardContainerSpec } from '../../infra/container/types.ts'
import { resolveDockerStatus } from '../../infra/docker.ts'
import { resolveShardRoot } from '../../infra/game-adapter/dst/shard-layout.ts'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store.ts'
import {
  bumpCavesStartGeneration,
  ensureContainerRuntimeReady,
  findShardLuaFailure,
  findShardRuntimeFatalFailure,
  findShardStartupFailure,
  hasMasterReadyMarker,
  isCurrentCavesStartGeneration,
  isHealthyRuntimeForResurrect,
  startSingleShardContainer,
  summarizeLoadedMods,
} from './container-lifecycle.ts'

const tempDirs: string[] = []

describe('startSingleShardContainer', () => {
  const ref = { id: 'start-probe.service', name: 'start-probe' }
  const spec: ShardContainerSpec = {
    instanceId: 'start-probe', shard: 'master', image: 'test', name: ref.name,
    hostInstallPath: '/fixture', workingDir: '/fixture', cmd: ['/fixture/game'],
  }

  it('keeps a newly started shard when its first runtime probe is unavailable', async (t) => {
    const remove = t.mock.fn(async () => {})
    const logs = t.mock.fn(async function* () {})
    const runtime = {
      createShardContainer: async () => ref,
      start: async () => {},
      inspect: async () => ({ ...ref, running: false, probeFailed: true }),
      remove,
      logs,
    } as unknown as ContainerRuntime
    const result = await startSingleShardContainer(runtime, spec, 'test', 'native')
    assert.equal(result.ok, true)
    if (result.ok) assert.equal(result.inspect.probeFailed, true)
    assert.equal(remove.mock.callCount(), 0)
    assert.equal(logs.mock.callCount(), 0)
  })

  it('cleans up a shard only after an actual stopped probe', async (t) => {
    const remove = t.mock.fn(async () => {})
    const runtime = {
      createShardContainer: async () => ref,
      start: async () => {},
      inspect: async () => ({ ...ref, running: false }),
      remove,
      logs: async function* () { yield { stream: 'stderr' as const, text: 'game failed to start' } },
    } as unknown as ContainerRuntime
    const result = await startSingleShardContainer(runtime, spec, 'test', 'native')
    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.message, /game failed to start/)
    assert.equal(remove.mock.callCount(), 1)
  })

  it('treats a thrown initial probe as unknown and keeps the started shard', async (t) => {
    const remove = t.mock.fn(async () => {})
    const runtime = {
      createShardContainer: async () => ref,
      start: async () => {},
      inspect: async () => { throw new Error('runtime probe unavailable') },
      remove,
    } as unknown as ContainerRuntime
    const result = await startSingleShardContainer(runtime, spec, 'test', 'native')
    assert.equal(result.ok, true)
    if (result.ok) assert.equal(result.inspect.probeFailed, true)
    assert.equal(remove.mock.callCount(), 0)
  })
})

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-lifecycle-'))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('reports a Docker connection failure without preparing an image', async (t) => {
  const previousMode = process.env.BSP_RUNTIME_MODE
  process.env.BSP_RUNTIME_MODE = 'docker'
  t.after(() => {
    if (previousMode === undefined) delete process.env.BSP_RUNTIME_MODE
    else process.env.BSP_RUNTIME_MODE = previousMode
  })
  t.mock.method(Docker.prototype, 'ping', async () => { throw new Error('Docker unavailable') })
  const getImage = t.mock.method(Docker.prototype, 'getImage', () => ({ inspect: async () => ({ Id: 'fixture-image' }) }))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await resolveDockerStatus(true)

  const result = await ensureContainerRuntimeReady()
  assert.equal(result.ok, false)
  assert.match(result.message ?? '', /无法连接 Docker/)
  assert.equal(getImage.mock.callCount(), 0)
})

/**
 * 回归：systemd `Restart=on-failure` + `RestartSec=5` 期间单元是 activating/auto-restart。
 * 状态对账的第二趟若把它当成「容器还在跑」而翻回运行中，就会抹掉上一趟刚写入的崩溃告警
 * ——线上实测同一个请求里两趟互相覆盖，「主世界已停止但洞穴仍在运行」写入一秒后就消失，
 * 服主永远看不到。
 */
describe('isHealthyRuntimeForResurrect', () => {
  it('拒绝把自动拉起窗口里的分片当成健康运行', () => {
    assert.equal(isHealthyRuntimeForResurrect({
      id: 'bsp-x-master.service',
      name: 'bsp-x-master',
      running: true,
      restarting: true,
      exitResult: 'oom-kill',
    }), false)
  })

  it('拒绝把已经重启过的分片重新标成运行中', () => {
    assert.equal(isHealthyRuntimeForResurrect({
      id: 'bsp-x-master.service',
      name: 'bsp-x-master',
      running: true,
      restarts: 2,
    }), false)
  })

  it('接受真正在跑且没重启过的分片', () => {
    assert.equal(isHealthyRuntimeForResurrect({
      id: 'bsp-x-master.service',
      name: 'bsp-x-master',
      running: true,
    }), true)
  })

  it('探测不到运行时时不复活实例', () => {
    assert.equal(isHealthyRuntimeForResurrect(null), false)
    assert.equal(isHealthyRuntimeForResurrect({
      id: 'bsp-x-master.service',
      name: 'bsp-x-master',
      running: false,
      probeFailed: true,
    }), false)
  })
})

/**
 * 后台等主世界就绪可能好几分钟，这期间用户完全可能又点了一次停止或重新启动。
 * 旧任务若不作废，就会在实例已经停机之后把洞穴拉起来，并挂上一个再也停不掉的日志跟随。
 */
describe('洞穴启动代号', () => {
  it('停止或重新启动会让等待中的任务作废', () => {
    const instanceId = 'instance-gen-1'
    const first = bumpCavesStartGeneration(instanceId)
    assert.equal(isCurrentCavesStartGeneration(instanceId, first), true)
    const second = bumpCavesStartGeneration(instanceId)
    assert.equal(isCurrentCavesStartGeneration(instanceId, first), false)
    assert.equal(isCurrentCavesStartGeneration(instanceId, second), true)
  })

  it('从未启动过的实例没有任何代号算当前', () => {
    assert.equal(isCurrentCavesStartGeneration('instance-gen-never-started', 1), false)
    assert.equal(isCurrentCavesStartGeneration('instance-gen-never-started', 0), true)
  })
})

describe('hasMasterReadyMarker', () => {
  function freshInstanceId(): string {
    return `inst-marker-${Date.now()}-${Math.round(Math.random() * 1e6)}`
  }

  /** 用户服务器上主世界日志的真实片段：世界加载完成、分片端口已在监听 */
  const REAL_MASTER_READY_LOG = [
    '[00:01:22]: 1 uploads added to server. From server_temp',
    '[00:01:22]: About to start a shard with these settings:',
    '[00:01:22]:   ShardName: Master',
    '[00:01:22]:   ShardID: 1',
    '[00:01:22]:   ShardRole: MASTER',
    '[00:01:22]:   MasterBind: 127.0.0.1',
    '[00:01:22]:   MasterPort: 10888',
    '[00:01:22]: [Shard] Starting master server',
    '[00:01:22]: [Shard] Shard server started on port: 10888',
    '[00:01:22]: Telling Client our new session identifier: 47AE3E80A26892DF',
    '[00:02:20]: Validating portal[3] <-> 1244824001[3] (inactive)',
    '',
  ].join('\n')

  /** 同一台机器上洞穴分片的真实片段（列在这里是为了说明：两个分片打印的行并不相同） */
  const REAL_CAVES_READY_LOG = [
    '[00:02:49]: Reconstructing topology\t',
    '[00:02:49]: \t...Done!\t',
    '[00:02:50]: About to start a shard with these settings:',
    '[00:02:50]:   ShardRole: SECONDARY',
    '[00:02:50]: [Shard] Connecting to master...',
    '',
  ].join('\n')

  function writeShardLog(installPath: string, content: string): void {
    const dir = resolveShardRoot(installPath, 'master')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'server_log.txt'), content)
  }

  /**
   * 就绪标记必须同时能从 DST 自己写的 server_log.txt 里认出来——面板从实例目录直接读，
   * 不依赖 systemd 的 stdout 采集链路。控制台里看不到游戏输出时，这条是唯一的判据。
   */
  it('从主世界自己的 server_log.txt 认出世界已就绪（真实主世界日志片段）', () => {
    const installPath = createTempDir()
    writeShardLog(installPath, REAL_MASTER_READY_LOG)
    assert.equal(hasMasterReadyMarker('inst-not-used', installPath), true)
  })

  it('洞穴分片的就绪行同样能认出（同一套标记要覆盖两种分片）', () => {
    const installPath = createTempDir()
    writeShardLog(installPath, REAL_CAVES_READY_LOG)
    assert.equal(hasMasterReadyMarker('inst-not-used', installPath), true)
  })

  it('世界还在加载时不认（只有 Mod 注册行）', () => {
    const installPath = createTempDir()
    writeShardLog(installPath, '[00:00:30]: Mod: workshop-1 (X)\t  Registering prefabs\t\n')
    assert.equal(hasMasterReadyMarker('inst-not-used', installPath), false)
  })

  it('日志文件不存在时不认（不抛错）', () => {
    assert.equal(hasMasterReadyMarker('inst-not-used', createTempDir()), false)
  })

  /**
   * 回归：就绪标记最初是凭想象写的（`Sim paused` / `[Shard] Listen`），
   * 而线上真实日志里并不存在这些行。猜错不会报错，只会一路等到超时，极难发现。
   */
  it('不把猜出来的 Sim paused 当成就绪标记', () => {
    const installPath = createTempDir()
    writeShardLog(installPath, '[00:00:01]: Sim paused\n[00:00:02]: Sim unpaused\n')
    assert.equal(hasMasterReadyMarker('inst-not-used', installPath), false)
  })

  it('面板自己写的系统提示不算就绪标记', () => {
    const instanceId = freshInstanceId()
    instanceConsoleLogStore.appendSystem(instanceId, '主世界仍在加载（已等待 30 秒），就绪后再启动洞穴分片', 'master')
    assert.equal(hasMasterReadyMarker(instanceId), false)
  })

  it('洞穴分片打印的同一行不算主世界就绪', () => {
    const instanceId = freshInstanceId()
    instanceConsoleLogStore.appendDockerLine(instanceId, '[00:02:50]: About to start a shard with these settings:', 'caves')
    assert.equal(hasMasterReadyMarker(instanceId), false)
  })

  it('未变化的日志复用解析结果，追加后同时更新就绪与 Lua 错误', (t) => {
    const instanceId = freshInstanceId()
    const installPath = createTempDir()
    writeShardLog(installPath, 'Loading world\n')
    const logPath = path.join(resolveShardRoot(installPath, 'master'), 'server_log.txt')
    const read = t.mock.method(fs, 'readSync')
    assert.equal(hasMasterReadyMarker(instanceId, installPath), false)
    assert.equal(findShardLuaFailure(instanceId, installPath), null)
    assert.equal(hasMasterReadyMarker(instanceId, installPath), false)
    assert.equal(read.mock.callCount(), 1)
    fs.appendFileSync(logPath, REAL_MASTER_READY_LOG)
    assert.equal(hasMasterReadyMarker(instanceId, installPath), true)
    assert.equal(findShardLuaFailure(instanceId, installPath), null)
    assert.equal(read.mock.callCount(), 2)
    fs.appendFileSync(logPath, '[string "scripts/prefabs/test.lua"]:12: failed\nLUA ERROR stack traceback:\n')
    assert.match(findShardLuaFailure(instanceId, installPath) ?? '', /test.lua/)
    assert.equal(hasMasterReadyMarker(instanceId, installPath), true)
    assert.equal(read.mock.callCount(), 3)
  })

  it('磁盘日志 tail 不能证明本轮登录失败，只有本轮控制台里的登录日志才可触发启动失败', () => {
    const instanceId = freshInstanceId()
    const installPath = createTempDir()
    const loginFailure = [
      'Your Server Will Not Start',
      'CURL ERROR: (login.kleientertainment.com) [28]Operation timed out',
    ].join('\n')
    writeShardLog(installPath, loginFailure)
    assert.equal(findShardStartupFailure(instanceId, installPath, undefined, 'master'), null)
    assert.equal(findShardLuaFailure(instanceId, installPath, undefined, 'master'), null)

    instanceConsoleLogStore.appendDockerLine(instanceId, loginFailure, 'master')
    assert.equal(findShardStartupFailure(instanceId, installPath, undefined, 'master')?.code, 'KLEI_LOGIN_NETWORK_FAILURE')
    assert.equal(findShardRuntimeFatalFailure(instanceId, installPath, undefined, 'master'), null)
    instanceConsoleLogStore.removeInstance(instanceId)
  })

  it('截断与同大小替换日志时丢弃旧的就绪和错误结果', () => {
    const instanceId = freshInstanceId()
    const installPath = createTempDir()
    const original = `${REAL_MASTER_READY_LOG}LUA ERROR stack traceback:\n`
    writeShardLog(installPath, original)
    const logPath = path.join(resolveShardRoot(installPath, 'master'), 'server_log.txt')
    assert.equal(hasMasterReadyMarker(instanceId, installPath), true)
    assert.ok(findShardLuaFailure(instanceId, installPath))
    fs.writeFileSync(logPath, 'Loading\n')
    assert.equal(hasMasterReadyMarker(instanceId, installPath), false)
    assert.equal(findShardLuaFailure(instanceId, installPath), null)
    fs.writeFileSync(logPath, original)
    assert.equal(hasMasterReadyMarker(instanceId, installPath), true)
    const stat = fs.statSync(logPath)
    const replacement = `${logPath}.next`
    fs.writeFileSync(replacement, 'x'.repeat(Buffer.byteLength(original)))
    fs.utimesSync(replacement, stat.atime, stat.mtime)
    fs.renameSync(replacement, logPath)
    assert.equal(hasMasterReadyMarker(instanceId, installPath), false)
    assert.equal(findShardLuaFailure(instanceId, installPath), null)
  })

  it('启动代号或启动时刻变化后重新读取日志，读取失败不会缓存空结果', (t) => {
    const instanceId = freshInstanceId()
    const installPath = createTempDir()
    writeShardLog(installPath, REAL_MASTER_READY_LOG)
    const read = t.mock.method(fs, 'readSync')
    const firstStart = new Date(Date.now() - 2000).toISOString()
    const nextStart = new Date(Date.now() - 1000).toISOString()
    assert.equal(hasMasterReadyMarker(instanceId, installPath, firstStart), true)
    assert.equal(hasMasterReadyMarker(instanceId, installPath, nextStart), true)
    assert.equal(read.mock.callCount(), 2)
    bumpCavesStartGeneration(instanceId)
    assert.equal(hasMasterReadyMarker(instanceId, installPath, nextStart), true)
    assert.equal(read.mock.callCount(), 3)
    read.mock.restore()
    bumpCavesStartGeneration(instanceId)
    const failedRead = t.mock.method(fs, 'readSync', () => { throw new Error('unavailable') })
    assert.equal(hasMasterReadyMarker(instanceId, installPath, nextStart), false)
    failedRead.mock.restore()
    assert.equal(hasMasterReadyMarker(instanceId, installPath, nextStart), true)
  })
})

/**
 * 回归：面板此前只能回答「Mod 内容已就绪」，无法回答「游戏到底加载了几个」。
 * 落位目录与游戏读取目录不一致时（实测发生过：内容写进 ugc_mods、游戏读 mods/），
 * 面板显示全部就绪、游戏里一个 Mod 都没有，而日志里连报错都没有——只能靠自己数。
 */
describe('summarizeLoadedMods', () => {
  it('统计本轮真正被加载的 Mod（真实日志片段）', () => {
    const logText = [
      '[00:00:04]: ModIndex: Beginning normal load sequence for dedicated server.',
      '[00:00:30]: Mod: workshop-378160973 (Global Positions)\t  Registering prefabs\t',
      '[00:00:31]: Mod: workshop-1207269058 (Food Values)\t  Registering prefabs\t',
      '[00:00:39]: ModIndex: Load sequence finished successfully.',
      '',
    ].join('\n')

    const summary = summarizeLoadedMods(logText)

    assert.equal(summary.indexFinished, true)
    assert.deepEqual(summary.workshopIds.sort(), ['1207269058', '378160973'])
  })

  it('索引还没跑完时不下结论', () => {
    const summary = summarizeLoadedMods('[00:00:04]: ModIndex: Beginning normal load sequence for dedicated server.\n')
    assert.equal(summary.indexFinished, false)
    assert.deepEqual(summary.workshopIds, [])
  })

  it('索引跑完却没有任何 Mod 加载行（这一次故障的形态）', () => {
    const summary = summarizeLoadedMods('[00:00:39]: ModIndex: Load sequence finished successfully.\n')
    assert.equal(summary.indexFinished, true)
    assert.deepEqual(summary.workshopIds, [])
  })

  it('同一个 Mod 的多行注册只算一次', () => {
    const logText = [
      '[00:00:30]: Mod: workshop-1 (X)\t  Registering prefabs\t',
      '[00:00:31]: Mod: workshop-1 (X)\t  Registering prefabs\t',
      '[00:00:39]: ModIndex: Load sequence finished successfully.',
    ].join('\n')
    assert.deepEqual(summarizeLoadedMods(logText).workshopIds, ['1'])
  })
})

it('normalizes caves probe failure to unknown and preserves confirmed states', async (t) => {
  const { initDatabase, closeDatabase, createGameInstance } = await import('../../shared/db/index.ts')
  const dir = createTempDir()
  await initDatabase(path.join(dir, 'probe.sqlite'), path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle'), { adminUsername: 'probe-admin', adminPassword: '123456', seedDevelopmentUsers: false })
  t.after(closeDatabase)
  await createGameInstance({ id: 'probe-test', nodeId: 'local-node', name: 'probe', gameCode: '343050', status: 'running' })
  const { getContainerRuntime } = await import('../../infra/container/index.ts')
  const { inspectInstanceShardRuntime } = await import('./container-lifecycle.ts')
  const runtime = getContainerRuntime()
  t.mock.method(runtime, 'findByName', async () => ({ id: 'test-ref', name: 'test-ref' }))
  t.mock.method(runtime, 'inspect', async () => ({ running: false, probeFailed: true }))
  assert.deepEqual(await inspectInstanceShardRuntime('probe-test', 'caves'), { unitExists: true, snapshot: null })
  t.mock.method(runtime, 'inspect', async () => ({ running: false }))
  assert.deepEqual(await inspectInstanceShardRuntime('probe-test', 'caves'), { unitExists: true, snapshot: { running: false } })
  t.mock.method(runtime, 'inspect', async () => ({ running: true }))
  assert.equal((await inspectInstanceShardRuntime('probe-test', 'caves')).snapshot?.running, true)
  t.mock.method(runtime, 'findByName', async () => undefined)
  assert.deepEqual(await inspectInstanceShardRuntime('probe-test', 'caves'), { unitExists: false, snapshot: null })
})
