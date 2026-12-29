import { setTimeout as sleep } from 'node:timers/promises'
import type { FastifyInstance } from 'fastify'
import { readBrandEnv } from '../../../../shared/brand-env'
import type { ContainerInspect, ContainerRef, ContainerRuntime, RuntimeResourceSnapshot } from '../../infra/container/types'
import type { DstStartupProbe } from '../../infra/game-adapter/dst/startup-probe'
import { readStartupLobbyRegistration } from '../../infra/game-adapter/dst/startup-lobby'
import type { HostResourceSnapshot, InstanceStartupDiagnosis, InstanceStartupSnapshot } from '../../../../shared/contracts/instance-resources'
import { worldIdSchema } from '../../../../shared/contracts/world'
import { emptyResourceSnapshot } from '../../infra/container/dst-container-resources'
import { sampleHostResources, sampleRuntimeResources } from '../../infra/container/memory-budget'
import { formatMemoryCapHint } from '../../infra/container/exit-reason'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { getGameInstanceById, updateGameInstanceRuntime } from '../../shared/db'
import { changeStartupPhase, isCurrentStartupTask, persistStartupTask, recordStartupSwapAdvice, refreshStartupProgress, type StartupTask } from './startup-state'
import { confirmedOom } from './memory-pressure'
import { emitPanelEvent } from '../notify/events'
import { buildModRollbackHintOnStartupFailure, recordGoodBootModVersions } from '../mod/mod-version-service'

type Shard = 'master' | 'caves'

/** 公网大厅旧记录未过期（E_ROWID_EXIST）时，默认额外宽限 600 秒避免误杀健康的从世界。 */
export const DEFAULT_LOBBY_RETRY_GRACE_SEC = 600

export function resolveLobbyRetryGraceSec(): number {
  const raw = readBrandEnv('BSP_LOBBY_RETRY_GRACE_SEC')?.trim()
  if (!raw) return DEFAULT_LOBBY_RETRY_GRACE_SEC
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_LOBBY_RETRY_GRACE_SEC
}

