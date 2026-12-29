import type { FastifyInstance } from 'fastify'
import {
  DEFAULT_CRASH_RECOVERY_CONFIG,
  DEFAULT_CRASH_RECOVERY_STATE,
  type CrashRecoveryConfig,
  type CrashRecoveryHistoryEntry,
  type CrashRecoveryOutcome,
  type CrashRecoveryState,
} from '../../../../shared/contracts/crash-recovery'
import {
  getGameInstanceById,
  updateInstanceCrashRecoveryConfig,
  updateInstanceCrashRecoveryState,
  type DbGameInstance,
} from '../../shared/db/index'
import { needsInstanceContentRecovery } from '../../shared/instance-content/operation'
import { emitPanelEvent } from '../notify/events'
import { isInstanceContainerRunning, isInstanceStopping } from './container-lifecycle'
import { buildInternalInstanceRequest } from './instance-plugin-ops'
import { isInstallJobActive } from './install-service'
import { handleInstanceStart } from './instance-start-service'
import { isScheduledUpdateActive } from './scheduled-update'
import { instanceStartSource } from './start-source'
import { getStartupSnapshot, startupIsActive, waitForStartupTask } from './startup-state'
import { startSingleManagedWorld } from './world-start-service'

const MAX_HISTORY_ENTRIES = 10

export interface CrashRecoveryExitInput {
  instanceId: string
  /** 'all' / 'master' 表示整实例拉起；'caves' 表示仅拉洞穴；其他字符串表示多世界从世界 worldId */
  target: 'all' | 'master' | 'caves' | (string & {})
  targetLabel: string
  reason: string
  isOom?: boolean
  /** 用于防 60s 对账轮询对同一次崩溃重复计次 */
  crashKey?: string
}

export interface CrashRecoveryStartResult {
  ok: boolean
  taskId?: string
  message?: string
}

export interface CrashRecoveryHooks {
  startTarget?: (
    app: FastifyInstance,
    instance: DbGameInstance,
    target: string,
  ) => Promise<CrashRecoveryStartResult>
  waitStartup?: (instanceId: string, taskId: string) => Promise<{ ok: boolean, message?: string }>
  isMasterRunning?: (instanceId: string) => Promise<boolean>
  now?: () => number
  scheduleTimer?: (fn: () => void, delayMs: number) => NodeJS.Timeout
}

interface ActiveSchedule {
  timer: NodeJS.Timeout | null
  inFlight: boolean
  target: string
  targetLabel: string
  reason: string
  crashKey?: string
}

const activeSchedules = new Map<string, ActiveSchedule>()
/** 手动停服 / 计划停服 / 删服保护集合：置位期间绝不抢开，直到下次手动启停或清理 */
const manualStopGuards = new Set<string>()
/** 记录同实例最近一次受理的 crashKey，防止轮询重复触发 */
const lastHandledCrashKeys = new Map<string, string>()

let customHooks: CrashRecoveryHooks = {}

export function setCrashRecoveryHooksForTest(hooks: CrashRecoveryHooks): void {
  customHooks = hooks
}

export function resetCrashRecoveryForTest(): void {
  stopCrashRecoveryService()
  manualStopGuards.clear()
  lastHandledCrashKeys.clear()
  customHooks = {}
}

export function stopCrashRecoveryService(): void {
  for (const entry of activeSchedules.values()) {
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
  }
  activeSchedules.clear()
}

export function resolveCrashRecoveryConfig(instance: Pick<DbGameInstance, 'crashRecoveryConfig'>): CrashRecoveryConfig {
  return instance.crashRecoveryConfig ?? { ...DEFAULT_CRASH_RECOVERY_CONFIG, backoffSeconds: [...DEFAULT_CRASH_RECOVERY_CONFIG.backoffSeconds] }
}

export function resolveCrashRecoveryState(instance: Pick<DbGameInstance, 'crashRecoveryState'>): CrashRecoveryState {
  return instance.crashRecoveryState ?? { ...DEFAULT_CRASH_RECOVERY_STATE, history: [] }
}

function nowMs(): number {
  return customHooks.now ? customHooks.now() : Date.now()
}

