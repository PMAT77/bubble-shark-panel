import { randomUUID } from 'node:crypto'
import { readBrandEnv } from '../../../../shared/brand-env'
import type {
  ModDownloadFailureStage,
  ModDownloadProgress,
  ModDownloadQueueDto,
  ModDownloadQueueItemDto,
  ModDownloadQueueStatus,
  ModInstallJobDto,
  ModInstallJobPhase,
  ModInstallJobStatus,
  ModInstallPayload,
} from '../../../../shared/contracts/mod'
import { downloadDstWorkshopMods } from '../../infra/game-adapter/dst/mod-download'
import { fetchWorkshopModMetadata } from '../../infra/game-adapter/dst/steam-workshop'
import type { DbInstanceMod } from '../../shared/db/index'
import {
  getInstanceModByWorkshopId,
  listInstanceMods,
  updateInstanceModByWorkshopId,
  upsertInstanceMod,
} from '../../shared/db/index'
import { MISSING_MOD_CONTENT_ERROR } from './mod-readiness-service'
import { getBlacklistLookupMapSafe } from './mod-blacklist-service'

export interface ModDownloadJobInput {
  instanceId: string
  installPath: string
  payload: ModInstallPayload
  /** 为 true 时跳过「已就绪且文件存在」短路，强制重新下载 */
  force?: boolean
}

export interface ModInstallJobRecord {
  taskId?: string | null
  progress?: ModDownloadProgress | null
  reusedBytes?: number
  failureStage?: ModDownloadFailureStage
  errorCode?: string
  instanceId: string
  workshopId: string
  status: Exclude<ModInstallJobStatus, 'not_found'>
  phase: ModInstallJobPhase | null
  error: string | null
  startedAt: string | null
  finishedAt: string | null
}

/** 队列里的一项 */
export interface ModDownloadQueueItem {
  workshopId: string
  force: boolean
  /** user = 用户显式订阅/更新（失败即失败，立即反馈）；backfill = 补齐缺失内容（失败进退避） */
  source: 'user' | 'backfill'
  /** user 项带上订阅 payload：成功后据此写回依赖映射 */
  payload?: ModInstallPayload
}

export interface InstanceQueueState {
  instanceId: string
  installPath: string
  status: ModDownloadQueueStatus
  batchSize: number
  head: ModDownloadQueueItem[]
  active: ModDownloadQueueItem[]
  total: number
  success: number
  failed: number
  batchIndex: number
  startedAt: string | null
  updatedAt: string | null
  lastError: string | null
  warnings: string[]
  nextBatchAt: string | null
  pauseRequested: boolean
  cancelRequested: boolean
  runPromise: Promise<void> | null
  waitingIds: string[]
  retryFailed: boolean
  mods: DbInstanceMod[]
  eligibleIds: string[]
  requestedIds: Set<string>
  includeBackfill: boolean
}

export const MOD_DOWNLOAD_RETRY_DELAYS_MS = [10_000, 30_000]
export const MOD_DOWNLOAD_MAX_ATTEMPTS = 3

const MOD_DOWNLOAD_BATCH_SIZE_ENV = 'BSP_MOD_DOWNLOAD_COALESCE_LIMIT'
const MOD_DOWNLOAD_BATCH_SIZE_DEFAULT = 5
const MOD_DOWNLOAD_BATCH_SIZE_MAX = 10

export const modInstallJobs = new Map<string, ModInstallJobRecord>()
export const modInstallJobsInFlight = new Map<string, Promise<void>>()
export const queueStates = new Map<string, InstanceQueueState>()

export const modDownloadRuntime = {
  retryDelaysMs: [...MOD_DOWNLOAD_RETRY_DELAYS_MS],
  executor: downloadDstWorkshopMods as typeof downloadDstWorkshopMods,
  listInstanceMods: listInstanceMods as typeof listInstanceMods,
  getInstanceModByWorkshopId: getInstanceModByWorkshopId as typeof getInstanceModByWorkshopId,
  upsertInstanceMod: upsertInstanceMod as typeof upsertInstanceMod,
  updateInstanceModByWorkshopId: updateInstanceModByWorkshopId as typeof updateInstanceModByWorkshopId,
  fetchWorkshopModMetadata: fetchWorkshopModMetadata as typeof fetchWorkshopModMetadata,
  getGlobalModBlacklistMap: getBlacklistLookupMapSafe as typeof getBlacklistLookupMapSafe,
}

export function readPositiveIntEnv(key: string, fallback: number): number {
  const rawValue = readBrandEnv(key)
  if (!rawValue) {
    return fallback
  }
  const parsed = Number.parseInt(rawValue, 10)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return fallback
  }
  return parsed
}

export function resolveModDownloadBatchSize(): number {
  const configured = readPositiveIntEnv(MOD_DOWNLOAD_BATCH_SIZE_ENV, MOD_DOWNLOAD_BATCH_SIZE_DEFAULT)
  return Math.min(configured, MOD_DOWNLOAD_BATCH_SIZE_MAX)
}

export function isModDownloadAutoStartEnabled(): boolean {
  return readPositiveIntEnv('BSP_MOD_DOWNLOAD_AUTO_START', 0) === 1
}

export function buildJobKey(instanceId: string, workshopId: string) {
  return `${instanceId}:${workshopId}`
}

export function normalizeDependencyIds(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  const unique = new Set<string>()
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) {
      unique.add(item.trim())
    }
  }
  return [...unique]
}

export function uniqueOrderedIds(ids: string[]): string[] {
  return [...new Set(ids.map(id => id.trim()).filter(Boolean))]
}

