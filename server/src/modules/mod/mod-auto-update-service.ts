import fs from 'node:fs'
import type { FastifyInstance } from 'fastify'
import { readBrandEnv } from '../../../../shared/brand-env'
import {
  DEFAULT_MOD_AUTO_UPDATE_CONFIG,
  DEFAULT_MOD_AUTO_UPDATE_STATE,
  type ModAutoUpdateConfig,
  type ModAutoUpdateHistoryEntry,
  type ModAutoUpdateOutcome,
  type ModAutoUpdateState,
} from '../../../../shared/contracts/mod-auto-update'
import { sendSafeAnnouncement } from '../../domain/panel-capabilities'
import { resolveInstanceInstallPath } from '../../infra/game-adapter/dst/cluster-service'
import { DST_APP_ID } from '../../infra/game-adapter/dst/constants'
import {
  getGameInstanceById,
  listGameInstances,
  listInstanceMods,
  updateInstanceModAutoUpdateConfig,
  updateInstanceModAutoUpdateState,
  type DbGameInstance,
  type DbInstanceMod,
} from '../../shared/db/index'
import { LOCAL_NODE_ID, resolveLocalDstInstance } from '../../shared/dst/local-dst-instance'
import { needsInstanceContentRecovery } from '../../shared/instance-content/operation'
import { createInstanceBackup } from '../backup/backup-service'
import {
  resumeCrashRecoveryAfterManagedAction,
  suspendCrashRecoveryForManagedAction,
} from '../instance/crash-recovery-service'
import { isInstallJobActive } from '../instance/install-service'
import { restartInstanceBySchedule } from '../instance/scheduled-entry'
import { isScheduledUpdateActive } from '../instance/scheduled-update'
import { emitPanelEvent } from '../notify/events'
import { queryInstanceOnlineRoster } from '../player/index'
import { getBlacklistLookupMapSafe } from './mod-blacklist-service'
import { enqueueModDownloads, waitForModDownloadQueueIdle } from './mod-download-service'
import { checkInstanceModUpdates, resolveStoredModUpdateStatus } from './mod-update-service'

const SCHEDULER_TICK_MS = 2 * 60_000
const BACKOFF_STEPS_MS = [30 * 60_000, 2 * 60 * 60_000, 6 * 60 * 60_000]
const MAX_HISTORY_ENTRIES = 10

export interface ModAutoUpdateRunOptions {
  forceCheck?: boolean
  trigger?: 'scheduled' | 'manual' | 'mcp'
  workshopIds?: string[]
  restartWhenEmpty?: boolean
}

export interface ModAutoUpdateRunResult {
  outcome: ModAutoUpdateOutcome
  message: string
  updatedWorkshopIds: string[]
  skippedPinnedIds: string[]
  state: ModAutoUpdateState
}

export interface ModAutoUpdateHooks {
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  checkUpdates?: (input: { instanceId: string, installPath: string, force?: boolean }) => Promise<{ upstreamOk: boolean, message: string | null }>
  downloadMods?: (input: { instanceId: string, installPath: string, mods: DbInstanceMod[] }) => Promise<{ succeeded: string[], failed: string[], error?: string }>
  probeRoster?: (instance: DbGameInstance) => Promise<{ ok: true, running: boolean, partial: boolean, onlinePlayerCount: number | null } | { ok: false, message: string }>
  announce?: (instanceId: string, message: string) => Promise<{ ok: boolean, message?: string }>
  backup?: (app: FastifyInstance, instanceId: string) => Promise<{ ok: boolean, message?: string }>
  restart?: (app: FastifyInstance, instanceId: string) => Promise<{ ok: boolean, message?: string }>
}

const runningInstances = new Set<string>()
let schedulerTimer: NodeJS.Timeout | null = null
let schedulerTickInFlight = false
let customHooks: ModAutoUpdateHooks = {}

export function setModAutoUpdateHooksForTest(hooks: ModAutoUpdateHooks): void {
  customHooks = hooks
}

export function resetModAutoUpdateForTest(): void {
  stopModAutoUpdateScheduler()
  runningInstances.clear()
  customHooks = {}
}

export function resolveModAutoUpdateConfig(
  instance: Pick<DbGameInstance, 'modAutoUpdateConfig'>,
): ModAutoUpdateConfig {
  return instance.modAutoUpdateConfig ?? { ...DEFAULT_MOD_AUTO_UPDATE_CONFIG }
}