function appendHistory(
  state: CrashRecoveryState,
  entry: CrashRecoveryHistoryEntry,
): CrashRecoveryHistoryEntry[] {
  return [entry, ...state.history].slice(0, MAX_HISTORY_ENTRIES)
}

function isWholeInstanceTarget(target: string): boolean {
  return target === 'all' || target === 'master'
}

function hasTargetProtectionStop(instance: DbGameInstance, target: string): boolean {
  if (instance.runtimeFailureKind === 'memory_protection') return true
  if (target === 'caves') return Boolean(instance.lastStartupReport?.caves?.protectionStop)
  if (!isWholeInstanceTarget(target)) {
    return Boolean(instance.lastStartupReport?.worlds?.[target]?.protectionStop)
  }
  return Boolean(instance.lastStartupReport?.protectionStop)
}

function isBlockedByMaintenanceOrManual(instance: DbGameInstance): string | null {
  if (manualStopGuards.has(instance.id)) return '实例已由人工或计划任务停止，不自动拉起'
  if (isInstanceStopping(instance.id)) return '实例正在停止中，不自动拉起'
  if (isInstallJobActive(instance.id) || instance.status === 'installing' || instance.status === 'pending_install') {
    return '实例正在安装或更新游戏文件，不自动拉起'
  }
  if (isScheduledUpdateActive(instance.id)) return '实例正在执行定时更新，不自动拉起'
  if (startupIsActive(getStartupSnapshot(instance.id, instance.lastStartupReport))) return '实例正在启动队列中，不重复拉起'
  if (needsInstanceContentRecovery(instance.id)) return '实例处于内容事务待恢复状态，不自动拉起'
  return null
}

function clearPendingTimer(instanceId: string): void {
  const existing = activeSchedules.get(instanceId)
  if (existing?.timer) {
    clearTimeout(existing.timer)
    existing.timer = null
  }
  activeSchedules.delete(instanceId)
}

/** 标记手动停服或计划停服：立即取消挂起的自动拉起计时器并阻止抢开 */
export async function markInstanceManualStop(instanceId: string): Promise<void> {
  manualStopGuards.add(instanceId)
  clearPendingTimer(instanceId)
  const current = await getGameInstanceById(instanceId)
  if (!current?.crashRecoveryState) return
  const prev = resolveCrashRecoveryState(current)
  if (prev.status !== 'idle' || prev.attemptCount > 0 || prev.nextRetryAt !== null) {
    await updateInstanceCrashRecoveryState(instanceId, {
      ...prev,
      status: 'idle',
      attemptCount: 0,
      target: null,
      targetLabel: null,
      nextRetryAt: null,
    })
  }
}

/** 人工启动/重启前清除手动停服标记并重置崩溃恢复计数器 */
export async function clearInstanceManualStopAndReset(instanceId: string): Promise<void> {
  manualStopGuards.delete(instanceId)
  lastHandledCrashKeys.delete(instanceId)
  clearPendingTimer(instanceId)
  const current = await getGameInstanceById(instanceId)
  if (!current?.crashRecoveryState) return
  const prev = resolveCrashRecoveryState(current)
  if (prev.status !== 'idle' || prev.attemptCount > 0 || prev.nextRetryAt !== null) {
    await updateInstanceCrashRecoveryState(instanceId, {
      ...prev,
      status: 'idle',
      attemptCount: 0,
      target: null,
      targetLabel: null,
      nextRetryAt: null,
    })
  }
}

/** 计划重启/更新/维护等受控动作执行期间临时取消挂起的自动拉起，但不永久锁死 */
export function suspendCrashRecoveryForManagedAction(instanceId: string): void {
  manualStopGuards.add(instanceId)
  clearPendingTimer(instanceId)
}

export function resumeCrashRecoveryAfterManagedAction(instanceId: string): void {
  manualStopGuards.delete(instanceId)
}