export function collectDownloadWorkshopIds(payload: ModInstallPayload): string[] {
  const dependencyIds = normalizeDependencyIds(payload.dependencyIds)
  const workshopId = payload.workshopId.trim()
  const ordered = dependencyIds.filter(id => id !== workshopId)
  if (workshopId) {
    ordered.push(workshopId)
  }
  return uniqueOrderedIds(ordered)
}

export function toJobDto(record: ModInstallJobRecord): ModInstallJobDto {
  return {
    taskId: record.taskId ?? null,
    progress: record.progress ?? null,
    ...(record.reusedBytes !== undefined ? { reusedBytes: record.reusedBytes } : {}),
    ...(record.failureStage ? { failureStage: record.failureStage, errorCode: record.errorCode } : {}),
    instanceId: record.instanceId,
    workshopId: record.workshopId,
    status: record.status,
    phase: record.phase,
    error: record.error,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
  }
}

export function patchJobRecord(
  instanceId: string,
  workshopId: string,
  patch: Partial<ModInstallJobRecord>,
) {
  const key = buildJobKey(instanceId, workshopId)
  const existing = modInstallJobs.get(key)
  if (!existing) {
    return
  }
  modInstallJobs.set(key, { ...existing, ...patch })
}

export function beginJobRecords(instanceId: string, workshopIds: string[]) {
  const startedAt = new Date().toISOString()
  for (const workshopId of workshopIds) {
    modInstallJobs.set(buildJobKey(instanceId, workshopId), {
      taskId: randomUUID(),
      progress: null,
      instanceId,
      workshopId,
      status: 'downloading',
      phase: 'waiting_download',
      error: null,
      startedAt,
      finishedAt: null,
    })
  }
}

export function finishJobRecord(
  instanceId: string,
  workshopId: string,
  status: 'success' | 'failed',
  error: string | null,
) {
  patchJobRecord(instanceId, workshopId, {
    status,
    phase: null,
    error,
    finishedAt: new Date().toISOString(),
  })
}

export function trackBatchInFlight(instanceId: string, workshopIds: string[]): () => void {
  const keys = workshopIds.map(workshopId => buildJobKey(instanceId, workshopId))
  const resolvers: Array<() => void> = []
  for (const key of keys) {
    modInstallJobsInFlight.set(key, new Promise<void>((resolve) => {
      resolvers.push(resolve)
    }))
  }
  return () => {
    for (const key of keys) {
      modInstallJobsInFlight.delete(key)
    }
    for (const resolve of resolvers) {
      resolve()
    }
  }
}

export function toQueueDto(state: InstanceQueueState): ModDownloadQueueDto {
  const activeCount = state.active.length
  const activePhases = state.active.map(item => modInstallJobs.get(buildJobKey(state.instanceId, item.workshopId))?.phase)
  const phase = state.active.length > 0
    ? (activePhases.find(value => value === 'downloading') ?? activePhases.find(Boolean) ?? 'waiting_download')
    : state.nextBatchAt ? 'retry_wait' as const : null
  const queuedIds = new Set([...state.head.map(item => item.workshopId), ...state.waitingIds, ...state.eligibleIds])
  const items: ModDownloadQueueItemDto[] = state.mods.map((mod) => {
    const active = state.active.some(item => item.workshopId === mod.workshopId)
    const job = modInstallJobs.get(buildJobKey(state.instanceId, mod.workshopId))
    const status = active && job?.status === 'failed' ? 'failed' : active ? 'pending' : mod.installStatus
    return {
      workshopId: mod.workshopId,
      installStatus: status,
      taskId: job?.taskId ?? null,
      progress: job?.progress ?? null,
      ...(job?.reusedBytes !== undefined ? { reusedBytes: job.reusedBytes } : {}),
      ...(job?.failureStage ? { failureStage: job.failureStage, errorCode: job.errorCode } : {}),
      phase: active && job?.status === 'failed'
        ? 'failed'
        : active
          ? (job?.phase ?? 'waiting_download')
          : status === 'ready'
            ? 'ready'
            : status === 'failed'
              ? 'failed'
              : queuedIds.has(mod.workshopId)
                ? (mod.nextRetryAt ? 'retry_wait' : 'queued')
                : 'inactive',
      error: job?.error ?? mod.installError,
      nextRetryAt: mod.nextRetryAt,
    }
  })
  for (const id of queuedIds) {
    if (items.some(item => item.workshopId === id)) continue
    items.push({ workshopId: id, installStatus: 'pending', phase: 'queued', error: MISSING_MOD_CONTENT_ERROR, nextRetryAt: null })
  }
  return {
    instanceId: state.instanceId,
    status: state.status,
    phase,
    items,
    eligibleCount: items.filter(item => item.installStatus === 'pending' && item.phase !== 'inactive').length,
    inactiveMissingCount: items.filter(item => item.phase === 'inactive').length,
    retryableFailedCount: items.filter(item => item.phase === 'failed' && queuedIds.has(item.workshopId)).length,
    total: state.total,
    queued: Math.max(0, state.total - state.success - state.failed - activeCount),
    downloading: activePhases.filter(value => value === 'downloading').length,
    success: state.success,
    failed: state.failed,
    currentWorkshopIds: state.active.map(item => item.workshopId),
    queueWorkshopIds: uniqueOrderedIds([
      ...state.head.map(item => item.workshopId),
      ...state.waitingIds,
    ]),
    batchSize: state.batchSize,
    currentBatchIndex: state.batchIndex,
    nextBatchAt: state.nextBatchAt,
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
    lastError: state.lastError,
    warnings: state.warnings,
  }
}