export function resolveModAutoUpdateState(
  instance: Pick<DbGameInstance, 'modAutoUpdateState'>,
): ModAutoUpdateState {
  return instance.modAutoUpdateState ?? {
    ...DEFAULT_MOD_AUTO_UPDATE_STATE,
    pendingRestartWorkshopIds: [],
    skippedPinnedWorkshopIds: [],
    history: [],
  }
}

function nowMs(): number {
  return customHooks.now ? customHooks.now() : Date.now()
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (customHooks.sleep) return customHooks.sleep(ms)
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function appendHistory(
  state: ModAutoUpdateState,
  entry: ModAutoUpdateHistoryEntry,
): ModAutoUpdateHistoryEntry[] {
  return [entry, ...state.history].slice(0, MAX_HISTORY_ENTRIES)
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map(v => v.trim()).filter(Boolean))]
}

export async function saveModAutoUpdateConfig(
  instanceId: string,
  patch: Partial<ModAutoUpdateConfig>,
): Promise<{ config: ModAutoUpdateConfig, state: ModAutoUpdateState } | null> {
  const current = await getGameInstanceById(instanceId)
  if (!current) return null
  const prev = resolveModAutoUpdateConfig(current)
  const next: ModAutoUpdateConfig = {
    enabled: patch.enabled ?? prev.enabled,
    checkIntervalHours: patch.checkIntervalHours ?? prev.checkIntervalHours,
    emptyGraceSeconds: patch.emptyGraceSeconds ?? prev.emptyGraceSeconds,
    maxWaitMinutes: patch.maxWaitMinutes ?? prev.maxWaitMinutes,
    announceCountdownSeconds: patch.announceCountdownSeconds ?? prev.announceCountdownSeconds,
    backupBeforeRestart: patch.backupBeforeRestart ?? prev.backupBeforeRestart,
  }
  await updateInstanceModAutoUpdateConfig(instanceId, next)
  if (!next.enabled) {
    const prevState = resolveModAutoUpdateState(current)
    await updateInstanceModAutoUpdateState(instanceId, {
      ...prevState,
      status: 'idle',
      backoffUntil: null,
      deferReason: null,
    })
  }
  const updated = (await getGameInstanceById(instanceId)) ?? current
  return {
    config: resolveModAutoUpdateConfig(updated),
    state: resolveModAutoUpdateState(updated),
  }
}

async function defaultDownloadMods(input: {
  instanceId: string
  installPath: string
  mods: DbInstanceMod[]
}): Promise<{ succeeded: string[], failed: string[], error?: string }> {
  const targetIds = input.mods.map(mod => mod.workshopId)
  await enqueueModDownloads({
    instanceId: input.instanceId,
    installPath: input.installPath,
    payloads: input.mods.map(mod => ({
      workshopId: mod.workshopId,
      name: mod.name,
      previewImage: mod.previewImage ?? undefined,
    })),
    force: true,
  })
  await waitForModDownloadQueueIdle(input.instanceId)
  const refreshed = await listInstanceMods(input.instanceId)
  const byId = new Map(refreshed.map(mod => [mod.workshopId, mod]))
  const succeeded: string[] = []
  const failed: string[] = []
  let firstError: string | undefined
  for (const id of targetIds) {
    const mod = byId.get(id)
    if (mod && mod.installStatus === 'ready' && !mod.loadedCopyStale) {
      succeeded.push(id)
    }
    else {
      failed.push(id)
      if (!firstError && mod?.installError) firstError = mod.installError
    }
  }
  return { succeeded, failed, error: firstError }
}

async function defaultProbeRoster(instance: DbGameInstance): Promise<
  { ok: true, running: boolean, partial: boolean, onlinePlayerCount: number | null }
  | { ok: false, message: string }
> {
  const resolved = await resolveLocalDstInstance(instance.id, { id: 'mod-auto-update-roster' } as never)
  if (!resolved.ok) {
    return { ok: false, message: resolved.error.error || '实例不可用' }
  }
  try {
    const roster = await queryInstanceOnlineRoster(resolved.instance)
    return {
      ok: true,
      running: roster.running,
      partial: roster.partial,
      onlinePlayerCount: roster.onlinePlayerCount,
    }
  }
  catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '在线玩家探测异常' }
  }
}