/** 读取并更新实例崩溃自动恢复配置 */
export async function saveCrashRecoveryConfig(
  instanceId: string,
  patch: Partial<CrashRecoveryConfig>,
): Promise<{ config: CrashRecoveryConfig, state: CrashRecoveryState } | null> {
  const current = await getGameInstanceById(instanceId)
  if (!current) return null
  const prevConfig = resolveCrashRecoveryConfig(current)
  const nextConfig: CrashRecoveryConfig = {
    enabled: patch.enabled ?? prevConfig.enabled,
    maxAttempts: patch.maxAttempts ?? prevConfig.maxAttempts,
    backoffSeconds: patch.backoffSeconds ?? prevConfig.backoffSeconds,
    stableResetMinutes: patch.stableResetMinutes ?? prevConfig.stableResetMinutes,
  }
  await updateInstanceCrashRecoveryConfig(instanceId, nextConfig)
  if (!nextConfig.enabled) {
    clearPendingTimer(instanceId)
    const prevState = resolveCrashRecoveryState(current)
    if (prevState.status === 'scheduled' || prevState.nextRetryAt) {
      await updateInstanceCrashRecoveryState(instanceId, {
        ...prevState,
        status: 'idle',
        nextRetryAt: null,
      })
    }
  }
  const updated = (await getGameInstanceById(instanceId)) ?? current
  return {
    config: resolveCrashRecoveryConfig(updated),
    state: resolveCrashRecoveryState(updated),
  }
}

async function defaultStartTarget(
  app: FastifyInstance,
  instance: DbGameInstance,
  target: string,
): Promise<CrashRecoveryStartResult> {
  const isManagedWorlds = Boolean(instance.lastStartupReport?.worlds)
  if (isManagedWorlds && !isWholeInstanceTarget(target)) {
    return startSingleManagedWorld(app, instance, target)
  }
  const requestTarget = target === 'caves' ? 'caves' : undefined
  const res = await instanceStartSource.run('automatic', () =>
    handleInstanceStart(
      app,
      buildInternalInstanceRequest(instance.id, 'crash-recovery'),
      { skipAuth: true, ...(requestTarget ? { target: requestTarget } : {}) },
    ),
  )
  if ('error' in res && res.error) {
    return { ok: false, message: res.error }
  }
  const taskId = typeof res.data?.taskId === 'string' ? res.data.taskId : undefined
  return { ok: true, taskId }
}

async function defaultWaitStartup(instanceId: string, taskId: string): Promise<{ ok: boolean, message?: string }> {
  const snapshot = await waitForStartupTask(instanceId, taskId)
  if (!snapshot) {
    return { ok: true }
  }
  if (snapshot.status === 'success') {
    return { ok: true }
  }
  return {
    ok: false,
    message: snapshot.diagnosis?.message ?? '自动拉起后未能就绪',
  }
}

async function defaultIsMasterRunning(instanceId: string): Promise<boolean> {
  return isInstanceContainerRunning(instanceId, 'master')
}

function scheduleDelay(fn: () => void, delayMs: number): NodeJS.Timeout {
  if (customHooks.scheduleTimer) {
    return customHooks.scheduleTimer(fn, delayMs)
  }
  const timer = setTimeout(fn, delayMs)
  if (typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') {
    timer.unref()
  }
  return timer
}

function emitRecoveryEvent(
  instance: Pick<DbGameInstance, 'id' | 'name'>,
  severity: 'info' | 'warning' | 'critical',
  message: string,
  occurrenceKey: string,
  at: string,
): void {
  emitPanelEvent({
    type: 'instance_exited_unexpectedly',
    subjectId: instance.id,
    subjectName: instance.name,
    severity,
    message,
    at,
    occurrenceKey,
  })
}

async function recordStateAndNotify(
  instance: DbGameInstance,
  nextState: CrashRecoveryState,
  notify?: { severity: 'info' | 'warning' | 'critical', message: string, occurrenceKey: string, at: string },
): Promise<void> {
  await updateInstanceCrashRecoveryState(instance.id, nextState)
  if (notify) {
    emitRecoveryEvent(instance, notify.severity, notify.message, notify.occurrenceKey, notify.at)
  }
}

/**
 * 安排或拒绝一次分片崩溃自动恢复。
 * 返回 true 表示已接管自动恢复计划；false 表示按策略跳过（关闭、OOM、手动停服或超限）。
 */
