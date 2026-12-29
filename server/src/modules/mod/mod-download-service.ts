import path from 'node:path'
import type {
  ModDownloadQueueDto,
  ModDownloadQueueItemDto,
  ModInstallJobDto,
  ModInstallPayload,
} from '../../../../shared/contracts/mod'
import { cancelSteamcmdInstallContainer } from '../../infra/container/steamcmd-runner'
import { resolveDstSteamWorkshopModDir } from '../../infra/game-adapter/dst/constants'
import { readLocalModInfo, resolveModDisplayName } from '../../infra/game-adapter/dst/mod-config'
import { resolveLocalModContentVersion } from '../../infra/game-adapter/dst/mod-content-version'
import { getBlacklistLookupMapSafe } from './mod-blacklist-service'
import { downloadDstWorkshopMods, isDstWorkshopModPresent } from '../../infra/game-adapter/dst/mod-download'
import { readModDependencies, readModDependencyMap, writeModDependencyMap } from '../../infra/game-adapter/dst/mod-service'
import { observeSteamAccess } from '../../infra/game-adapter/dst/steam-access-observation'
import { fetchWorkshopModMetadata } from '../../infra/game-adapter/dst/steam-workshop'
import { ensureDstUgcModLayout } from '../../infra/game-adapter/dst/ugc-mod-install'
import { cancelDstWorkshopDownloads } from '../../infra/game-adapter/dst/workshop-download'
import { readWorkshopInstalledItems } from '../../infra/game-adapter/dst/workshop-manifest'
import type { DbInstanceMod } from '../../shared/db/index'
import {
  getInstanceModByWorkshopId,
  listInstanceMods,
  updateInstanceModByWorkshopId,
  upsertInstanceMod,
} from '../../shared/db/index'
import { assertInstanceContentAvailable, beginInstanceContentActivity } from '../../shared/instance-content/operation'
import { buildBackfillPlan, mergeQueueItems, planBackfillBatch, recalcQueueTotal, takeHeadBatch, uniqueWarnings } from './mod-download-planner'
import { normalizeModDownloadProgress } from './mod-download-progress'
import type { InstanceQueueState, ModDownloadJobInput, ModDownloadQueueItem, ModInstallJobRecord } from './mod-download-state'
import {
  beginJobRecords,
  buildJobKey,
  collectDownloadWorkshopIds,
  finishJobRecord,
  isModDownloadAutoStartEnabled,
  MOD_DOWNLOAD_MAX_ATTEMPTS,
  MOD_DOWNLOAD_RETRY_DELAYS_MS,
  modDownloadRuntime,
  modInstallJobs,
  modInstallJobsInFlight,
  normalizeDependencyIds,
  patchJobRecord,
  queueStates,
  resolveModDownloadBatchSize,
  toJobDto,
  toQueueDto,
  trackBatchInFlight,
  uniqueOrderedIds,
} from './mod-download-state'
import { syncInstanceModFilesFromDb } from './mod-file-sync-service'
import { snapshotModVersionBeforeReplace } from './mod-version-service'
import { isPlaceholderModName } from './mod-name'
import { MISSING_MOD_CONTENT_ERROR } from './mod-readiness-service'

export {
  isModDownloadAutoStartEnabled,
  MOD_DOWNLOAD_MAX_ATTEMPTS,
  MOD_DOWNLOAD_RETRY_DELAYS_MS,
}
export type { ModDownloadJobInput, ModDownloadQueueItem }

/** 退避等待时每秒回来看一次，保证暂停/取消能及时生效 */
const BACKOFF_POLL_STEP_MS = 1000

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function resolvePersistedModName(installPath: string, workshopId: string, requestedName?: string): string {
  const trimmed = requestedName?.trim() ?? ''
  if (trimmed && !isPlaceholderModName(trimmed)) {
    return trimmed
  }
  return resolveModDisplayName(installPath, workshopId) || trimmed || `Workshop Mod ${workshopId}`
}

async function fetchWorkshopUpdatedAtMap(workshopIds: string[]): Promise<Map<string, string>> {
  const ids = uniqueOrderedIds(workshopIds)
  const result = new Map<string, string>()
  if (ids.length === 0) {
    return result
  }
  try {
    const metadata = await modDownloadRuntime.fetchWorkshopModMetadata(ids)
    for (const [workshopId, item] of metadata.items) {
      const updatedAt = item.updatedAt?.trim()
      if (updatedAt) {
        result.set(workshopId, updatedAt)
      }
    }
  }
  catch {
    // 工坊不可达不影响下载结果：状态留在「未检查」，等下一次检查
  }
  return result
}