/** 生成游戏内公告倒计时阶梯点（秒），例如 60s -> [60, 30, 10] */
export function buildCountdownMilestones(totalSeconds: number): number[] {
  const clamped = Math.max(0, Math.floor(totalSeconds))
  if (clamped <= 0) return []
  const candidates = [clamped, 60, 30, 10].filter(sec => sec <= clamped && sec > 0)
  return [...new Set(candidates)].sort((a, b) => b - a)
}

async function broadcastCountdown(
  instanceId: string,
  totalSeconds: number,
  announceFn: (id: string, text: string) => Promise<{ ok: boolean, message?: string }>,
): Promise<void> {
  const steps = buildCountdownMilestones(totalSeconds)
  if (steps.length === 0) return
  for (let i = 0; i < steps.length; i++) {
    const remaining = steps[i]!
    const nextRemaining = steps[i + 1] ?? 0
    await announceFn(
      instanceId,
      `【系统公告】服务器模组已更新，将于 ${remaining} 秒后重启生效，请及时保存进度。`,
    ).catch(() => {})
    const waitSec = remaining - nextRemaining
    if (waitSec > 0) {
      await sleepMs(waitSec * 1000)
    }
  }
}

function emitModAutoUpdateAlert(
  instance: Pick<DbGameInstance, 'id' | 'name'>,
  severity: 'info' | 'warning' | 'critical',
  message: string,
  at: string,
  keySuffix: string,
): void {
  emitPanelEvent({
    type: severity === 'info' ? 'mod_update_detected' : 'scheduled_update_failed',
    subjectId: instance.id,
    subjectName: instance.name,
    severity,
    message: `实例「${instance.name}」${message}`,
    at,
    occurrenceKey: `mod-auto-update:${instance.id}:${keySuffix}:${at}`,
  })
}

async function recordFailureWithBackoff(
  instance: DbGameInstance,
  state: ModAutoUpdateState,
  message: string,
  updatedWorkshopIds: string[],
  skippedPinnedIds: string[],
  atIso: string,
): Promise<ModAutoUpdateRunResult> {
  const nextFailures = state.consecutiveFailures + 1
  const backoffMs = BACKOFF_STEPS_MS[Math.min(nextFailures - 1, BACKOFF_STEPS_MS.length - 1)]
    ?? BACKOFF_STEPS_MS[BACKOFF_STEPS_MS.length - 1]!
  const backoffUntil = new Date(nowMs() + backoffMs).toISOString()
  const nextState: ModAutoUpdateState = {
    ...state,
    status: 'backoff',
    consecutiveFailures: nextFailures,
    backoffUntil,
    lastRunAt: atIso,
    lastOutcome: 'failed',
    lastMessage: message,
    skippedPinnedWorkshopIds: skippedPinnedIds,
    history: appendHistory(state, {
      at: atIso,
      outcome: 'failed',
      message,
      updatedWorkshopIds,
      skippedPinnedIds,
    }),
  }
  await updateInstanceModAutoUpdateState(instance.id, nextState)
  emitModAutoUpdateAlert(instance, 'warning', `模组自动更新失败：${message}`, atIso, 'failed')
  return { outcome: 'failed', message, updatedWorkshopIds, skippedPinnedIds, state: nextState }
}

/**
 * 执行一次实例模组无人自动更新全流程：
 * 检查新版 -> 跳过钉版/黑名单 -> 自动下载 -> 判无人（失败按有人处理）-> 宽限复核 / 超时公告倒计时 -> 可选热备 -> 重启生效。
 */