export async function handleShardUnexpectedExit(
  app: FastifyInstance,
  input: CrashRecoveryExitInput,
): Promise<boolean> {
  const instance = await getGameInstanceById(input.instanceId)
  if (!instance) return false

  const config = resolveCrashRecoveryConfig(instance)
  if (!config.enabled) return false

  if (input.crashKey && lastHandledCrashKeys.get(instance.id) === input.crashKey) {
    return false
  }

  const prevState = resolveCrashRecoveryState(instance)
  const atIso = new Date(nowMs()).toISOString()

  if (input.isOom || hasTargetProtectionStop(instance, input.target)) {
    const message = `${input.targetLabel}因内存保护停止，已跳过自动恢复，请检查内存后再手动启动`
    const nextState: CrashRecoveryState = {
      ...prevState,
      status: 'idle',
      nextRetryAt: null,
      lastCrashAt: atIso,
      lastOutcome: 'skipped',
      lastMessage: message,
      history: appendHistory(prevState, {
        at: atIso,
        target: input.target,
        targetLabel: input.targetLabel,
        attempt: prevState.attemptCount,
        outcome: 'skipped',
        message,
      }),
    }
    await updateInstanceCrashRecoveryState(instance.id, nextState)
    return false
  }

  const blockReason = isBlockedByMaintenanceOrManual(instance)
  if (blockReason) {
    return false
  }

  const existing = activeSchedules.get(instance.id)
  if (existing) {
    // 已有从世界恢复在途时，如果主世界也崩了则升级为整实例恢复；否则不重复排程
    if (isWholeInstanceTarget(input.target) && !isWholeInstanceTarget(existing.target) && !existing.inFlight) {
      clearPendingTimer(instance.id)
    }
    else {
      return false
    }
  }

  if (input.crashKey) {
    lastHandledCrashKeys.set(instance.id, input.crashKey)
  }

  return scheduleNextAttempt(app, instance, config, prevState, input, atIso)
}

async function scheduleNextAttempt(
  app: FastifyInstance,
  instance: DbGameInstance,
  config: CrashRecoveryConfig,
  prevState: CrashRecoveryState,
  input: CrashRecoveryExitInput,
  atIso: string,
): Promise<boolean> {
  if (prevState.attemptCount >= config.maxAttempts) {
    const message = `实例「${instance.name}」的${input.targetLabel}连续崩溃已达上限（${config.maxAttempts}/${config.maxAttempts} 次），已停止自动恢复，请人工排查`
    const exhaustedState: CrashRecoveryState = {
      ...prevState,
      status: 'exhausted',
      target: input.target,
      targetLabel: input.targetLabel,
      nextRetryAt: null,
      lastCrashAt: atIso,
      lastOutcome: 'exhausted',
      lastMessage: message,
      history: appendHistory(prevState, {
        at: atIso,
        target: input.target,
        targetLabel: input.targetLabel,
        attempt: prevState.attemptCount,
        outcome: 'exhausted',
        message,
      }),
    }
    await recordStateAndNotify(instance, exhaustedState, {
      severity: 'critical',
      message,
      occurrenceKey: `crash-recovery:exhausted:${instance.id}:${atIso}`,
      at: atIso,
    })
    app.log.warn({ instanceId: instance.id, target: input.target, maxAttempts: config.maxAttempts }, message)
    return false
  }

  const nextAttempt = prevState.attemptCount + 1
  const delaySec = config.backoffSeconds[Math.min(prevState.attemptCount, config.backoffSeconds.length - 1)]
    ?? config.backoffSeconds[config.backoffSeconds.length - 1]
    ?? 15
  const nextRetryAt = new Date(nowMs() + delaySec * 1000).toISOString()
  const message = `检测到${input.targetLabel}异常退出，将在 ${delaySec} 秒后自动拉起（第 ${nextAttempt}/${config.maxAttempts} 次）`

  const scheduledState: CrashRecoveryState = {
    ...prevState,
    status: 'scheduled',
    attemptCount: nextAttempt,
    target: input.target,
    targetLabel: input.targetLabel,
    nextRetryAt,
    lastCrashAt: atIso,
    lastOutcome: 'scheduled',
    lastMessage: message,
    history: appendHistory(prevState, {
      at: atIso,
      target: input.target,
      targetLabel: input.targetLabel,
      attempt: nextAttempt,
      outcome: 'scheduled',
      message,
    }),
  }

  const entry: ActiveSchedule = {
    timer: null,
    inFlight: false,
    target: input.target,
    targetLabel: input.targetLabel,
    reason: input.reason,
    crashKey: input.crashKey,
  }
  activeSchedules.set(instance.id, entry)

  await recordStateAndNotify(instance, scheduledState, {
    severity: 'warning',
    message: `实例「${instance.name}」${message}`,
    occurrenceKey: `crash-recovery:scheduled:${instance.id}:${nextAttempt}:${atIso}`,
    at: atIso,
  })
  app.log.warn({ instanceId: instance.id, target: input.target, attempt: nextAttempt, delaySec }, message)

  entry.timer = scheduleDelay(() => {
    entry.timer = null
    void executeScheduledRecovery(app, instance.id, entry, nextAttempt)
  }, delaySec * 1000)

  return true
}