export async function runStartupMonitor(app: FastifyInstance, input: {
  task: StartupTask
  runtime: ContainerRuntime
  masterRef: ContainerRef
  cavesRef?: ContainerRef
  baselineRestarts: number | null
  startedAt: string
  waitSec: number
  isCancelled: () => boolean
  startupFailure: (shard?: Shard) => InstanceStartupDiagnosis | null
  /** 已就绪分片的日志只允许命中运行期致命错误（目前为 Lua）；登录失败不能停掉已就绪的世界。 */
  runtimeFatalFailure?: (shard?: Shard) => InstanceStartupDiagnosis | null
  probe: (ref: ContainerRef, shard: Shard, remoteShardId: string | undefined, context: { signal: AbortSignal, deadline: number }) => Promise<DstStartupProbe | null>
  startCaves?: () => Promise<{ ok: true, ref: ContainerRef, baselineRestarts?: number | null } | { ok: false, message: string, ref?: ContainerRef }>
  cleanup: (refs: ContainerRef[]) => Promise<void>
  protectOom?: (shard: Shard) => Promise<void>
  pollIntervalMs?: number
  publicLobby?: boolean
  lobbyRetryGraceSec?: number
  masterLogPath?: string
  /** 顺序监控任意从世界，最后由集群协调器统一标记成功。 */
  worldContext?: { primaryId: string, secondaryId?: string, complete: boolean }
}): Promise<void> {
  const { task, runtime } = input
  const context = input.worldContext
  if (context) {
    worldIdSchema.parse(context.primaryId)
    if (context.secondaryId) worldIdSchema.parse(context.secondaryId)
  }
  const absentSecondary: InstanceStartupSnapshot['caves'] = { state: 'disabled', memoryPeakMb: null }
  const stateFor = (shard: Shard): InstanceStartupSnapshot['master'] => {
    if (!context) return task.snapshot[shard]
    const id = shard === 'master' ? context.primaryId : context.secondaryId
    if (!id) return absentSecondary
    const state = task.snapshot.worlds?.[id]
    if (!state) throw new Error('启动任务缺少目标世界的检查点')
    return state
  }
  const idFor = (shard: Shard) => context ? shard === 'master' ? context.primaryId : context.secondaryId : shard
  const logFailure = (shard: Shard) => stateFor(shard).state === 'ready'
    ? input.runtimeFatalFailure?.(shard) ?? null
    : input.startupFailure(shard)
  const label = (shard: Shard) => context ? task.snapshot.worlds?.[idFor(shard) ?? '']?.displayName ?? '世界' : shard === 'master' ? '主世界' : '洞穴'
  const oomMessage = (shard: Shard, resources: RuntimeResourceSnapshot | null) => `${label(shard)}被内存不足终止${formatMemoryCapHint(resources?.memoryMaxMb)}，请检查分片额度与宿主机余量`
  const signal = task.controller.signal
  const cancelled = () => !isCurrentStartupTask(task) || input.isCancelled()
  let cavesRef = input.cavesRef
  let lastCheckpoint = Date.now()
  const restoredPhase = task.snapshot.phase
  const restoredDeadline = task.snapshot.phaseDeadlineAt
  const restoredPhaseStartedAt = task.snapshot.phaseStartedAt
  const restoredWorldId = task.snapshot.activeWorldId
  const preserveMasterPeak = stateFor('master').state === 'ready'
  let masterBaselineRestarts = stateFor('master').restartBaseline ?? input.baselineRestarts
  let cavesBaselineRestarts = stateFor('caves').restartBaseline ?? stateFor('caves').resources?.restarts ?? null
  const pollInterval = input.pollIntervalMs ?? 5000
  const probeController = new AbortController()
  const probeSignal = AbortSignal.any([signal, probeController.signal])
  const pendingProbes = new Map<string, Promise<{ value: DstStartupProbe | null }>>()

  // 只读查询不能让超时/取消卡在不可达的 user bus 或 Docker API 上。
  const bounded = async <T>(read: Promise<T>, deadline: number): Promise<T | null> => {
    let timer: NodeJS.Timeout | undefined
    let abort: () => void = () => {}
    try {
      return await Promise.race([read.catch(() => null), new Promise<null>((resolve) => {
        abort = () => resolve(null)
        signal.addEventListener('abort', abort, { once: true })
        timer = setTimeout(abort, Math.max(0, Math.min(deadline - Date.now(), pollInterval)))
        if (signal.aborted) abort()
      })])
    }
    finally { clearTimeout(timer); signal.removeEventListener('abort', abort) }
  }

  const queryShard = async (ref: ContainerRef, shard: Shard, deadline: number, remoteShardId?: string) => {
    const key = JSON.stringify([ref.id, shard, remoteShardId])
    let pending = pendingProbes.get(key)
    if (!pending) {
      pending = input.probe(ref, shard, remoteShardId, { signal: probeSignal, deadline })
        .then(value => ({ value }), () => ({ value: null }))
      pendingProbes.set(key, pending)
    }
    // 轮询只暂停等待，不丢弃尚未完成的本轮查询；继续检查进程、OOM 和取消。
    const result = await bounded(pending, deadline)
    if (result) pendingProbes.delete(key)
    return result?.value ?? null
  }

  const fail = async (
    code: string,
    message: string,
    raw = message,
    inspect?: ContainerInspect | null,
    sampledExitCode?: number | null,
    evidenceVersion?: InstanceStartupDiagnosis['evidenceVersion'],
  ) => {
    if (cancelled()) return
    const shard = context && !context.secondaryId ? 'master' : stateFor('master').state === 'ready' ? 'caves' : 'master'
    const keepMaster = shard === 'caves'
    const diagnosis: InstanceStartupDiagnosis = evidenceVersion ? { code, message, evidenceVersion } : { code, message }
    stateFor(shard).state = 'failed'
    stateFor(shard).diagnosis = { ...diagnosis }
    stateFor(shard).cleanupCompleted = false
    if (context) stateFor(shard).deadlineAt = null
    if (code === 'oom' && input.protectOom) { await input.protectOom(shard); return }
    const exitCode = sampledExitCode ?? inspect?.exitCode
    task.snapshot.diagnosis = { ...diagnosis }
    await changeStartupPhase(task, 'failed')
    if (cancelled()) return
    const exitDetails = [inspect?.exitResult ? `运行时结果：${inspect.exitResult}` : '', exitCode != null ? `退出码：${exitCode}` : ''].filter(Boolean).join('，')
    instanceConsoleLogStore.appendSystem(task.instanceId, `启动失败：${raw}${exitDetails ? `（${exitDetails}）` : ''}`)
    // 现场先持久化，再结束日志和清理本轮运行时。
    let cleaned = true
    try { await input.cleanup([...(cavesRef ? [cavesRef] : []), ...(!keepMaster ? [input.masterRef] : [])]) }
    catch (error) { cleaned = false; app.log.warn({ instanceId: task.instanceId, err: error }, '启动失败清理未完成') }
    if (cancelled()) return
    stateFor(shard).cleanupCompleted = cleaned
    await persistStartupTask(task)
    if (cancelled()) return
    await updateGameInstanceRuntime(task.instanceId, {
      status: keepMaster ? 'running' : 'error', ...(!keepMaster && cleaned ? { containerId: null, runtimePid: null, runtimeStartedAt: null } : {}),
      ...(!keepMaster ? { runtimeReadyAt: null } : {}), lastError: `${label(shard)}启动失败：${message}`, lastErrorPhase: 'runtime',
      runtimeWarning: message, runtimeFailureKind: code === 'oom' ? 'memory' : 'not_ready',
      ...(!keepMaster && exitCode != null ? { lastExitCode: exitCode } : {}),
      whereStartupTaskId: task.snapshot.taskId,
    })
    app.log.warn({ instanceId: task.instanceId, code, exitResult: inspect?.exitResult, exitCode }, message)
    const instance = await getGameInstanceById(task.instanceId)
    if (cancelled()) return
    const rollbackHint = await buildModRollbackHintOnStartupFailure(task.instanceId, instance?.installPath).catch(() => null)
    emitPanelEvent({ type: 'instance_exited_unexpectedly', subjectId: task.instanceId, subjectName: instance?.name ?? task.instanceId, severity: 'critical',
      occurrenceKey: `startup:${task.snapshot.taskId}:${idFor(shard)}`, at: task.snapshot.updatedAt,
      message: `${label(shard)}启动失败：${message}${keepMaster ? '；主世界继续运行' : ''}${rollbackHint ? `。${rollbackHint}` : ''}` })
  }

  const failConnection = (lobbyRetrying: boolean) => {
    const world = label('caves')
    if (stateFor('caves').masterConfirmation === 'unknown') {
      const lobbyDetail = lobbyRetrying ? '。主世界的 Klei 大厅注册反复失败（E_ROWID_EXIST）' : ''
      return fail('probe_unavailable', `${world}已加载，但未能在等待期限内确认主世界的连接状态${lobbyDetail}，请查看控制台`)
    }
    if (lobbyRetrying) {
      return fail('shard_connect_timeout', `${world}未能在等待期限内连接主世界：主世界的 Klei 大厅注册持续失败（E_ROWID_EXIST），请检查是否有其他服务器占用同一集群令牌或端口，或稍后重试`)
    }
    return fail('shard_connect_timeout', `${world}未能在 ${input.waitSec} 秒内连接主世界，请检查分片配置`)
  }

  const captureResources = (shard: Shard, resources: RuntimeResourceSnapshot | null, inspect: ContainerInspect | null, baseline: RuntimeResourceSnapshot | null) => {
    const known = resources && Object.entries(resources).some(([key, value]) => key !== 'measuredAt' && value != null)
    const inspected = inspect && !inspect.probeFailed ? inspect : null
    const exitEvidence = inspected?.exitCode != null && (inspected.exitCode !== 0 || !inspected.running || inspected.restarting)
    if (!known && !exitEvidence && inspected?.memPeakMb == null && inspected?.memOomKillCount == null && inspected?.oomKilled !== true && inspected?.exitResult !== 'oom-kill') return null
    const current = { ...(known ? resources! : emptyResourceSnapshot()) }
    if (inspected?.exitCode != null && (current.exitCode == null || inspected.exitCode !== 0)) current.exitCode = inspected.exitCode
    if (inspected?.memPeakMb != null) current.memoryPeakMb = Math.max(current.memoryPeakMb ?? 0, inspected.memPeakMb)
    if (inspected?.memOomKillCount != null) current.oomKillCount = Math.max(current.oomKillCount ?? 0, inspected.memOomKillCount)
    if (inspected?.oomKilled === true || inspected?.exitResult === 'oom-kill') current.oomKilled = true
    stateFor(shard).resources = current
    if (!preserveMasterPeak || shard !== 'master') {
      stateFor(shard).memoryPeakMb = Math.max(stateFor(shard).memoryPeakMb ?? 0, current.memoryPeakMb ?? 0, current.memoryCurrentMb ?? 0) || null
      stateFor(shard).memoryAndSwapPeakMb = Math.max(stateFor(shard).memoryAndSwapPeakMb ?? 0, current.memoryAndSwapPeakMb ?? 0) || null
      stateFor(shard).peakLimited ||= current.peakLimited === true
    }
    // 先保存现场增量，再判失败；失败报告不能沿用上一轮的 0 次 OOM。
    const reference = baseline ?? current
    stateFor(shard).resourceBaseline = reference
    const delta = (key: 'highEvents' | 'maxEvents' | 'oomKillCount' | 'throttledUsec' | 'restarts') =>
      current[key] == null || reference[key] == null ? null : Math.max(0, current[key]! - reference[key]!)
    stateFor(shard).resourceDeltas = { highEvents: delta('highEvents'), maxEvents: delta('maxEvents'),
      oomKillCount: baseline?.oomKillCount != null ? delta('oomKillCount') : current.oomKillCount,
      throttledUsec: delta('throttledUsec'), restarts: delta('restarts') }
    return current
  }
  const wasOomKilled = (resources: RuntimeResourceSnapshot | null, inspect: ContainerInspect | null, baseline: RuntimeResourceSnapshot | null) => {
    const changedIdentity = resources?.runtimeIdentity && baseline?.runtimeIdentity && resources.runtimeIdentity !== baseline.runtimeIdentity
    if (!changedIdentity && confirmedOom(resources, baseline)) return true
    return !!inspect && !inspect.probeFailed && (!inspect.running || inspect.restarting === true)
      && (inspect.oomKilled === true || inspect.exitResult === 'oom-kill' || resources?.oomKilled === true)
  }

  const progress = () => {
    refreshStartupProgress(task)
  }

  const diagnose = (resources: RuntimeResourceSnapshot | null, baseline: RuntimeResourceSnapshot | null, host: HostResourceSnapshot | null) => {
    const idle = (Date.now() - Date.parse(task.snapshot.lastProgressAt ?? task.snapshot.phaseStartedAt)) / 1000
    if (idle < 60) { task.snapshot.diagnosis = null; return }
    let diagnosis = { code: 'no_recent_progress', message: '暂未看到新的加载进展，仍在等待；可打开控制台查看' }
    if (idle >= 120) {
      if ((resources?.memoryPressureFullAvg10 ?? 0) >= 20
        || (resources?.highEvents != null && baseline?.highEvents != null && resources.highEvents > baseline.highEvents)) {
        diagnosis = { code: 'memory_reclaim', message: '内存回收正在拖慢加载，请检查实际软限、硬限及 swap 余量' }
      }
      else if (resources?.maxEvents != null && baseline?.maxEvents != null && resources.maxEvents > baseline.maxEvents) {
        diagnosis = { code: 'memory_limit_pressure', message: '分片正在触及内存硬限并回收，可在服务器 panel.env 调整下次启动上限' }
      }
      else if (host?.source !== 'unknown' && host?.availableMb != null && host.swapFreeMb != null && host.availableMb + host.swapFreeMb < 512) {
        diagnosis = { code: 'host_memory_pressure', message: '宿主机内存与 swap 余量偏低，请停止其他实例或按通知中的命令追加 swap' }
      }
      else if (resources?.throttledUsec != null && baseline?.throttledUsec != null && resources.throttledUsec > baseline.throttledUsec) {
        diagnosis = { code: 'cpu_throttled', message: '分片 CPU 配额发生节流，请结合控制台进展检查 CPU 配额' }
      }
    }
    task.snapshot.diagnosis = diagnosis
  }

  const waitShard = async (ref: ContainerRef, shard: Shard, baselineRestarts: number | null): Promise<boolean> => {
    const phase = shard === 'master' ? 'master_loading' : context?.secondaryId && context.secondaryId !== 'caves' ? 'world_loading' : 'caves_loading'
    const sameWorld = !context || restoredWorldId === idFor(shard)
    const resuming = context && stateFor(shard).deadlineAt != null || sameWorld && (restoredPhase === phase || (shard === 'caves' && restoredPhase === 'connecting'))
    const phaseDeadline = context ? stateFor(shard).deadlineAt : (task.snapshot.phase === phase || (shard === 'caves' && task.snapshot.phase === 'connecting')) ? task.snapshot.phaseDeadlineAt : null
    const baseDeadline = phaseDeadline ? Date.parse(phaseDeadline) : resuming && restoredDeadline ? Date.parse(restoredDeadline) : Date.now() + input.waitSec * 1000
    let deadline = baseDeadline
    const lobbyRetryGraceSec = input.lobbyRetryGraceSec ?? resolveLobbyRetryGraceSec()
    const phaseStartedMs = Date.parse(resuming ? restoredPhaseStartedAt : new Date().toISOString())
    const maxLobbyDeadline = Number.isFinite(phaseStartedMs)
      ? Math.max(baseDeadline, phaseStartedMs + (input.waitSec + lobbyRetryGraceSec) * 1000)
      : baseDeadline + lobbyRetryGraceSec * 1000
    if (!resuming) task.snapshot.lastProgressAt = new Date().toISOString()
    if (context) task.snapshot.activeWorldId = idFor(shard)
    if (context) stateFor(shard).deadlineAt = new Date(deadline).toISOString()
    stateFor(shard).state = 'loading'
    await changeStartupPhase(task, resuming && restoredPhase === 'connecting' ? 'connecting' : phase, new Date(deadline).toISOString())
    if (resuming) task.snapshot.phaseStartedAt = restoredPhaseStartedAt
    let baseline = stateFor(shard).resourceBaseline ?? stateFor(shard).resources ?? null
    let responded = resuming && (restoredPhase === 'connecting' || stateFor(shard).loadingPhase === 'connecting')
    let worldSeen = responded
    const checkpoint = stateFor(shard)
    if (!resuming) delete checkpoint.masterConfirmation
    let lobbyRetrying = input.publicLobby === true && resuming && sameWorld
      && task.snapshot.diagnosis?.code === 'shard_lobby_registration_retry'
    const lobbyStartedAt = stateFor('master').startedAt ?? input.startedAt
    let pendingLobbyRead: Promise<{ state: Awaited<ReturnType<typeof readStartupLobbyRegistration>> }> | undefined
    const readLobby = async () => {
      pendingLobbyRead ??= readStartupLobbyRegistration(runtime, input.masterRef, lobbyStartedAt, input.masterLogPath)
        .then(state => ({ state }), () => ({ state: null }))
      const read = await bounded(pendingLobbyRead, deadline)
      if (!read) return
      pendingLobbyRead = undefined
      if (read.state === 'retrying') {
        lobbyRetrying = true
      }
      else if (read.state === 'registered' || read.state === 'idle') {
        lobbyRetrying = false
        if (task.snapshot.diagnosis?.code === 'shard_lobby_registration_retry') {
          task.snapshot.diagnosis = null
        }
      }
    }
    while (Date.now() < deadline && !cancelled()) {
      const tick = Date.now()
      const masterFailure = shard === 'caves' ? logFailure('master') : null
      if (masterFailure) {
        stateFor('master').state = 'failed'
        await fail(masterFailure.code, masterFailure.message, masterFailure.message, undefined, undefined, masterFailure.evidenceVersion)
        return false
      }
      const startupFailure = logFailure(shard)
      if (startupFailure) {
        stateFor(shard).state = 'failed'
        await fail(startupFailure.code, startupFailure.message, startupFailure.message, undefined, undefined, startupFailure.evidenceVersion)
        return false
      }
      let inspect: ContainerInspect | null = null
      let resources: RuntimeResourceSnapshot | null = null
      const results = await Promise.allSettled([
        bounded(runtime.inspect(ref), deadline), bounded(sampleRuntimeResources(runtime, ref, Math.min(4500, pollInterval * .9)), deadline),
        shard === 'caves' ? bounded(runtime.inspect(input.masterRef), deadline) : Promise.resolve(null),
        shard === 'caves' ? bounded(sampleRuntimeResources(runtime, input.masterRef, Math.min(4500, pollInterval * .9)), deadline) : Promise.resolve(null),
        bounded(sampleHostResources(runtime), deadline),
      ])
      if (cancelled()) return false
      if (results[0].status === 'fulfilled') inspect = results[0].value
      if (results[1].status === 'fulfilled') resources = results[1].value
      const master = results[2].status === 'fulfilled' ? results[2].value : null
      const host = results[4].status === 'fulfilled' ? results[4].value : null
      // 游戏已开始加载，其占用已扣入 MemAvailable；只检查当前 512 MiB 安全余量。
      await recordStartupSwapAdvice(task, host, 512)
      const masterBaseline = stateFor('master').resourceBaseline ?? stateFor('master').resources ?? null
      const masterResources = shard === 'caves' ? captureResources('master', results[3].status === 'fulfilled' ? results[3].value : null, master, masterBaseline) : null
      if (inspect && !inspect.probeFailed) {
        baselineRestarts ??= inspect.restarts ?? 0
        if (shard === 'master') masterBaselineRestarts = baselineRestarts
        if (stateFor(shard).restartBaseline !== baselineRestarts) {
          stateFor(shard).restartBaseline = baselineRestarts
          await persistStartupTask(task)
        }
      }
      if (master && !master.probeFailed) {
        masterBaselineRestarts ??= master.restarts ?? 0
        if (stateFor('master').restartBaseline !== masterBaselineRestarts) {
          stateFor('master').restartBaseline = masterBaselineRestarts
          await persistStartupTask(task)
        }
      }
      if (cancelled()) return false
      resources = captureResources(shard, resources, inspect, baseline)
      if (context && inspect && !inspect.probeFailed && (inspect.id !== ref.id || ref.runtimeIdentity && ref.runtimeIdentity !== inspect.runtimeIdentity)) {
        stateFor(shard).state = 'failed'; await fail('runtime_changed', `${label(shard)}的运行轮次已改变，请先停止实例再重新启动`); return false
      }
      if (wasOomKilled(resources, inspect, baseline)) { stateFor(shard).state = 'failed'; await fail('oom', oomMessage(shard, resources), undefined, inspect, resources?.exitCode); return false }
      if (inspect && !inspect.probeFailed && (!inspect.running || inspect.restarting || (inspect.restarts ?? 0) > (baselineRestarts ?? 0))) {
        stateFor(shard).state = 'failed'; await fail('shard_exited', `${label(shard)}在加载期间退出或重启，请查看控制台`, undefined, inspect, resources?.exitCode); return false
      }
      if (wasOomKilled(masterResources, master, masterBaseline)) {
        stateFor('master').state = 'failed'; await fail('oom', oomMessage('master', masterResources), undefined, master, masterResources?.exitCode); return false
      }
      if (master && !master.probeFailed && (!master.running || master.restarting || (master.restarts ?? 0) > (masterBaselineRestarts ?? 0))) {
        stateFor('master').state = 'failed'; await fail('master_exited', `${label('master')}在${label('caves')}加载期间退出或重启`, undefined, master, masterResources?.exitCode); return false
      }
      // baseline 必须保留本轮首次计数，当前值覆盖它会漏掉累计回收/OOM。
      baseline ??= resources
      progress()
      let confirmation: boolean | null = null
      if (inspect?.running && !inspect.probeFailed) {
        const probe = await queryShard(ref, shard, deadline)
        if (cancelled()) return false
        if (probe) stateFor(shard).lastProbe = { ...probe, at: new Date().toISOString() }
        responded ||= probe !== null
        worldSeen ||= probe?.worldReady === true
        let connected = shard === 'master'
        if (shard === 'caves' && probe?.worldReady && probe.shardId) {
          const masterProbe = await queryShard(input.masterRef, 'master', deadline, probe.shardId)
          if (cancelled()) return false
          if (masterProbe) stateFor('master').lastProbe = { ...masterProbe, at: new Date().toISOString() }
          confirmation = masterProbe?.worldReady === true ? masterProbe.remoteConnected : null
          connected = confirmation === true
        }
        if (Date.now() < deadline && probe?.worldReady && connected) {
          stateFor(shard).state = 'ready'
          stateFor(shard).readyAt = new Date().toISOString()
          stateFor(shard).diagnosis = null
          delete checkpoint.masterConfirmation
          if (context) { stateFor(shard).deadlineAt = null; delete stateFor(shard).loadingPhase }
          task.snapshot.diagnosis = null
          await persistStartupTask(task)
          return true
        }
      }
      const awaitingConnection = shard === 'caves' && worldSeen
      if (awaitingConnection) {
        if (confirmation === null && Date.now() >= deadline && checkpoint.masterConfirmation === 'missing') break
        if (input.publicLobby) await readLobby()
        if (cancelled()) return false
      }
      diagnose(resources, baseline, host)
      if (awaitingConnection) {
        checkpoint.masterConfirmation = confirmation === false ? 'missing' : 'unknown'
        let deadlineExtended = false
        if (lobbyRetrying) {
          if (lobbyRetryGraceSec > 0 && deadline < maxLobbyDeadline) {
            deadline = maxLobbyDeadline
            if (context) checkpoint.deadlineAt = new Date(deadline).toISOString()
            deadlineExtended = true
          }
          task.snapshot.diagnosis = { code: 'shard_lobby_registration_retry', message: `主世界正在等待 Klei 大厅释放旧记录（E_ROWID_EXIST），${label(shard)}已就绪待连接，无需手动干预` }
        }
        if (task.snapshot.phase !== 'connecting' || deadlineExtended) {
          if (context) checkpoint.loadingPhase = 'connecting'
          await changeStartupPhase(task, 'connecting', new Date(deadline).toISOString())
        }
      }
      task.snapshot.updatedAt = new Date().toISOString()
      if (Date.now() - lastCheckpoint >= 30_000) { lastCheckpoint = Date.now(); await persistStartupTask(task) }
      try { await sleep(Math.max(1, Math.min(tick + pollInterval, deadline) - Date.now()), undefined, { signal }) }
      catch { if (signal.aborted) return false; throw new Error('启动等待中断') }
    }
    if (cancelled()) return false
    stateFor(shard).state = 'failed'
    if (shard === 'caves' && worldSeen) {
      await failConnection(lobbyRetrying)
      return false
    }
    const code = !responded ? 'probe_unavailable' : context ? 'world_loading_timeout' : `${shard}_loading_timeout`
    await fail(code, !responded ? `${label(shard)}等待就绪超时（${input.waitSec} 秒），未收到有效游戏查询响应，请查看控制台`
      : `等待${label(shard)}就绪超时（${input.waitSec} 秒），请检查控制台和服务器配置`)
    return false
  }

  try {
    // 恢复时即使主世界曾就绪，也必须再次确认活着且可查询；原洞穴 deadline 不重置。
    if (stateFor('master').state === 'ready') {
      const checkpointDeadline = context ? (context.secondaryId ? stateFor('caves').deadlineAt : stateFor('master').deadlineAt) : restoredDeadline
      const deadline = checkpointDeadline ? Date.parse(checkpointDeadline) : Date.now() + input.waitSec * 1000
      while (!cancelled()) {
        const [inspect, sampled] = await Promise.all([
          bounded(runtime.inspect(input.masterRef), deadline), bounded(runtime.resourceSnapshot?.(input.masterRef) ?? Promise.resolve(null), deadline),
        ])
        if (cancelled()) return
        const baseline = stateFor('master').resourceBaseline ?? stateFor('master').resources ?? null
        if (context && inspect && !inspect.probeFailed && (inspect.id !== input.masterRef.id || input.masterRef.runtimeIdentity && input.masterRef.runtimeIdentity !== inspect.runtimeIdentity)) {
          stateFor('master').state = 'failed'; await fail('runtime_changed', '主世界运行轮次已改变，请先停止实例再重新启动'); return
        }
        const resources = captureResources('master', sampled, inspect, baseline)
        if (inspect && !inspect.probeFailed) masterBaselineRestarts ??= inspect.restarts ?? 0
        if (inspect && !inspect.probeFailed && stateFor('master').restartBaseline !== masterBaselineRestarts) {
          stateFor('master').restartBaseline = masterBaselineRestarts
          await persistStartupTask(task)
        }
        if (cancelled()) return
        if (wasOomKilled(resources, inspect, baseline)) {
          stateFor('master').state = 'failed'; await fail('oom', oomMessage('master', resources), undefined, inspect, resources?.exitCode); return
        }
        if (inspect && !inspect.probeFailed && (!inspect.running || inspect.restarting || (inspect.restarts ?? 0) > (masterBaselineRestarts ?? 0))) {
          stateFor('master').state = 'failed'; await fail('master_exited', '恢复启动时主世界已退出或重启', undefined, inspect, resources?.exitCode); return
        }
        const probe = inspect?.running && !inspect.probeFailed ? await queryShard(input.masterRef, 'master', deadline) : null
        if (cancelled()) return
        if (probe) stateFor('master').lastProbe = { at: new Date().toISOString(), worldReady: probe.worldReady, shardId: probe.shardId ?? null, remoteConnected: probe.remoteConnected ?? null }
        if (Date.now() < deadline && probe?.worldReady) break
        if (Date.now() >= deadline) {
          if (restoredPhase === 'connecting' && (!context || restoredWorldId === context.secondaryId)) {
            await failConnection(input.publicLobby === true && task.snapshot.diagnosis?.code === 'shard_lobby_registration_retry')
          }
          else await fail('probe_unavailable', '恢复启动超过原等待期限，请检查分片与查询通道')
          return
        }
        await sleep(Math.min(pollInterval, deadline - Date.now()), undefined, { signal }).catch(() => {})
      }
    }
    if (stateFor('master').state !== 'ready') {
      if (!await waitShard(input.masterRef, 'master', masterBaselineRestarts)) return
      if (cancelled()) return
      await updateGameInstanceRuntime(task.instanceId, { runtimeReadyAt: new Date().toISOString(), runtimeFailureKind: null, whereStartupTaskId: task.snapshot.taskId })
    }
    if (input.startCaves || cavesRef) {
      if (!cavesRef) {
        if (cancelled()) return
        const resuming = (!context || restoredWorldId === context.secondaryId) && (restoredPhase === 'caves_loading' || restoredPhase === 'world_loading' || restoredPhase === 'connecting')
        const deadline = context && stateFor('caves').deadlineAt || (resuming ? restoredDeadline : new Date(Date.now() + input.waitSec * 1000).toISOString())
        if (context) task.snapshot.activeWorldId = context.secondaryId
        if (context) stateFor('caves').deadlineAt = deadline
        await changeStartupPhase(task, context?.secondaryId && context.secondaryId !== 'caves' ? 'world_loading' : 'caves_loading', deadline)
        const result = await input.startCaves!()
        cavesRef = result.ref
        if (result.ok) {
          cavesRef = result.ref
          cavesBaselineRestarts = result.baselineRestarts ?? null
          stateFor('caves').restartBaseline = cavesBaselineRestarts
          await persistStartupTask(task)
        }
        if (cancelled()) return
        if (!result.ok) { await fail(context ? 'world_start_failed' : 'caves_start_failed', `${label('caves')}启动失败：${result.message}`, result.message); return }
      }
      if (!cavesRef || !await waitShard(cavesRef, 'caves', cavesBaselineRestarts)) return
    }
    else if (task.snapshot.target !== 'master') stateFor('caves').state = 'disabled'
    if (cancelled()) return
    task.snapshot.diagnosis = null
    if (context?.complete === false) { await persistStartupTask(task); return }
    await changeStartupPhase(task, 'ready')
    if (!cancelled()) {
      instanceConsoleLogStore.appendSystem(task.instanceId, task.snapshot.target === 'master' ? '主世界已就绪' : task.snapshot.target === 'caves' ? '洞穴已就绪并连接主世界' : '实例已就绪，所有启用的分片已完成加载和连接')
      void getGameInstanceById(task.instanceId)
        .then(inst => recordGoodBootModVersions(task.instanceId, inst?.installPath))
        .catch(() => {})
    }
  }
  catch (error) {
    if (!cancelled()) await fail('startup_internal_error', '启动监控发生异常，请查看控制台', String(error))
  }
  finally { probeController.abort() }
}
