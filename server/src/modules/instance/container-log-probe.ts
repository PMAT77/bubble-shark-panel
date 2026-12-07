import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { FastifyInstance } from 'fastify'
import { readBrandEnv } from '../../../../shared/brand-env'
import type { WorldDefinition } from '../../../../shared/contracts/world'
import { getContainerRuntime } from '../../infra/container'
import { describeSystemdExitReason, readHostMemorySnapshot, readRuntimeMemoryCapMb } from '../../infra/container/exit-reason'
import type { ContainerInspect, ContainerRef } from '../../infra/container/types'
import { parseClusterIni } from '../../infra/game-adapter/dst/cluster-ini'
import { resolveClusterPaths } from '../../infra/game-adapter/dst/cluster-service'
import { findHostUdpPortConflicts } from '../../infra/game-adapter/dst/port-conflict'
import { resolveShardRoot } from '../../infra/game-adapter/dst/shard-layout'
import { buildDstStartupProbe, parseDstStartupProbe } from '../../infra/game-adapter/dst/startup-probe'
import { resolveWorldDirectory } from '../../infra/game-adapter/dst/world-registry'
import { getGameInstanceById, listInstanceMods } from '../../shared/db/index'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { type CachedShardLogProbe, shardLogProbeCache } from './container-runtime-refs'
import { resolveInstanceResourceSettings } from './resource-settings'

/** 主世界分片互联端口（cluster.ini [SHARD] master_port）；读不到时退回 DST 默认值 */
const DEFAULT_DST_MASTER_PORT = 10888

/**
 * 等待主世界就绪的默认上限（秒）。
 *
 * 每片默认 300 秒；实例设置或显式环境配置可延长。完整就绪由游戏内查询确认。
 */
const DEFAULT_SHARD_READY_WAIT_SEC = 300

/** 就绪等待上限；可用 BSP_SHARD_READY_WAIT_SEC 覆盖（小机器上 Mod 特别多时可再调大） */
export function resolveShardReadyWaitSec(): number {
  const raw = readBrandEnv('BSP_SHARD_READY_WAIT_SEC')?.trim()
  const parsed = raw ? Number(raw) : Number.NaN
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_SHARD_READY_WAIT_SEC
}

/**
 * 分片端口早于这个秒数就被占用时，不认为世界已经加载完。
 *
 * DST 的分片网络是在世界初始化过程中建立的，正常情况下端口出现得比较晚；一旦它出现得过早，
 * 说明「端口被占用」只能证明进程起来了，不能证明能接客。60 秒足够区分这两种情形：
 * 多 Mod 大存档的冷启动远不止 60 秒。
 *
 * 这里只约束**端口这条辅助判据**：主判据是 `hasMasterReadyMarker()`，命中即放行，与端口无关。
 */
const SHARD_PORT_EARLY_BIND_GRACE_SEC = 60

/**
 * 主世界「世界已经加载完、分片端口已经在监听」的标记。
 */
const MASTER_READY_MARKER = /Shard server started on port|About to start a shard with these settings|Reconstructing topology/

/** DST 执行某个 Mod 的 modmain 时会打印的行（取自用户服务器上的真实输出） */
const MOD_LOADED_LINE_PATTERN = /Mod:\s*workshop-(\d+)/g
/** 本轮分片的 Mod 索引流程已完成；只有它出现后才能对「加载了几个 Mod」下结论 */
const MOD_INDEX_DONE_MARKER = /ModIndex: Load sequence finished successfully/
/** Mod 数量级：一行的 Mod 下 2 MiB 足以覆盖整个索引段 */
const MOD_LOAD_REPORT_MAX_BYTES = 2 * 1024 * 1024
/** 小机器上 36 个 Mod 的索引实测约 40 秒完成，留足余量 */
const MOD_LOAD_REPORT_TIMEOUT_MS = 5 * 60 * 1000
const MOD_LOAD_REPORT_POLL_INTERVAL_MS = 3000

/** 读文件尾部若干字节；日志可达数百 KB，只关心结尾 */
function readTailText(filePath: string, maxBytes = 64 * 1024): string | null {
  let descriptor: number | undefined
  try {
    const size = fs.statSync(filePath).size
    if (size === 0) {
      return ''
    }
    const start = size > maxBytes ? size - maxBytes : 0
    descriptor = fs.openSync(filePath, 'r')
    const buffer = Buffer.allocUnsafe(size - start)
    const read = fs.readSync(descriptor, buffer, 0, buffer.length, start)
    return buffer.subarray(0, read).toString('utf8')
  }
  catch {
    return null
  }
  finally {
    if (descriptor !== undefined) {
      fs.closeSync(descriptor)
    }
  }
}