async function upsertPendingModRecord(input: ModDownloadJobInput) {
  const { instanceId, payload } = input
  const workshopId = payload.workshopId.trim()
  const mods = await modDownloadRuntime.listInstanceMods(instanceId)
  const existing = mods.find(mod => mod.workshopId === workshopId)
  const nextLoadOrder = existing ? existing.loadOrder : mods.length
  await modDownloadRuntime.upsertInstanceMod({
    instanceId,
    workshopId,
    name: payload.name?.trim() || existing?.name || `Workshop Mod ${workshopId}`,
    previewImage: payload.previewImage?.trim() || existing?.previewImage || null,
    enabled: typeof payload.enabled === 'boolean' ? payload.enabled : (existing?.enabled ?? false),
    loadOrder: nextLoadOrder,
    version: payload.version?.trim() || existing?.version || null,
    installStatus: 'pending',
    installError: null,
    downloadIntent: input.force ? 'update' : (existing?.downloadIntent ?? 'install'),
    retryCount: 0,
    nextRetryAt: null,
  })
}

async function patchMod(
  instanceId: string,
  workshopId: string,
  patch: Parameters<typeof updateInstanceModByWorkshopId>[2],
): Promise<void> {
  try {
    await modDownloadRuntime.updateInstanceModByWorkshopId(instanceId, workshopId, patch)
  }
  catch {
    // ignore
  }
}

async function runBatch(
  state: InstanceQueueState,
  items: ModDownloadQueueItem[],
  force: boolean,
): Promise<void> {
  const workshopIds = uniqueOrderedIds(items.map(item => item.workshopId))
  if (workshopIds.length === 0) return
  state.active = items
  state.updatedAt = new Date().toISOString()

  const mods = await modDownloadRuntime.listInstanceMods(state.instanceId)
  const byId = new Map(mods.map(mod => [mod.workshopId, mod]))
  const payloadById = new Map<string, ModInstallPayload>()
  for (const item of items) {
    if (item.payload) payloadById.set(item.workshopId, item.payload)
  }

  beginJobRecords(state.instanceId, workshopIds)
  const attempts = new Map(workshopIds.map(id => [id, modInstallJobs.get(buildJobKey(state.instanceId, id))?.taskId]))
  const releaseInFlight = trackBatchInFlight(state.instanceId, workshopIds)

  try {
    const readyOnDisk: string[] = []
    const toDownload: string[] = []
    for (const workshopId of workshopIds) {
      if (!force && isDstWorkshopModPresent(state.installPath, workshopId)) readyOnDisk.push(workshopId)
      else toDownload.push(workshopId)
    }

    let cancelled = false
    let failureError: string | null = null
    const verifiedDownloads = new Set<string>()
    const installedDownloads = new Set<string>()
    if (toDownload.length > 0) {
      if (force) {
        // 覆盖更新前留底旧版文件，失败不阻塞正常下载流程
        for (const workshopId of toDownload) {
          const existingMod = byId.get(workshopId)
          await snapshotModVersionBeforeReplace({
            instanceId: state.instanceId,
            installPath: state.installPath,
            workshopId,
            workshopUpdatedAt: existingMod?.localUpdatedAt,
            modVersion: existingMod?.version,
          }).catch(() => {})
        }
      }
      const result = await modDownloadRuntime.executor({
        hostInstallPath: state.installPath,
        workshopIds: toDownload,
        instanceId: state.instanceId,
        force,
        cancelKey: `modq-${state.instanceId}`,
        onAwaitingSteamcmdLock: () => {
          for (const workshopId of toDownload) patchJobRecord(state.instanceId, workshopId, { phase: 'waiting_steamcmd' })
        },
        onPreparingSteamcmd: () => {
          for (const workshopId of toDownload) patchJobRecord(state.instanceId, workshopId, { phase: 'preparing_steamcmd' })
        },
        onDownloadStart: () => {
          for (const workshopId of toDownload) patchJobRecord(state.instanceId, workshopId, { phase: 'downloading' })
        },
        onProgress: (event) => {
          const job = modInstallJobs.get(buildJobKey(state.instanceId, event.workshopId))
          if (!job || job.status !== 'downloading' || job.taskId !== attempts.get(event.workshopId) || state.cancelRequested) return
          if (event.failureStage) patchJobRecord(state.instanceId, event.workshopId, { failureStage: event.failureStage, errorCode: event.errorCode })
          if (event.error) { finishJobRecord(state.instanceId, event.workshopId, 'failed', event.error); return }
          patchJobRecord(state.instanceId, event.workshopId, {
            phase: event.phase,
            ...(Number.isSafeInteger(event.reusedBytes) && event.reusedBytes! >= 0 ? { reusedBytes: event.reusedBytes } : {}),
            progress: event.progress ? normalizeModDownloadProgress(event.progress, job.progress) : (event.phase === 'preparing_download' ? null : job.progress),
          })
          state.updatedAt = new Date().toISOString()
        },
      })
      cancelled = result.cancelled === true
      failureError = result.ok ? null : (result.error ?? 'Mod 下载失败，请稍后重试')
      observeSteamAccess('files', {
        status: result.cancelled ? 'cancelled' : result.ok ? 'success' : 'failed',
        message: result.cancelled ? '本次下载已取消' : result.ok ? '最近一次 Mod 文件下载成功' : '最近一次 Mod 文件下载失败，请查看失败条目并重试或本地导入',
      }, state.instanceId)
      for (const id of toDownload) {
        if (result.ok || result.items?.some(item => item.workshopId === id && item.ok)) verifiedDownloads.add(id)
        if (result.items?.some(item => item.workshopId === id && item.ok && item.installed)) installedDownloads.add(id)
      }
    }

    const contentReadyIds = workshopIds.filter((workshopId) => {
      const contentPresent = isDstWorkshopModPresent(state.installPath, workshopId)
      return contentPresent && (readyOnDisk.includes(workshopId) || verifiedDownloads.has(workshopId))
    })
    const needsLayout = contentReadyIds.filter(id => !installedDownloads.has(id))
    for (const id of needsLayout) patchJobRecord(state.instanceId, id, { phase: 'installing' })
    const layoutOutcomes = needsLayout.length > 0
      ? await ensureDstUgcModLayout(state.installPath, needsLayout, { refresh: force })
      : []
    const layoutFailed = new Map<string, string>()
    for (const outcome of layoutOutcomes) {
      if (outcome.status === 'failed') {
        layoutFailed.set(outcome.workshopId, outcome.error ?? 'Mod 文件未能安装到服务器目录')
      }
    }
    const contentReady = new Set(contentReadyIds)
    if (cancelled) {
      state.head = mergeQueueItems(items.filter(item => !contentReady.has(item.workshopId)), state.head)
    }

    const now = Date.now()
    const succeeded: string[] = []
    let terminalFailedCount = 0
    for (const workshopId of workshopIds) {
      const layoutError = layoutFailed.get(workshopId)
      if (contentReady.has(workshopId) && !layoutError) {
        succeeded.push(workshopId)
        continue
      }
      const item = items.find(candidate => candidate.workshopId === workshopId)
      const retryCount = (byId.get(workshopId)?.retryCount ?? 0) + 1
      const isUserItem = item?.source === 'user'
      if (cancelled) {
        await patchMod(state.instanceId, workshopId, { installStatus: 'pending', installError: '下载已取消', nextRetryAt: null })
        finishJobRecord(state.instanceId, workshopId, 'failed', '下载已取消')
        continue
      }
      if (!isUserItem && retryCount < MOD_DOWNLOAD_MAX_ATTEMPTS) {
        const delays = modDownloadRuntime.retryDelaysMs
        const delayMs = delays[Math.min(retryCount, delays.length) - 1] ?? delays[delays.length - 1] ?? 10_000
        const nextRetryAt = new Date(now + delayMs).toISOString()
        const retryError = `下载失败，${Math.round(delayMs / 1000)} 秒后重试（第 ${retryCount}/${MOD_DOWNLOAD_MAX_ATTEMPTS} 次）`
        await patchMod(state.instanceId, workshopId, { installStatus: 'pending', installError: retryError, retryCount, nextRetryAt })
        finishJobRecord(state.instanceId, workshopId, 'failed', retryError)
        continue
      }
      const finalError = layoutError
        ? `Mod 文件未能安装到服务器目录：${layoutError}`
        : (failureError ?? 'Mod 下载失败，请稍后重试')
      await patchMod(state.instanceId, workshopId, { installStatus: 'failed', installError: finalError, retryCount, nextRetryAt: null })
      finishJobRecord(state.instanceId, workshopId, 'failed', finalError)
      terminalFailedCount += 1
    }

    if (succeeded.length > 0) {
      await markBatchReady(state, succeeded, payloadById, verifiedDownloads)
      await syncInstanceModFilesFromDb(state.instanceId, state.installPath)
    }
    state.failed += terminalFailedCount
  }
  finally {
    state.active = []
    state.mods = await modDownloadRuntime.listInstanceMods(state.instanceId)
    releaseInFlight()
    state.updatedAt = new Date().toISOString()
  }
}