async function executeScheduledRecovery(
  app: FastifyInstance,
  instanceId: string,
  entry: ActiveSchedule,
  attempt: number,
): Promise<void> {
  if (activeSchedules.get(instanceId) !== entry) return
  entry.inFlight = true
  try {
    const current = await getGameInstanceById(instanceId)
    if (!current) {
      activeSchedules.delete(instanceId)
      return
    }
    const config = resolveCrashRecoveryConfig(current)
    const state = resolveCrashRecoveryState(current)
    if (!config.enabled) {
      activeSchedules.delete(instanceId)
      return
    }

    const blockReason = hasTargetProtectionStop(current, entry.target)
      ? '实例已触发内存保护停机，取消本次自动恢复'
      : isBlockedByMaintenanceOrManual(current)
    if (blockReason) {
      const atIso = new Date(nowMs()).toISOString()
      await updateInstanceCrashRecoveryState(instanceId, {
        ...state,
        status: 'idle',
        nextRetryAt: null,
        lastOutcome: 'skipped',
        lastMessage: blockReason,
        history: appendHistory(state, {
          at: atIso,
          target: entry.target,
          targetLabel: entry.targetLabel,
          attempt,
          outcome: 'skipped',
          message: blockReason,
        }),
      })
      activeSchedules.delete(instanceId)
      return
    }

    // 仅拉洞穴/从世界时，必须确认主世界仍在运行（防主世界后续停机时乱拉从世界）
    if (!isWholeInstanceTarget(entry.target)) {
      const checkMaster = customHooks.isMasterRunning ?? defaultIsMasterRunning
      const masterAlive = await checkMaster(instanceId).catch(() => false)
      if (!masterAlive) {
        const atIso = new Date(nowMs()).toISOString()
        const msg = `主世界当前未运行，已取消单独拉起${entry.targetLabel}`
        await updateInstanceCrashRecoveryState(instanceId, {
          ...state,
          status: 'idle',
          nextRetryAt: null,
          lastOutcome: 'skipped',
          lastMessage: msg,
          history: appendHistory(state, {
            at: atIso,
            target: entry.target,
            targetLabel: entry.targetLabel,
            attempt,
            outcome: 'skipped',
            message: msg,
          }),
        })
        activeSchedules.delete(instanceId)
        return
      }
    }

    await updateInstanceCrashRecoveryState(instanceId, {
      ...state,
      status: 'recovering',
      nextRetryAt: null,
    })

    const startFn = customHooks.startTarget ?? defaultStartTarget
    const started = await startFn(app, current, entry.target)

    let outcome: CrashRecoveryOutcome = 'failed'
    let detail = started.message ?? `${entry.targetLabel}自动拉起失败`
    if (started.ok) {
      if (started.taskId) {
        const waitFn = customHooks.waitStartup ?? defaultWaitStartup
        const waited = await waitFn(instanceId, started.taskId)
        if (waited.ok) {
          outcome = 'recovered'
          detail = `${entry.targetLabel}已自动拉起并恢复就绪（第 ${attempt}/${config.maxAttempts} 次）`
        }
        else {
          outcome = 'failed'
          detail = `${entry.targetLabel}自动拉起未就绪：${waited.message ?? '启动超时或异常'}`
        }
      }
      else {
        outcome = 'recovered'
        detail = `${entry.targetLabel}已自动拉起（第 ${attempt}/${config.maxAttempts} 次）`
      }
    }

    // 执行期间若用户手动停服或重置了计划，尊重最新人工状态
    if (activeSchedules.get(instanceId) !== entry) return
    activeSchedules.delete(instanceId)

    const latest = (await getGameInstanceById(instanceId)) ?? current
    const latestConfig = resolveCrashRecoveryConfig(latest)
    const latestState = resolveCrashRecoveryState(latest)
    const finishedAt = new Date(nowMs()).toISOString()

    if (outcome === 'recovered') {
      const recoveredState: CrashRecoveryState = {
        ...latestState,
        status: 'idle',
        nextRetryAt: null,
        lastRecoveryAt: finishedAt,
        lastOutcome: 'recovered',
        lastMessage: detail,
        history: appendHistory(latestState, {
          at: finishedAt,
          target: entry.target,
          targetLabel: entry.targetLabel,
          attempt,
          outcome: 'recovered',
          message: detail,
        }),
      }
      await recordStateAndNotify(latest, recoveredState, {
        severity: 'info',
        message: `实例「${latest.name}」${detail}`,
        occurrenceKey: `crash-recovery:recovered:${instanceId}:${attempt}:${finishedAt}`,
        at: finishedAt,
      })
      app.log.info({ instanceId, target: entry.target, attempt }, detail)
      return
    }

    const failedState: CrashRecoveryState = {
      ...latestState,
      status: 'idle',
      nextRetryAt: null,
      lastOutcome: 'failed',
      lastMessage: detail,
      history: appendHistory(latestState, {
        at: finishedAt,
        target: entry.target,
        targetLabel: entry.targetLabel,
        attempt,
        outcome: 'failed',
        message: detail,
      }),
    }
    await updateInstanceCrashRecoveryState(instanceId, failedState)

    if (!latestConfig.enabled || hasTargetProtectionStop(latest, entry.target) || isBlockedByMaintenanceOrManual(latest)) {
      return
    }
    await scheduleNextAttempt(app, latest, latestConfig, failedState, {
      instanceId,
      target: entry.target,
      targetLabel: entry.targetLabel,
      reason: detail,
    }, finishedAt)
  }
  catch (error) {
    activeSchedules.delete(instanceId)
    app.log.error({ instanceId, err: error }, '分片崩溃自动恢复执行异常')
  }
  finally {
    entry.inFlight = false
  }
}