const INVALID_TOKEN_FAILURE = /\bE_INVALID_TOKEN\b|Invalid cluster token|\bACCOUNT_NOT_OWNED\b|Account Failed \(6\)|Your Server Will Not Start/i

export function isInvalidClusterTokenLog(text: string): boolean {
  return INVALID_TOKEN_FAILURE.test(text)
}

function parseShardLuaFailure(text: string, shard: 'master' | 'caves'): string | null {
  if (isInvalidClusterTokenLog(text)) {
    return `${shard === 'master' ? '主世界' : '洞穴'}分片启动失败：Klei 集群令牌缺失或无效（E_INVALID_TOKEN），请在「房间设置」填写有效令牌，或切换为「离线」模式后重启。`
  }
  if (!/LUA ERROR stack traceback:/.test(text)) return null
  const detail = text.split(/\r?\n/).find(line => /\[string .+\]:\d+:/.test(line))?.trim()
  return `${shard === 'master' ? '主世界' : '洞穴'}分片发生 Lua 致命错误${detail ? `：${detail.slice(0, 500)}` : ''}。请检查 Mod 与存档，完整日志见控制台。`
}

/** 只缓存解析结果；文件未变化时，启动等待与状态对账共用结果，不重复读取大日志。 */
function readShardLogProbe(
  instanceId: string,
  installPath: string,
  shard: 'master' | 'caves',
  startedAt?: string | null,
): CachedShardLogProbe | null {
  const key = `${instanceId}:${shard}`
  const logPath = path.join(resolveShardRoot(installPath, shard), 'server_log.txt')
  try {
    const stat = fs.statSync(logPath)
    const since = startedAt ? Date.parse(startedAt) : 0
    if (since && stat.mtimeMs < since) {
      shardLogProbeCache.delete(key)
      return null
    }
    const fingerprint = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
    const cached = shardLogProbeCache.get(key)
    if (cached?.logPath === logPath && cached.startedAt === startedAt && cached.fingerprint === fingerprint) {
      return cached
    }
    const text = readTailText(logPath, MOD_LOAD_REPORT_MAX_BYTES)
    if (text === null) {
      shardLogProbeCache.delete(key)
      return null
    }
    const result = {
      logPath,
      startedAt,
      fingerprint,
      ready: MASTER_READY_MARKER.test(text),
      luaFailure: parseShardLuaFailure(text, shard),
    }
    shardLogProbeCache.set(key, result)
    return result
  }
  catch {
    shardLogProbeCache.delete(key)
    return null
  }
}

/**
 * 主世界分片是否已经打印过世界就绪的标记。
 */
export function hasMasterReadyMarker(instanceId: string, installPath?: string, startedAt?: string | null): boolean {
  const since = startedAt ? Date.parse(startedAt) : 0
  try {
    const hit = instanceConsoleLogStore
      .listLogs(instanceId)
      .some(line => line.stream === 'stdout' && (line.shard == null || line.shard === 'master') && (!since || Date.parse(line.at) >= since) && MASTER_READY_MARKER.test(line.text))
    if (hit) {
      return true
    }
  }
  catch {
    // 控制台存储不可用不影响下面的文件判定
  }
  if (!installPath) {
    return false
  }
  return readShardLogProbe(instanceId, installPath, 'master', startedAt)?.ready ?? false
}

/** 致命 Lua 错误会让游戏停在错误界面，进程却仍存活；普通 prefab 警告不算失败。 */
export function findShardLuaFailure(
  instanceId: string,
  installPath?: string,
  startedAt?: string | null,
  onlyShard?: 'master' | 'caves',
): string | null {
  const since = startedAt ? Date.parse(startedAt) : 0
  for (const shard of ['master', 'caves'] as const) {
    if (onlyShard && shard !== onlyShard) continue
    const lines = instanceConsoleLogStore.listLogs(instanceId, 0, 2000)
      .filter(line => line.stream === 'stdout' && line.shard === shard && (!since || Date.parse(line.at) >= since))
      .map(line => line.text)
    const failure = parseShardLuaFailure(lines.join('\n'), shard)
      ?? (installPath ? readShardLogProbe(instanceId, installPath, shard, startedAt)?.luaFailure : null)
    if (failure) return failure
  }
  return null
}