async function markBatchReady(
  state: InstanceQueueState,
  workshopIds: string[],
  payloadById: Map<string, ModInstallPayload>,
  downloadedIds: Set<string>,
): Promise<void> {
  if (workshopIds.length === 0) return
  const installedItems = readWorkshopInstalledItems(state.installPath)
  const dependencyMap = readModDependencyMap(state.installPath)
  let dependencyMapDirty = false
  const readyVersions = new Map<string, string>()
  for (const workshopId of workshopIds) {
    const mod = await modDownloadRuntime.getInstanceModByWorkshopId(state.instanceId, workshopId)
    const contentSource = downloadedIds.has(workshopId) ? 'steam' : (mod?.contentSource ?? 'steam')
    const localVersion = resolveLocalModContentVersion(state.installPath, workshopId, { installedItems, contentSource, knownUpdatedAt: mod?.localUpdatedAt })
    const needsName = !mod?.name?.trim() || isPlaceholderModName(mod.name)
    try {
      const ready = await modDownloadRuntime.updateInstanceModByWorkshopId(state.instanceId, workshopId, {
        ...(needsName ? { name: resolvePersistedModName(state.installPath, workshopId, mod?.name) } : {}),
        version: contentSource === 'steam' && downloadedIds.has(workshopId)
          ? readLocalModInfo(path.join(resolveDstSteamWorkshopModDir(state.installPath, workshopId), 'modinfo.lua')).version
          : (mod?.version ?? null),
        installStatus: 'ready',
        contentSource,
        installError: null,
        downloadIntent: null,
        localUpdatedAt: localVersion.updatedAt,
        loadedCopyStale: localVersion.loadedCopyStale,
        retryCount: 0,
        nextRetryAt: null,
      })
      if (!ready) throw new Error(`mod record missing: ${state.instanceId}:${workshopId}`)
      readyVersions.set(workshopId, ready.updatedAt)
      state.success += 1
    }
    catch {
      state.failed += 1
      await patchMod(state.instanceId, workshopId, { installStatus: 'failed', installError: '文件已安装，但状态保存失败，请重试' })
      finishJobRecord(state.instanceId, workshopId, 'failed', '文件已安装，但状态保存失败，请重试')
      continue
    }
    finishJobRecord(state.instanceId, workshopId, 'success', null)

    if (mod?.downloadIntent) {
      const dependencies = readModDependencies(state.installPath, workshopId, dependencyMap)
      const blacklistMap = dependencies.length > 0
        ? await modDownloadRuntime.getGlobalModBlacklistMap(dependencies)
        : new Map()
      for (const dependencyId of dependencies) {
        if (dependencyId === workshopId) continue
        if (blacklistMap.has(dependencyId)) {
          state.warnings = uniqueWarnings([
            ...state.warnings,
            `Mod ${workshopId} 的依赖 ${dependencyId} 已被全局禁用，已跳过自动补全`,
          ])
          continue
        }
        const existing = await modDownloadRuntime.getInstanceModByWorkshopId(state.instanceId, dependencyId)
        if (existing?.installStatus === 'ready' || state.active.some(item => item.workshopId === dependencyId)) continue
        await upsertPendingModRecord({
          instanceId: state.instanceId,
          installPath: state.installPath,
          payload: { workshopId: dependencyId, enabled: existing?.enabled ?? true },
        })
      }
    }

    const payload = payloadById.get(workshopId)
    const dependencyIds = normalizeDependencyIds(payload?.dependencyIds)
    if (dependencyIds.length > 0) {
      dependencyMap[workshopId] = dependencyIds
      dependencyMapDirty = true
    }
  }
  if (dependencyMapDirty) {
    writeModDependencyMap(state.installPath, dependencyMap)
  }
  const enrichmentInstanceId = state.instanceId
  const readMod = modDownloadRuntime.getInstanceModByWorkshopId
  const updateMod = modDownloadRuntime.updateInstanceModByWorkshopId
  void fetchWorkshopUpdatedAtMap(workshopIds).then(async (metadata) => {
    for (const [id, remoteUpdatedAt] of metadata) {
      const current = await readMod(enrichmentInstanceId, id)
      if (current?.installStatus === 'ready' && current.contentSource !== 'local' && !current.downloadIntent && current.updatedAt === readyVersions.get(id)) {
        await updateMod(enrichmentInstanceId, id, { remoteUpdatedAt, updateCheckedAt: new Date().toISOString() }).catch(() => {})
      }
    }
  }).catch(() => {})
}