export async function runInstanceModAutoUpdate(
  app: FastifyInstance,
  instanceId: string,
  options: ModAutoUpdateRunOptions = {},
): Promise<ModAutoUpdateRunResult> {
  const instance = await getGameInstanceById(instanceId)
  if (!instance) {
    return {
      outcome: 'skipped',
      message: '实例不存在',
      updatedWorkshopIds: [],
      skippedPinnedIds: [],
      state: { ...DEFAULT_MOD_AUTO_UPDATE_STATE, pendingRestartWorkshopIds: [], skippedPinnedWorkshopIds: [], history: [] },
    }
  }
  const config = resolveModAutoUpdateConfig(instance)
  let state = resolveModAutoUpdateState(instance)
  const trigger = options.trigger ?? 'manual'

  if (runningInstances.has(instanceId)) {
    return { outcome: 'skipped', message: '该实例已有模组自动更新任务在执行', updatedWorkshopIds: [], skippedPinnedIds: [], state }
  }
  if (instance.gameCode !== DST_APP_ID) {
    return { outcome: 'skipped', message: '仅支持 DST 实例', updatedWorkshopIds: [], skippedPinnedIds: [], state }
  }
  if (isInstallJobActive(instanceId) || isScheduledUpdateActive(instanceId) || needsInstanceContentRecovery(instanceId)) {
    return { outcome: 'skipped', message: '实例正在安装/更新或内容恢复中，已跳过', updatedWorkshopIds: [], skippedPinnedIds: [], state }
  }
  const installPath = resolveInstanceInstallPath(instance)
  if (!installPath || (!customHooks.checkUpdates && !fs.existsSync(installPath))) {
    return { outcome: 'skipped', message: '实例安装目录未就绪', updatedWorkshopIds: [], skippedPinnedIds: [], state }
  }

  runningInstances.add(instanceId)
  try {
    const checkNowIso = new Date(nowMs()).toISOString()
    const shouldCheckSteam = options.forceCheck === true
      || trigger !== 'scheduled'
      || state.pendingRestartWorkshopIds.length === 0
      || !state.lastCheckAt
      || nowMs() - Date.parse(state.lastCheckAt) >= config.checkIntervalHours * 60 * 60_000

    let skippedPinnedIds = [...state.skippedPinnedWorkshopIds]
    let newlyUpdatedIds: string[] = []

    if (shouldCheckSteam) {
      state = { ...state, status: 'checking', lastCheckAt: checkNowIso }
      await updateInstanceModAutoUpdateState(instanceId, state)

      const checkFn = customHooks.checkUpdates ?? (input => checkInstanceModUpdates(input))
      const checkRes = await checkFn({ instanceId, installPath, force: options.forceCheck ?? true })
      if (!checkRes.upstreamOk && state.pendingRestartWorkshopIds.length === 0) {
        const msg = checkRes.message ?? '无法连接创意工坊检查模组版本'
        return await recordFailureWithBackoff(instance, state, msg, [], skippedPinnedIds, new Date(nowMs()).toISOString())
      }

      const mods = await listInstanceMods(instanceId)
      const requestedSet = options.workshopIds?.length ? new Set(options.workshopIds) : null
      const blacklistMap = await getBlacklistLookupMapSafe(mods.map(mod => mod.workshopId))

      const outdatedMods = mods.filter((mod) => {
        if (requestedSet && !requestedSet.has(mod.workshopId)) return false
        if (mod.installStatus !== 'ready') return false
        if (blacklistMap.has(mod.workshopId)) return false
        return resolveStoredModUpdateStatus(mod) === 'outdated'
      })

      const pinnedOutdated = outdatedMods.filter(mod => Boolean(mod.pinned))
      const updatableMods = outdatedMods.filter(mod => !mod.pinned)
      skippedPinnedIds = pinnedOutdated.map(mod => mod.workshopId)

      if (updatableMods.length > 0) {
        state = { ...state, status: 'downloading', skippedPinnedWorkshopIds: skippedPinnedIds }
        await updateInstanceModAutoUpdateState(instanceId, state)

        const downloadFn = customHooks.downloadMods ?? defaultDownloadMods
        const dlRes = await downloadFn({ instanceId, installPath, mods: updatableMods })
        newlyUpdatedIds = uniqueStrings(dlRes.succeeded)

        if (newlyUpdatedIds.length === 0 && dlRes.failed.length > 0) {
          const msg = `模组下载失败（${dlRes.failed.length} 个未成功：${dlRes.error ?? '请检查网络后重试'}），未重启实例，旧版继续运行`
          return await recordFailureWithBackoff(instance, state, msg, [], skippedPinnedIds, new Date(nowMs()).toISOString())
        }

        if (dlRes.failed.length > 0) {
          emitModAutoUpdateAlert(
            instance,
            'warning',
            `部分模组下载失败（失败 ${dlRes.failed.length} 个，成功 ${newlyUpdatedIds.length} 个）`,
            new Date(nowMs()).toISOString(),
            'partial-download-failed',
          )
        }
      }
    }

    const pendingIds = uniqueStrings([...state.pendingRestartWorkshopIds, ...newlyUpdatedIds])
    const atIso = new Date(nowMs()).toISOString()

    if (pendingIds.length === 0) {
      const skippedHint = skippedPinnedIds.length > 0
        ? `（已跳过 ${skippedPinnedIds.length} 个钉版锁定模组：${skippedPinnedIds.join(', ')}）`
        : ''
      const message = `所有未钉版模组已是最新${skippedHint}`
      const idleState: ModAutoUpdateState = {
        ...state,
        status: 'idle',
        pendingRestartWorkshopIds: [],
        skippedPinnedWorkshopIds: skippedPinnedIds,
        firstDeferredAt: null,
        deferReason: null,
        consecutiveFailures: 0,
        backoffUntil: null,
        lastRunAt: atIso,
        lastOutcome: 'up_to_date',
        lastMessage: message,
        history: skippedPinnedIds.length > 0 || trigger !== 'scheduled'
          ? appendHistory(state, {
              at: atIso,
              outcome: 'up_to_date',
              message,
              updatedWorkshopIds: [],
              skippedPinnedIds,
            })
          : state.history,
      }
      await updateInstanceModAutoUpdateState(instanceId, idleState)
      return { outcome: 'up_to_date', message, updatedWorkshopIds: [], skippedPinnedIds, state: idleState }
    }

    // 已有待生效的新版 Mod：先确认实例当前是否运行中
    const latestInstance = (await getGameInstanceById(instanceId)) ?? instance
    if (latestInstance.status !== 'running') {
      const message = `已自动下载更新 ${pendingIds.length} 个模组（实例当前未运行，下次启动即生效）`
      const doneState: ModAutoUpdateState = {
        ...state,
        status: 'idle',
        pendingRestartWorkshopIds: [],
        skippedPinnedWorkshopIds: skippedPinnedIds,
        firstDeferredAt: null,
        deferReason: null,
        consecutiveFailures: 0,
        backoffUntil: null,
        lastRunAt: atIso,
        lastOutcome: 'updated',
        lastMessage: message,
        history: appendHistory(state, {
          at: atIso,
          outcome: 'updated',
          message,
          updatedWorkshopIds: pendingIds,
          skippedPinnedIds,
        }),
      }
      await updateInstanceModAutoUpdateState(instanceId, doneState)
      emitModAutoUpdateAlert(latestInstance, 'info', message, atIso, 'downloaded-stopped')
      return { outcome: 'updated', message, updatedWorkshopIds: pendingIds, skippedPinnedIds, state: doneState }
    }

    if (options.restartWhenEmpty === false) {
      const message = `已下载 ${pendingIds.length} 个模组新版，按请求暂不自动重启`
      const deferredState: ModAutoUpdateState = {
        ...state,
        status: 'deferred',
        pendingRestartWorkshopIds: pendingIds,
        skippedPinnedWorkshopIds: skippedPinnedIds,
        deferReason: message,
        lastRunAt: atIso,
        lastOutcome: 'deferred',
        lastMessage: message,
        history: appendHistory(state, {
          at: atIso,
          outcome: 'deferred',
          message,
          updatedWorkshopIds: pendingIds,
          skippedPinnedIds,
        }),
      }
      await updateInstanceModAutoUpdateState(instanceId, deferredState)
      return { outcome: 'deferred', message, updatedWorkshopIds: pendingIds, skippedPinnedIds, state: deferredState }
    }

    // 运行中：探测在线玩家（无法确认无人一律保守按有人处理）
    const probeFn = customHooks.probeRoster ?? defaultProbeRoster
    const firstProbe = await probeFn(latestInstance)
    const firstConfirmedEmpty = firstProbe.ok && firstProbe.running && !firstProbe.partial && firstProbe.onlinePlayerCount === 0
    const firstUnknown = !firstProbe.ok || firstProbe.partial || firstProbe.onlinePlayerCount === null

    let shouldAnnounce = false
    if (firstConfirmedEmpty) {
      state = {
        ...state,
        status: 'waiting_empty',
        pendingRestartWorkshopIds: pendingIds,
        skippedPinnedWorkshopIds: skippedPinnedIds,
        deferReason: null,
      }
      await updateInstanceModAutoUpdateState(instanceId, state)

      await sleepMs(config.emptyGraceSeconds * 1000)

      const secondProbe = await probeFn(latestInstance)
      const secondConfirmedEmpty = secondProbe.ok && secondProbe.running && !secondProbe.partial && secondProbe.onlinePlayerCount === 0
      if (!secondConfirmedEmpty) {
        const secondReason = !secondProbe.ok || secondProbe.partial || secondProbe.onlinePlayerCount === null
          ? '宽限期后无法确认无人在线（按有人处理），已暂缓重启'
          : `宽限期内检测到 ${secondProbe.onlinePlayerCount} 名在线玩家，已暂缓重启`
        const deferredAt = new Date(nowMs()).toISOString()
        const deferredState: ModAutoUpdateState = {
          ...state,
          status: 'deferred',
          pendingRestartWorkshopIds: pendingIds,
          skippedPinnedWorkshopIds: skippedPinnedIds,
          firstDeferredAt: state.firstDeferredAt ?? deferredAt,
          deferReason: secondReason,
          lastRunAt: deferredAt,
          lastOutcome: 'deferred',
          lastMessage: secondReason,
          history: appendHistory(state, {
            at: deferredAt,
            outcome: 'deferred',
            message: secondReason,
            updatedWorkshopIds: pendingIds,
            skippedPinnedIds,
          }),
        }
        await updateInstanceModAutoUpdateState(instanceId, deferredState)
        return { outcome: 'deferred', message: secondReason, updatedWorkshopIds: pendingIds, skippedPinnedIds, state: deferredState }
      }
    }
    else {
      const firstDeferredAt = state.firstDeferredAt ?? atIso
      const waitedMs = nowMs() - Date.parse(firstDeferredAt)
      const maxWaitReached = !firstUnknown && config.maxWaitMinutes > 0 && waitedMs >= config.maxWaitMinutes * 60_000
      if (!maxWaitReached) {
        const reason = firstUnknown
          ? '无法确认在线玩家（探测异常或分片未全部响应，按有人处理），已暂缓重启'
          : `当前有 ${firstProbe.onlinePlayerCount} 名在线玩家，已暂缓重启生效`
        const deferredState: ModAutoUpdateState = {
          ...state,
          status: 'deferred',
          pendingRestartWorkshopIds: pendingIds,
          skippedPinnedWorkshopIds: skippedPinnedIds,
          firstDeferredAt,
          deferReason: reason,
          lastRunAt: atIso,
          lastOutcome: 'deferred',
          lastMessage: reason,
          history: appendHistory(state, {
            at: atIso,
            outcome: 'deferred',
            message: reason,
            updatedWorkshopIds: pendingIds,
            skippedPinnedIds,
          }),
        }
        await updateInstanceModAutoUpdateState(instanceId, deferredState)
        return { outcome: 'deferred', message: reason, updatedWorkshopIds: pendingIds, skippedPinnedIds, state: deferredState }
      }
      shouldAnnounce = config.announceCountdownSeconds > 0
    }

    // 执行公告倒计时（如有）
    if (shouldAnnounce) {
      state = { ...state, status: 'announcing', pendingRestartWorkshopIds: pendingIds }
      await updateInstanceModAutoUpdateState(instanceId, state)
      const announceFn = customHooks.announce ?? ((id, text) => sendSafeAnnouncement(id, text))
      await broadcastCountdown(instanceId, config.announceCountdownSeconds, announceFn)
    }

    // 更新前自动热备（可选）
    if (config.backupBeforeRestart) {
      const backupFn = customHooks.backup ?? (async (currentApp, id) => {
        const res = await createInstanceBackup({
          app: currentApp,
          instanceId: id,
          kind: 'pre_update',
          note: '模组自动更新前热备',
          createdBy: 'mod-auto-update',
          saveBeforeArchive: true,
        })
        return { ok: res.ok, message: res.message }
      })
      const backupRes = await backupFn(app, instanceId)
      if (!backupRes.ok) {
        app.log.warn({ instanceId, message: backupRes.message }, '模组自动更新前热备失败，继续记录告警并中止本次重启')
        return await recordFailureWithBackoff(
          latestInstance,
          { ...state, pendingRestartWorkshopIds: pendingIds },
          `重启前自动备份失败：${backupRes.message ?? '未知原因'}`,
          pendingIds,
          skippedPinnedIds,
          new Date(nowMs()).toISOString(),
        )
      }
    }

    // 重启实例生效（重启期间暂停崩溃自动恢复，避免抢开）
    state = { ...state, status: 'restarting', pendingRestartWorkshopIds: pendingIds }
    await updateInstanceModAutoUpdateState(instanceId, state)
    const restartFn = customHooks.restart ?? ((currentApp, id) => restartInstanceBySchedule(currentApp, id))
    suspendCrashRecoveryForManagedAction(instanceId)
    let restartRes: { ok: boolean, message?: string }
    try {
      restartRes = await restartFn(app, instanceId)
    }
    finally {
      resumeCrashRecoveryAfterManagedAction(instanceId)
    }

    const finishedAt = new Date(nowMs()).toISOString()
    if (!restartRes.ok) {
      return await recordFailureWithBackoff(
        latestInstance,
        { ...state, pendingRestartWorkshopIds: pendingIds },
        `模组已下载，但自动重启失败：${restartRes.message ?? '未知原因'}`,
        pendingIds,
        skippedPinnedIds,
        finishedAt,
      )
    }

    const skippedText = skippedPinnedIds.length > 0 ? `（已跳过 ${skippedPinnedIds.length} 个钉版模组）` : ''
    const successMessage = `已自动更新 ${pendingIds.length} 个模组并重启生效${skippedText}`
    const doneState: ModAutoUpdateState = {
      ...state,
      status: 'idle',
      pendingRestartWorkshopIds: [],
      skippedPinnedWorkshopIds: skippedPinnedIds,
      firstDeferredAt: null,
      deferReason: null,
      consecutiveFailures: 0,
      backoffUntil: null,
      lastRunAt: finishedAt,
      lastOutcome: 'restarted',
      lastMessage: successMessage,
      history: appendHistory(state, {
        at: finishedAt,
        outcome: 'restarted',
        message: successMessage,
        updatedWorkshopIds: pendingIds,
        skippedPinnedIds,
      }),
    }
    await updateInstanceModAutoUpdateState(instanceId, doneState)
    emitModAutoUpdateAlert(latestInstance, 'info', successMessage, finishedAt, 'restarted')
    app.log.info({ instanceId, updatedWorkshopIds: pendingIds, skippedPinnedIds }, successMessage)
    return {
      outcome: 'restarted',
      message: successMessage,
      updatedWorkshopIds: pendingIds,
      skippedPinnedIds,
      state: doneState,
    }
  }
  finally {
    runningInstances.delete(instanceId)
  }
}