export function findManagedWorldLuaFailure(
  instanceId: string,
  installPath: string,
  world: Pick<WorldDefinition, 'id' | 'directory' | 'displayName'>,
  startedAt?: string | null,
): string | null {
  const since = startedAt ? Date.parse(startedAt) : 0
  const live = instanceConsoleLogStore.listLogs(instanceId).filter(line => line.stream === 'stdout'
    && (line.worldId ?? line.shard) === world.id && (!since || Date.parse(line.at) >= since)).map(line => line.text).join('\n')
  let text = live
  try {
    const file = path.join(resolveWorldDirectory(installPath, world), 'server_log.txt')
    if (!since || fs.statSync(file).mtimeMs >= since) text += `\n${readTailText(file, 64 * 1024) ?? ''}`
  }
  catch { /* 日志文件缺失时仍使用本轮已采集输出。 */ }
  if (isInvalidClusterTokenLog(text)) {
    return `${world.displayName}启动失败：Klei 集群令牌缺失或无效（E_INVALID_TOKEN），请在「房间设置」填写有效令牌，或切换为「离线」模式后重启。`
  }
  return /LUA ERROR stack traceback:/.test(text) ? `${world.displayName}发生 Lua 致命错误，请查看控制台并检查 Mod 与存档` : null
}

/**
 * 从分片日志文本里读出「本轮 Mod 索引是否完成」与「实际被加载的 Mod ID」。
 */
export function summarizeLoadedMods(logText: string): { indexFinished: boolean, workshopIds: string[] } {
  const workshopIds = new Set<string>()
  for (const match of logText.matchAll(MOD_LOADED_LINE_PATTERN)) {
    workshopIds.add(match[1] as string)
  }
  return {
    indexFinished: MOD_INDEX_DONE_MARKER.test(logText),
    workshopIds: [...workshopIds],
  }
}

/**
 * 启动后在控制台回答「游戏这次到底加载了几个 Mod」。
 */
export async function reportLoadedModsAfterStart(input: { instanceId: string, installPath: string, signal: AbortSignal }): Promise<void> {
  const logPath = path.join(resolveShardRoot(input.installPath, 'master'), 'server_log.txt')
  const deadline = Date.now() + MOD_LOAD_REPORT_TIMEOUT_MS
  let loadedIds: Set<string> | null = null
  // NaN 保证首轮必读：文件还不存在时 size 也是 -1，用 -1 初始化会一直跳过读取
  let lastSize = Number.NaN
  while (Date.now() < deadline && !input.signal.aborted) {
    let size = -1
    try {
      size = fs.statSync(logPath).size
    }
    catch {
      // 日志还没写出来：下一轮再看
    }
    // 日志没长就不重复读：索引完成后它基本不再变化，避免一直空转读盘
    if (size !== lastSize) {
      lastSize = size
      const summary = summarizeLoadedMods(readTailText(logPath, MOD_LOAD_REPORT_MAX_BYTES) ?? '')
      if (summary.indexFinished) {
        loadedIds = new Set(summary.workshopIds)
        break
      }
    }
    await sleep(MOD_LOAD_REPORT_POLL_INTERVAL_MS, undefined, { signal: input.signal }).catch(() => {})
  }
  if (!loadedIds || input.signal.aborted) {
    return
  }

  const expected = (await listInstanceMods(input.instanceId))
    .filter(mod => mod.enabled && mod.installStatus === 'ready')
    .map(mod => mod.workshopId)
  if (input.signal.aborted) return

  if (loadedIds.size === 0) {
    if (expected.length === 0) {
      return
    }
    instanceConsoleLogStore.appendSystem(
      input.instanceId,
      `游戏本次没有加载任何 Mod（面板启用 ${expected.length} 个）：请到「模组管理」核对这些 Mod 的状态，`
      + '并确认实例目录下 mods/workshop-<ID> 有内容',
      'master',
    )
    return
  }

  instanceConsoleLogStore.appendSystem(
    input.instanceId,
    `本次启动已加载 ${loadedIds.size} 个 Mod（面板启用 ${expected.length} 个）`,
    'master',
  )
  const missing = expected.filter(workshopId => !loadedIds.has(workshopId))
  if (missing.length > 0) {
    instanceConsoleLogStore.appendSystem(
      input.instanceId,
      `以下已启用的 Mod 未被游戏加载：${missing.slice(0, 10).join('、')}`
      + `${missing.length > 10 ? ` 等 ${missing.length} 个` : ''}`,
      'master',
    )
  }
}