async function prepareQueue(state: InstanceQueueState): Promise<void> {
  let mods = await modDownloadRuntime.listInstanceMods(state.instanceId)
  const plan = await buildBackfillPlan({
    instanceId: state.instanceId,
    installPath: state.installPath,
    mods,
    now: Date.now(),
    rootIds: state.includeBackfill ? undefined : state.requestedIds,
  })
  state.eligibleIds = plan.eligibleIds
  if (state.retryFailed) {
    state.retryFailed = false
    const failedMods = mods.filter(mod => mod.installStatus === 'failed' && plan.eligibleIds.includes(mod.workshopId))
    for (const mod of failedMods) {
      await patchMod(state.instanceId, mod.workshopId, { installStatus: 'pending', installError: null, retryCount: 0, nextRetryAt: null })
    }
    if (failedMods.length > 0) {
      mods = await modDownloadRuntime.listInstanceMods(state.instanceId)
    }
  }
  recalcQueueTotal(state, mods)
  state.mods = mods
  state.updatedAt = new Date().toISOString()
}

async function runQueueLoop(state: InstanceQueueState): Promise<void> {
  const release = beginInstanceContentActivity(state.instanceId)
  try {
    await prepareQueue(state)
    while (true) {
      if (state.cancelRequested || state.pauseRequested) {
        state.status = 'paused'
        state.nextBatchAt = null
        break
      }
      if (state.retryFailed) await prepareQueue(state)
      const mods = await modDownloadRuntime.listInstanceMods(state.instanceId)
      state.mods = mods
      const headBatch = takeHeadBatch(state)
      const batch = headBatch ?? (await planBackfillBatch(state, mods))
      state.warnings = uniqueWarnings([...state.warnings, ...batch.warnings])
      state.waitingIds = batch.restIds
      recalcQueueTotal(state, mods)
      if (state.pauseRequested || state.cancelRequested) continue
      if (batch.items.length === 0) {
        if (batch.nextAvailableAt) {
          state.status = 'running'
          state.nextBatchAt = batch.nextAvailableAt
          const dueAt = Date.parse(batch.nextAvailableAt)
          const waitMs = Number.isFinite(dueAt)
            ? Math.min(BACKOFF_POLL_STEP_MS, Math.max(0, dueAt - Date.now()))
            : BACKOFF_POLL_STEP_MS
          await sleep(waitMs)
          continue
        }
        state.status = 'idle'
        state.nextBatchAt = null
        break
      }
      state.nextBatchAt = null
      state.batchIndex += 1
      state.status = 'running'
      await runBatch(state, batch.items, batch.force)
    }
  }
  catch (error) {
    state.status = 'paused'
    state.lastError = error instanceof Error ? error.message : String(error)
  }
  finally {
    release()
    state.active = []
    if (state.status === 'running') {
      state.status = 'idle'
    }
    state.updatedAt = new Date().toISOString()
  }
}