async function runModAutoUpdateSchedulerTick(app: FastifyInstance): Promise<void> {
  if (schedulerTickInFlight) return
  schedulerTickInFlight = true
  try {
    const instances = await listGameInstances({ nodeId: LOCAL_NODE_ID })
    const now = nowMs()
    for (const instance of instances) {
      if (instance.gameCode !== DST_APP_ID) continue
      const config = resolveModAutoUpdateConfig(instance)
      if (!config.enabled) continue
      const state = resolveModAutoUpdateState(instance)
      if (state.backoffUntil && Date.parse(state.backoffUntil) > now) continue

      const hasPendingRestart = state.pendingRestartWorkshopIds.length > 0
      const dueForCheck = !state.lastCheckAt || now - Date.parse(state.lastCheckAt) >= config.checkIntervalHours * 60 * 60_000
      if (!hasPendingRestart && !dueForCheck) continue

      await runInstanceModAutoUpdate(app, instance.id, {
        trigger: 'scheduled',
        forceCheck: dueForCheck,
      })
    }
  }
  catch (error) {
    app.log.warn({ err: error }, '模组无人自动更新调度轮询失败')
  }
  finally {
    schedulerTickInFlight = false
  }
}

export function startModAutoUpdateScheduler(app: FastifyInstance): void {
  if (readBrandEnv('BSP_UNIT_TEST') === '1' || schedulerTimer) {
    return
  }
  schedulerTimer = setInterval(() => {
    void runModAutoUpdateSchedulerTick(app)
  }, SCHEDULER_TICK_MS)
  schedulerTimer.unref?.()
}

export function stopModAutoUpdateScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer)
    schedulerTimer = null
  }
}