/**
 * DB 记为已停止时，运行时探测到的快照是否真的代表「实例还在正常服务」。
 */
export function isHealthyRuntimeForResurrect(snapshot: ContainerInspect | null): boolean {
  if (!snapshot?.running) {
    return false
  }
  return !snapshot.restarting && (snapshot.restarts ?? 0) === 0
}

/** 主世界分片互联端口（cluster.ini [SHARD] master_port）；读不到时退回 DST 默认值 */
export function readClusterMasterPort(installPath: string): number {
  try {
    const { clusterIniPath } = resolveClusterPaths(installPath)
    const { fields } = parseClusterIni(fs.readFileSync(clusterIniPath, 'utf8'))
    return Number.isInteger(fields.masterPort) && fields.masterPort > 0 && fields.masterPort <= 65535
      ? fields.masterPort
      : DEFAULT_DST_MASTER_PORT
  }
  catch {
    return DEFAULT_DST_MASTER_PORT
  }
}

/**
 * 主世界的分片互联端口是否已被占用（UDP 探测，作为辅助判据）。
 */
export function isShardPortBound(port: number): Promise<boolean> {
  return findHostUdpPortConflicts([port]).then(conflicts => conflicts.includes(port))
}

/**
 * 等待主世界就绪的结果。
 */
export type MasterReadyOutcome =
  /** 已确认世界加载完成（就绪标记，或同命名空间下已过宽限期的端口），洞穴可以起来了 */
  | { kind: 'ready' }
  /** 等满上限仍未就绪：中止启动，保留超时原因 */
  | { kind: 'timed-out' }
  /** 用户已停止或重新启动实例，旧任务不再产生状态或日志 */
  | { kind: 'cancelled' }
  /** 主世界进程已不在（退出或被运行时放弃拉起） */
  | { kind: 'stopped', detail: string }
  /** 主世界在崩溃循环里反复重启，永远不会就绪 */
  | { kind: 'restart-loop', detail: string }
  | { kind: 'lua-error', detail: string }

export type MasterProbeVerdict = 'healthy' | 'unknown' | 'stopped' | 'restart-loop'

/**
 * 等待期间对主世界分片快照的判决。
 */
export function classifyMasterProbe(
  snapshot: ContainerInspect | null,
  baselineRestarts = 0,
): MasterProbeVerdict {
  if (!snapshot || snapshot.probeFailed) {
    return 'unknown'
  }
  if (!snapshot.running) {
    return 'stopped'
  }
  if (snapshot.restarting) {
    return 'restart-loop'
  }
  if ((snapshot.restarts ?? 0) > baselineRestarts) {
    return 'restart-loop'
  }
  return 'healthy'
}

/**
 * 等主世界就绪后再拉起洞穴。
 */