function launchQueueWorker(state: InstanceQueueState) {
  const run = runQueueLoop(state)
  state.runPromise = run
  const clear = () => {
    if (state.runPromise === run) {
      state.runPromise = null
    }
  }
  void run.then(clear, clear)
}

export function getModDownloadQueueSnapshot(instanceId: string): ModDownloadQueueDto | null {
  const state = queueStates.get(instanceId.trim())
  return state ? toQueueDto(state) : null
}

export async function startModDownloadQueue(input: {
  instanceId: string
  installPath: string
  head?: ModDownloadQueueItem[]
  retryFailed?: boolean
  includeBackfill?: boolean
}): Promise<ModDownloadQueueDto> {
  const instanceId = input.instanceId.trim()
  assertInstanceContentAvailable(instanceId)
  const installPath = input.installPath
  const existing = queueStates.get(instanceId)
  if (existing && existing.runPromise) {
    if (input.includeBackfill === false && (existing.pauseRequested || existing.cancelRequested || existing.status === 'idle' || existing.status === 'paused')) {
      await existing.runPromise
      return startModDownloadQueue(input)
    }
    if (input.head && input.head.length > 0) {
      input.head.forEach(item => existing.requestedIds.add(item.workshopId))
      const previousHeadSize = existing.head.length
      existing.head = mergeQueueItems(existing.head, input.head.filter(item => !existing.active.some(active => active.workshopId === item.workshopId)))
      existing.total += existing.head.length - previousHeadSize
    }
    existing.retryFailed = existing.retryFailed || input.retryFailed === true
    existing.includeBackfill = existing.includeBackfill || input.includeBackfill !== false
    return toQueueDto(existing)
  }

  if (existing?.status === 'paused' && !input.head && input.includeBackfill === undefined) {
    existing.pauseRequested = false
    existing.cancelRequested = false
    existing.status = 'running'
    existing.retryFailed = input.retryFailed === true
    existing.success = 0
    existing.failed = 0
    existing.lastError = null
    existing.nextBatchAt = null
    existing.updatedAt = new Date().toISOString()
    launchQueueWorker(existing)
    return toQueueDto(existing)
  }

  const batchSize = resolveModDownloadBatchSize()
  const head = input.head ? mergeQueueItems([], input.head) : []
  const state: InstanceQueueState = {
    instanceId,
    installPath,
    status: 'running',
    batchSize,
    head,
    active: [],
    total: head.length,
    success: 0,
    failed: 0,
    batchIndex: 0,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastError: null,
    warnings: [],
    nextBatchAt: null,
    pauseRequested: false,
    cancelRequested: false,
    runPromise: null,
    waitingIds: [],
    retryFailed: input.retryFailed === true,
    mods: [],
    eligibleIds: [],
    requestedIds: new Set(head.map(item => item.workshopId)),
    includeBackfill: input.includeBackfill !== false,
  }
  queueStates.set(instanceId, state)
  launchQueueWorker(state)
  return toQueueDto(state)
}

export function pauseModDownloadQueue(instanceId: string): ModDownloadQueueDto | null {
  const state = queueStates.get(instanceId.trim())
  if (!state) return null
  state.pauseRequested = true
  if (state.active.length > 0) {
    const stopped = cancelDstWorkshopDownloads(`modq-${state.instanceId}`)
    if (!stopped && state.active.every(item => modInstallJobs.get(buildJobKey(state.instanceId, item.workshopId))?.phase === 'waiting_steamcmd')) {
      void cancelSteamcmdInstallContainer(`modq-${state.instanceId}`).catch(() => {})
    }
  }
  state.status = state.runPromise ? 'pausing' : 'paused'
  state.updatedAt = new Date().toISOString()
  return toQueueDto(state)
}