/**
 * 连续稳定运行满 `stableResetMinutes` 后自动清零重试次数，避免偶发旧崩溃长期占用额度。
 */
export async function maybeResetCrashRecoveryAfterStableRun(instance: DbGameInstance): Promise<boolean> {
  if (instance.status !== 'running') return false
  if (activeSchedules.has(instance.id)) return false
  const config = resolveCrashRecoveryConfig(instance)
  const state = resolveCrashRecoveryState(instance)
  if (state.attemptCount <= 0 || state.status !== 'idle') return false
  if (instance.lastStartupReport?.caves?.state === 'failed') return false
  if (instance.lastStartupReport?.worlds && Object.values(instance.lastStartupReport.worlds).some(w => w.enabled && w.state !== 'ready')) {
    return false
  }
  const anchorIso = state.lastRecoveryAt ?? instance.runtimeReadyAt ?? instance.runtimeStartedAt
  const anchorMs = anchorIso ? Date.parse(anchorIso) : Number.NaN
  if (!Number.isFinite(anchorMs)) return false
  if (nowMs() - anchorMs < config.stableResetMinutes * 60_000) return false

  await updateInstanceCrashRecoveryState(instance.id, {
    ...state,
    status: 'idle',
    attemptCount: 0,
    target: null,
    targetLabel: null,
    nextRetryAt: null,
  })
  return true
}