export async function waitForMasterShardReady(
  app: FastifyInstance,
  instanceId: string,
  masterRef: ContainerRef,
  masterPort: number,
  installPath: string,
  waitSec = resolveShardReadyWaitSec(),
  baselineRestarts = 0,
  startedAt?: string,
  signal?: AbortSignal,
): Promise<MasterReadyOutcome> {
  if (signal?.aborted) return { kind: 'cancelled' }
  const runtime = getContainerRuntime()
  const startAt = Date.now()
  const deadline = startAt + waitSec * 1000
  let lastHeartbeat = startAt
  let portBoundAt: number | null = null
  while (Date.now() < deadline) {
    if (signal?.aborted) return { kind: 'cancelled' }
    const luaFailure = findShardLuaFailure(instanceId, installPath, startedAt)
    if (luaFailure) return { kind: 'lua-error', detail: luaFailure }
    if (hasMasterReadyMarker(instanceId, installPath, startedAt)) {
      instanceConsoleLogStore.appendSystem(
        instanceId,
        `主世界已加载完成（启动后 ${Math.round((Date.now() - startAt) / 1000)} 秒），就绪后启动洞穴分片`,
        'master',
      )
      return { kind: 'ready' }
    }
    const portBound = await isShardPortBound(masterPort)
    if (signal?.aborted) return { kind: 'cancelled' }
    if (portBound) {
      if (portBoundAt === null) {
        portBoundAt = Date.now()
        instanceConsoleLogStore.appendSystem(
          instanceId,
          `主世界已监听分片端口 ${masterPort}（启动后 ${Math.round((portBoundAt - startAt) / 1000)} 秒），就绪后启动洞穴分片`,
          'master',
        )
      }
      const portElapsedSec = (portBoundAt - startAt) / 1000
      if (portElapsedSec > SHARD_PORT_EARLY_BIND_GRACE_SEC) {
        return { kind: 'ready' }
      }
    }
    let snapshot: ContainerInspect | null = null
    try {
      snapshot = await runtime.inspect(masterRef)
    }
    catch {
      // 问不到运行时（user bus 抖动等）：当作还活着，继续等，别误判成崩溃
      snapshot = null
    }
    if (signal?.aborted) return { kind: 'cancelled' }
    const verdict = classifyMasterProbe(snapshot, baselineRestarts)
    let reason: string | null = null
    if (verdict === 'stopped' || verdict === 'restart-loop') {
      const instance = await getGameInstanceById(instanceId).catch(() => undefined)
      const configuredCap = (instance?.lastStartupReport?.settings ?? resolveInstanceResourceSettings(instance?.resourceConfig)).masterMemoryMb ?? undefined
      const actualCap = snapshot?.exitResult === 'oom-kill' ? await readRuntimeMemoryCapMb(runtime, masterRef) : undefined
      if (signal?.aborted) return { kind: 'cancelled' }
      reason = describeSystemdExitReason(snapshot?.exitResult, configuredCap, readHostMemorySnapshot(), actualCap)
    }
    if (verdict === 'stopped') {
      return {
        kind: 'stopped',
        detail: reason ? `主世界分片在加载途中退出：${reason}` : '主世界分片在加载途中退出',
      }
    }
    if (verdict === 'restart-loop') {
      return {
        kind: 'restart-loop',
        detail: `主世界分片反复重启（已重启 ${snapshot?.restarts ?? 0} 次）${reason ? `，最近一次退出：${reason}` : ''}`,
      }
    }
    const now = Date.now()
    if (now - lastHeartbeat >= 30_000) {
      lastHeartbeat = now
      const waited = Math.round((now - startAt) / 1000)
      instanceConsoleLogStore.appendSystem(
        instanceId,
        portBoundAt === null
          ? `主世界仍在加载（已等待 ${waited} 秒，尚未看到世界就绪标记），就绪后再启动洞穴分片`
          : `主世界已监听端口但仍在加载世界（已等待 ${waited} 秒），就绪后再启动洞穴分片`,
        'master',
      )
    }
    try {
      await sleep(2000, undefined, { signal })
    }
    catch (error) {
      if (signal?.aborted) return { kind: 'cancelled' }
      throw error
    }
  }
  if (signal?.aborted) return { kind: 'cancelled' }
  app.log.warn({ instanceId, masterPort, waitSec }, '等待主世界就绪超时')
  return { kind: 'timed-out' }
}

/**
 * 用本次随机标记读取世界和分片连接状态，命令回显与旧轮响应不能作为证据。
 */
export async function queryStartupShard(
  ref: ContainerRef,
  instanceId: string,
  shard: string,
  signal: AbortSignal,
  remoteShardId?: string,
  deadline = Date.now() + 5000,
) {
  if (signal.aborted) return null
  const token = randomUUID()
  const command = buildDstStartupProbe(token, remoteShardId)
  return new Promise<ReturnType<typeof parseDstStartupProbe>>((resolve) => {
    let finished = false
    let retryTimer: NodeJS.Timeout | undefined
    const finish = (value: ReturnType<typeof parseDstStartupProbe>) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      clearTimeout(retryTimer)
      unsubscribe()
      signal.removeEventListener('abort', abort)
      resolve(value)
    }
    const abort = () => finish(null)
    // 先订阅再发命令，避免同步回包或大量日志挤出环形缓冲造成漏判。
    const unsubscribe = instanceConsoleLogStore.subscribe(instanceId, (line) => {
      if (line.stream !== 'stdout' || (line.worldId ?? line.shard) !== shard || Date.now() >= deadline) return
      const parsed = parseDstStartupProbe(line.text, token)
      if (parsed) finish(parsed)
    })
    const timer = setTimeout(abort, Math.max(0, deadline - Date.now()))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted || Date.now() >= deadline) { finish(null); return }
    const send = () => {
      void getContainerRuntime().execStdin(ref, command).then((result) => {
        if (result.exitCode !== 0) finish(null)
        // 游戏加载期间可能未处理命令；沿用 token 重试，迟到响应仍然有效。
        else if (!finished) retryTimer = setTimeout(send, 5000)
      }, () => finish(null))
    }
    send()
  })
}