export async function cancelModDownloadQueue(instanceId: string): Promise<ModDownloadQueueDto | null> {
  const state = queueStates.get(instanceId.trim())
  if (!state) return null
  state.cancelRequested = true
  state.pauseRequested = true
  state.status = state.runPromise ? 'pausing' : 'paused'
  state.updatedAt = new Date().toISOString()
  if (state.active.length > 0) {
    if (!cancelDstWorkshopDownloads(`modq-${state.instanceId}`)) {
      await cancelSteamcmdInstallContainer(`modq-${state.instanceId}`)
    }
  }
  return toQueueDto(state)
}

export async function resolveModDownloadQueueState(input: {
  instanceId: string
  installPath: string
}): Promise<ModDownloadQueueDto> {
  const instanceId = input.instanceId.trim()
  const mods = await modDownloadRuntime.listInstanceMods(instanceId)
  const state = queueStates.get(instanceId)
  const plan = await buildBackfillPlan({
    ...input,
    mods,
    now: Date.now(),
    rootIds: state && (state.runPromise || state.status === 'paused') && !state.includeBackfill ? state.requestedIds : undefined,
  })
  if (state) {
    state.mods = mods
    state.eligibleIds = plan.eligibleIds
    state.waitingIds = plan.eligibleIds.filter(id => mods.find(mod => mod.workshopId === id)?.installStatus === 'pending' && !state.active.some(item => item.workshopId === id))
    recalcQueueTotal(state, mods)
    return toQueueDto(state)
  }
  const eligible = mods.filter(mod => mod.installStatus === 'pending' && plan.eligibleIds.includes(mod.workshopId))
  const missingIds = plan.eligibleIds.filter(id => !mods.some(mod => mod.workshopId === id))
  const batchSize = resolveModDownloadBatchSize()
  return {
    instanceId,
    status: 'idle',
    phase: null,
    items: [
      ...mods.map(mod => ({
        workshopId: mod.workshopId,
        installStatus: mod.installStatus,
        phase: mod.installStatus === 'ready' ? 'ready' : mod.installStatus === 'failed' ? 'failed' : plan.eligibleIds.includes(mod.workshopId) ? (mod.nextRetryAt ? 'retry_wait' : 'queued') : 'inactive',
        error: mod.installError,
        nextRetryAt: mod.nextRetryAt,
      } as ModDownloadQueueItemDto)),
      ...missingIds.map(workshopId => ({ workshopId, installStatus: 'pending' as const, phase: 'queued' as const, error: MISSING_MOD_CONTENT_ERROR, nextRetryAt: null })),
    ],
    eligibleCount: eligible.length + missingIds.length,
    inactiveMissingCount: mods.filter(mod => mod.installStatus === 'pending' && !plan.eligibleIds.includes(mod.workshopId)).length,
    retryableFailedCount: mods.filter(mod => mod.installStatus === 'failed' && plan.eligibleIds.includes(mod.workshopId)).length,
    total: eligible.length + missingIds.length,
    queued: eligible.length + missingIds.length,
    downloading: 0,
    success: 0,
    failed: 0,
    currentWorkshopIds: [],
    queueWorkshopIds: [...eligible.map(mod => mod.workshopId), ...missingIds],
    batchSize,
    currentBatchIndex: 0,
    nextBatchAt: plan.nextAvailableAt,
    startedAt: null,
    updatedAt: null,
    lastError: null,
    warnings: plan.warnings,
  }
}

export async function waitForModDownloadQueueIdle(instanceId: string): Promise<void> {
  const state = queueStates.get(instanceId.trim())
  if (state?.runPromise) await state.runPromise
  await Promise.resolve()
}

async function resolveReadyWithoutQueue(instanceId: string, workshopId: string): Promise<ModInstallJobDto> {
  const now = new Date().toISOString()
  const record: ModInstallJobRecord = {
    instanceId,
    workshopId,
    status: 'success',
    phase: null,
    error: null,
    startedAt: now,
    finishedAt: now,
  }
  modInstallJobs.set(buildJobKey(instanceId, workshopId), record)
  return toJobDto(record)
}

async function prepareRequestedItems(instanceId: string, installPath: string, items: ModDownloadQueueItem[]): Promise<ModDownloadQueueItem[]> {
  const rootIds = new Set(items.map(item => item.workshopId))
  let mods = await modDownloadRuntime.listInstanceMods(instanceId)
  const plan = await buildBackfillPlan({ instanceId, installPath, mods, now: Date.now(), rootIds, persistDependencies: true })
  for (const mod of mods) {
    if (plan.eligibleIds.includes(mod.workshopId) && !rootIds.has(mod.workshopId) && (mod.installStatus === 'failed' || mod.nextRetryAt)) {
      await patchMod(instanceId, mod.workshopId, { installStatus: 'pending', installError: null, retryCount: 0, nextRetryAt: null })
    }
  }
  mods = await modDownloadRuntime.listInstanceMods(instanceId)
  const ordered = await buildBackfillPlan({ instanceId, installPath, mods, now: Date.now(), rootIds })
  const explicit = new Map<string, ModDownloadQueueItem>()
  for (const item of items) if (!explicit.has(item.workshopId) || item.payload) explicit.set(item.workshopId, item)
  return ordered.order.map(workshopId => explicit.get(workshopId) ?? { workshopId, force: false, source: 'backfill' as const })
}

async function registerRequestedDownload(
  input: ModDownloadJobInput,
  downloadIds: string[],
  previousStatus: DbInstanceMod['installStatus'] | undefined,
): Promise<ModDownloadQueueItem[]> {
  const workshopId = input.payload.workshopId.trim()
  if (previousStatus === 'failed') {
    await patchMod(input.instanceId, workshopId, { installStatus: 'pending', installError: null, retryCount: 0, nextRetryAt: null })
  }
  await upsertPendingModRecord(input)
  for (const id of downloadIds.filter(id => id !== workshopId)) {
    const existing = await modDownloadRuntime.getInstanceModByWorkshopId(input.instanceId, id)
    if (existing?.installStatus === 'ready') continue
    await upsertPendingModRecord({ ...input, force: false, payload: { workshopId: id, enabled: existing?.enabled ?? true } })
  }
  beginJobRecords(input.instanceId, [workshopId])
  return downloadIds.map(id => ({
    workshopId: id,
    force: id === workshopId && input.force === true,
    source: 'user',
    payload: id === workshopId ? input.payload : undefined,
  }))
}

export async function enqueueModDownload(input: ModDownloadJobInput): Promise<ModInstallJobDto> {
  const workshopId = input.payload.workshopId.trim()
  const downloadIds = collectDownloadWorkshopIds(input.payload)
  const existingMod = await modDownloadRuntime.getInstanceModByWorkshopId(input.instanceId, workshopId)
  const force = input.force === true || existingMod?.downloadIntent === 'update'
  const filesReady = downloadIds.every(id => isDstWorkshopModPresent(input.installPath, id))

  if (!force && existingMod?.installStatus === 'ready' && filesReady) {
    const outcomes = await ensureDstUgcModLayout(input.installPath, downloadIds)
    if (outcomes.every(outcome => outcome.status !== 'failed')) return resolveReadyWithoutQueue(input.instanceId, workshopId)
  }

  const jobKey = buildJobKey(input.instanceId, workshopId)
  const currentRecord = modInstallJobs.get(jobKey)
  if (currentRecord?.status === 'downloading') {
    const queueState = queueStates.get(input.instanceId)
    const queued = Boolean(queueState && [...queueState.head, ...queueState.active].some(item => item.workshopId === workshopId))
    if (queued || modInstallJobsInFlight.has(jobKey)) return toJobDto(currentRecord)
  }

  const head = await registerRequestedDownload({ ...input, force }, downloadIds, existingMod?.installStatus)
  await startModDownloadQueue({
    instanceId: input.instanceId,
    installPath: input.installPath,
    head: await prepareRequestedItems(input.instanceId, input.installPath, head),
    includeBackfill: false,
  })
  return getModInstallJob(input.instanceId, workshopId)
}

export async function enqueueModDownloads(input: {
  instanceId: string
  installPath: string
  payloads: ModInstallPayload[]
  force?: boolean
}): Promise<ModInstallJobDto[]> {
  const jobs: ModInstallJobDto[] = []
  const head: ModDownloadQueueItem[] = []
  for (const payload of input.payloads) {
    const workshopId = payload.workshopId.trim()
    if (!workshopId) continue
    const current = queueStates.get(input.instanceId)
    if (current && [...current.head, ...current.active].some(item => item.workshopId === workshopId)) {
      jobs.push(getModInstallJob(input.instanceId, workshopId))
      continue
    }
    const downloadIds = collectDownloadWorkshopIds(payload)
    const existingMod = await modDownloadRuntime.getInstanceModByWorkshopId(input.instanceId, workshopId)
    const force = input.force === true || existingMod?.downloadIntent === 'update'
    const filesReady = downloadIds.every(id => isDstWorkshopModPresent(input.installPath, id))
    if (!force && existingMod?.installStatus === 'ready' && filesReady) {
      jobs.push(await resolveReadyWithoutQueue(input.instanceId, workshopId))
      continue
    }
    const items = await registerRequestedDownload({ instanceId: input.instanceId, installPath: input.installPath, payload, force }, downloadIds, existingMod?.installStatus)
    for (const item of items) head.push(item)
    jobs.push(getModInstallJob(input.instanceId, workshopId))
  }
  if (head.length > 0) {
    await startModDownloadQueue({
      instanceId: input.instanceId,
      installPath: input.installPath,
      head: await prepareRequestedItems(input.instanceId, input.installPath, head),
      includeBackfill: false,
    })
  }
  return jobs
}

export function getModInstallJob(instanceId: string, workshopId: string): ModInstallJobDto {
  const key = buildJobKey(instanceId, workshopId.trim())
  const record = modInstallJobs.get(key)
  if (!record) {
    return { instanceId, workshopId: workshopId.trim(), status: 'not_found', phase: null, error: null, startedAt: null, finishedAt: null }
  }
  return toJobDto(record)
}

export async function resolveModInstallJob(instanceId: string, workshopId: string): Promise<ModInstallJobDto> {
  const normalizedId = workshopId.trim()
  const memoryJob = getModInstallJob(instanceId, normalizedId)
  if (memoryJob.status !== 'not_found') return memoryJob
  const mod = await modDownloadRuntime.getInstanceModByWorkshopId(instanceId, normalizedId)
  if (!mod) return memoryJob
  if (mod.installStatus === 'ready') {
    return { instanceId, workshopId: normalizedId, status: 'success', phase: null, error: null, startedAt: mod.updatedAt, finishedAt: mod.updatedAt }
  }
  if (mod.installStatus === 'failed') {
    return { instanceId, workshopId: normalizedId, status: 'failed', phase: null, error: mod.installError, startedAt: mod.updatedAt, finishedAt: mod.updatedAt }
  }
  return { instanceId, workshopId: normalizedId, status: 'downloading', phase: null, error: mod.installError, startedAt: mod.updatedAt, finishedAt: null }
}

export function listModInstallJobs(instanceId: string, workshopIds?: string[]): ModInstallJobDto[] {
  const normalizedIds = workshopIds?.map(id => id.trim()).filter(Boolean)
  const jobs: ModInstallJobDto[] = []
  for (const record of modInstallJobs.values()) {
    if (record.instanceId !== instanceId) continue
    if (normalizedIds && normalizedIds.length > 0 && !normalizedIds.includes(record.workshopId)) continue
    jobs.push(toJobDto(record))
  }
  return jobs
}

export async function waitForModInstallJob(instanceId: string, workshopId: string): Promise<void> {
  const key = buildJobKey(instanceId, workshopId.trim())
  const task = modInstallJobsInFlight.get(key)
  if (task) {
    await task
    return
  }
  await waitForModDownloadQueueIdle(instanceId)
}

export function resetModInstallJobsForTest() {
  modInstallJobs.clear()
  modInstallJobsInFlight.clear()
  resetModDownloadQueueForTest()
}

export function resetModDownloadQueueForTest() {
  queueStates.clear()
}

export function setModDownloadRetryDelaysForTest(delays: number[]) {
  modDownloadRuntime.retryDelaysMs = [...delays]
}

export function resetModDownloadRetryDelaysForTest() {
  modDownloadRuntime.retryDelaysMs = [...MOD_DOWNLOAD_RETRY_DELAYS_MS]
}

export function setModDownloadExecutorForTest(executor: typeof downloadDstWorkshopMods) {
  modDownloadRuntime.executor = executor
}

export function resetModDownloadExecutorForTest() {
  modDownloadRuntime.executor = downloadDstWorkshopMods
}

export function setModDownloadDbHooksForTest(hooks: {
  listInstanceMods?: typeof listInstanceMods
  getInstanceModByWorkshopId?: typeof getInstanceModByWorkshopId
  upsertInstanceMod?: typeof upsertInstanceMod
  updateInstanceModByWorkshopId?: typeof updateInstanceModByWorkshopId
  fetchWorkshopModMetadata?: typeof fetchWorkshopModMetadata
  getGlobalModBlacklistMap?: typeof getBlacklistLookupMapSafe
}) {
  if (hooks.listInstanceMods) modDownloadRuntime.listInstanceMods = hooks.listInstanceMods
  if (hooks.getInstanceModByWorkshopId) modDownloadRuntime.getInstanceModByWorkshopId = hooks.getInstanceModByWorkshopId
  if (hooks.upsertInstanceMod) modDownloadRuntime.upsertInstanceMod = hooks.upsertInstanceMod
  if (hooks.updateInstanceModByWorkshopId) modDownloadRuntime.updateInstanceModByWorkshopId = hooks.updateInstanceModByWorkshopId
  if (hooks.fetchWorkshopModMetadata) modDownloadRuntime.fetchWorkshopModMetadata = hooks.fetchWorkshopModMetadata
  if (hooks.getGlobalModBlacklistMap) modDownloadRuntime.getGlobalModBlacklistMap = hooks.getGlobalModBlacklistMap
}

export function resetModDownloadDbHooksForTest() {
  modDownloadRuntime.listInstanceMods = listInstanceMods
  modDownloadRuntime.getInstanceModByWorkshopId = getInstanceModByWorkshopId
  modDownloadRuntime.upsertInstanceMod = upsertInstanceMod
  modDownloadRuntime.updateInstanceModByWorkshopId = updateInstanceModByWorkshopId
  modDownloadRuntime.fetchWorkshopModMetadata = fetchWorkshopModMetadata
  modDownloadRuntime.getGlobalModBlacklistMap = getBlacklistLookupMapSafe
}
