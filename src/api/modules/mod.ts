import type {
  ModAccessStatusDto,
  ModImportCommit,
  ModImportInspection,
  ModImportBatchResult,
  ModImportLimits,
  ModImportSingleCommit,
  ModImportBatchCommit,
  ModIdentityResolvePayload,
  ModIdentityResolveResult,
  ModBatchUpdatePayload,
  ModConfigDto,
  ModConfigPayload,
  ModConfigSaveResult,
  ModDeleteResult,
  ModDownloadQueueDto,
  ModInstallJobDto,
  ModInstallPayload,
  ModListDto,
  ModMutationResult,
  ModReorderPayload,
  ModReorderResult,
  ModUpdateCheckPayload,
  ModUpdateCheckResult,
  SteamModListQueryResult,
  SteamModDetailDto,
  ModContentLocale,
  SteamModSort,
  SteamModTrendDays,
  ModUpdatePayload,
  GlobalModBlacklistAddPayload,
  GlobalModBlacklistBatchAddPayload,
  GlobalModBlacklistBatchResult,
  GlobalModBlacklistEntryDto,
  GlobalModBlacklistListDto,
  GlobalModBlacklistMutationResult,
  GlobalModBlacklistUpdatePayload,
} from '../../../shared/contracts/mod'
import type {
  ModAutoUpdateConfig,
  ModAutoUpdatePayload,
  ModAutoUpdateRunRequest,
  ModAutoUpdateState,
  ModAutoUpdateUpdateRequest,
} from '../../../shared/contracts/mod-auto-update'
import type {
  ModVersionHistoryDto,
  ModVersionItemDto,
  ModVersionRollbackResultDto,
} from '../../../shared/contracts/mod-version'
export type {
  ModAutoUpdateConfig,
  ModAutoUpdatePayload,
  ModAutoUpdateRunRequest,
  ModAutoUpdateState,
  ModAutoUpdateUpdateRequest,
  ModVersionHistoryDto,
  ModVersionItemDto,
  ModVersionRollbackResultDto,
}
import api from '../index'

export type {
  ModBatchUpdatePayload,
  ModConfigDefinition,
  ModConfigDto,
  ModConfigOption,
  ModConfigPayload,
  ModConfigSaveResult,
  ModConfigValues,
  ModDeleteResult,
  ModDownloadQueueDto,
  ModDownloadQueueStatus,
  ModIdentityResolvePayload,
  ModIdentityResolveResult,
  ModInstallJobDto,
  ModInstallJobPhase,
  ModInstallJobStatus,
  ModInstallPayload,
  ModInstallStatus,
  ModItemDto,
  ModListDto,
  ModMutationResult,
  ModReorderPayload,
  ModReorderResult,
  ModUpdateCheckPayload,
  ModUpdateCheckResult,
  ModUpdateCheckSummary,
  ModUpdateInfo,
  ModUpdateStatus,
  SteamModListQueryResultItem,
  SteamModListMeta,
  SteamModListQueryResult,
  SteamModDetailDto,
  ModContentLocale,
  SteamModSort,
  SteamModTrendDays,
  ModUpdatePayload,
  GlobalModBlacklistAddPayload,
  GlobalModBlacklistAffectedInstanceDto,
  GlobalModBlacklistBatchAddPayload,
  GlobalModBlacklistBatchResult,
  GlobalModBlacklistEntryDto,
  GlobalModBlacklistListDto,
  GlobalModBlacklistMutationResult,
  GlobalModBlacklistUpdatePayload,
} from '../../../shared/contracts/mod'

const MOD_INSTALL_JOB_POLL_INTERVAL_MS = 2000

function commitImport(instanceId: string, input: ModImportSingleCommit): Promise<{ data: ModMutationResult }>
function commitImport(instanceId: string, input: ModImportBatchCommit): Promise<{ data: ModImportBatchResult }>
function commitImport(instanceId: string, input: ModImportCommit): Promise<{ data: ModMutationResult | ModImportBatchResult }> {
  return api.post(`app/instances/${instanceId}/mods/import/commit`, input, { timeout: 0 }) as Promise<{ data: ModMutationResult | ModImportBatchResult }>
}

function createAbortError(): Error {
  const error = new Error('Mod 安装任务轮询已取消')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw createAbortError()
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    throwIfAborted(signal)
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      globalThis.clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(createAbortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function isModInstallJobTerminal(status: ModInstallJobDto['status']): boolean {
  return status === 'success' || status === 'failed' || status === 'not_found'
}

export default {
  getImportLimits: (instanceId: string) => api.get(`app/instances/${instanceId}/mods/import/limits`) as Promise<{ data: ModImportLimits }>,
  inspectImport: (instanceId: string, file: File, signal: AbortSignal, progress: (percent: number) => void) => api.post(`app/instances/${instanceId}/mods/import/inspect`, file, {
    params: { fileName: file.name },
    headers: { 'Content-Type': 'application/x-bsp-mod-archive' },
    signal,
    timeout: 0,
    onUploadProgress: event => progress(Math.min(100, Math.round(event.loaded / (event.total || file.size) * 100))),
  }) as Promise<{ data: ModImportInspection }>,
  commitImport,
  discardImport: (instanceId: string, importId: string) => api.delete(`app/instances/${instanceId}/mods/import/${importId}`),
  getModList: (instanceId: string, options?: { enrich?: string, suppressErrorToast?: boolean }) =>
    api.get(`app/instances/${instanceId}/mods`, {
      params: options?.enrich ? { enrich: options.enrich } : undefined,
      suppressErrorToast: options?.suppressErrorToast,
    }) as Promise<{ data: ModListDto }>,
  getSteamModList: (
    instanceId: string,
    params?: {
      keyword?: string
      page?: number
      pageSize?: number
      sort?: SteamModSort
      trendDays?: SteamModTrendDays
    },
    options?: {
      signal?: AbortSignal
    },
  ) => api.get(`app/instances/${instanceId}/mods/steam`, {
    params,
    signal: options?.signal,
    suppressErrorToast: true,
    // 单独给超时：后端对上游的总预算是 10 秒，走到降级也会在这个量级返回结果。
    // 沿用全局 60 秒的话，上游被干扰时用户要对着转圈等一分钟才知道「连不上」。
    timeout: 15_000,
  }) as Promise<{ data: SteamModListQueryResult }>,
  getSteamModDetail: (
    instanceId: string,
    workshopId: string,
    options?: { locale?: ModContentLocale },
  ) => api.get(`app/instances/${instanceId}/mods/steam/${workshopId}`, {
    params: options?.locale ? { locale: options.locale } : undefined,
  }) as Promise<{ data: SteamModDetailDto }>,
  installMod: (instanceId: string, payload: ModInstallPayload) =>
    api.post(`app/instances/${instanceId}/mods/install`, payload) as Promise<{ data: ModInstallJobDto }>,
  batchUpdateMods: (instanceId: string, payload: ModBatchUpdatePayload) =>
    api.post(`app/instances/${instanceId}/mods/batch-update`, payload) as Promise<{ data: ModInstallJobDto[] }>,
  checkModUpdates: (instanceId: string, payload?: ModUpdateCheckPayload) =>
    api.post(`app/instances/${instanceId}/mods/check-updates`, payload ?? {}) as Promise<{ data: ModUpdateCheckResult }>,
  resolveModIdentity: (
    instanceId: string,
    payload: ModIdentityResolvePayload,
    options?: { suppressErrorToast?: boolean },
  ) =>
    api.post(`app/instances/${instanceId}/mods/resolve-identity`, payload, {
      suppressErrorToast: options?.suppressErrorToast,
    }) as Promise<{ data: ModIdentityResolveResult }>,
  getModInstallJob: (instanceId: string, workshopId: string) =>
    api.get(`app/instances/${instanceId}/mods/install-jobs/${workshopId}`) as Promise<{ data: ModInstallJobDto }>,
  listModInstallJobs: (instanceId: string, workshopIds?: string[]) =>
    api.get(`app/instances/${instanceId}/mods/install-jobs`, {
      params: workshopIds?.length ? { workshopIds: workshopIds.join(',') } : undefined,
    }) as Promise<{ data: ModInstallJobDto[] }>,
  pollModInstallJob: async (
    instanceId: string,
    workshopId: string,
    options?: {
      intervalMs?: number
      onUpdate?: (job: ModInstallJobDto) => void
      signal?: AbortSignal
    },
  ): Promise<ModInstallJobDto> => {
    const intervalMs = options?.intervalMs ?? MOD_INSTALL_JOB_POLL_INTERVAL_MS
    while (true) {
      throwIfAborted(options?.signal)
      const { data } = await api.get(`app/instances/${instanceId}/mods/install-jobs/${workshopId}`, {
        signal: options?.signal,
      }) as { data: ModInstallJobDto }
      options?.onUpdate?.(data)
      if (isModInstallJobTerminal(data.status)) {
        return data
      }
      await sleep(intervalMs, options?.signal)
    }
  },
  updateMod: (instanceId: string, modId: string, payload: ModUpdatePayload) =>
    api.put(`app/instances/${instanceId}/mods/${modId}`, payload) as Promise<{ data: ModMutationResult }>,
  getModConfig: (instanceId: string, modId: string) =>
    api.get(`app/instances/${instanceId}/mods/${modId}/config`) as Promise<{ data: ModConfigDto }>,
  updateModConfig: (instanceId: string, modId: string, payload: ModConfigPayload) =>
    api.put(`app/instances/${instanceId}/mods/${modId}/config`, payload) as Promise<{ data: ModConfigSaveResult }>,
  reorderMods: (instanceId: string, payload: ModReorderPayload) =>
    api.put(`app/instances/${instanceId}/mods/reorder`, payload) as Promise<{ data: ModReorderResult }>,
  /** 实例级下载队列状态：前端只轮询这一个接口，不再为每个 Mod 各起一个轮询 */
  getModDownloadQueue: (instanceId: string) =>
    api.get(`app/instances/${instanceId}/mods/download-queue`) as Promise<{ data: ModDownloadQueueDto }>,
  getModAccessStatus: (instanceId: string) =>
    api.get(`app/instances/${instanceId}/mods/access-status`) as Promise<{ data: ModAccessStatusDto }>,
  startModDownloadQueue: (instanceId: string, options?: { retryFailed?: boolean }) =>
    api.post(`app/instances/${instanceId}/mods/download-queue/start`, options ?? {}) as Promise<{ data: ModDownloadQueueDto }>,
  pauseModDownloadQueue: (instanceId: string) =>
    api.post(`app/instances/${instanceId}/mods/download-queue/pause`, {}) as Promise<{ data: ModDownloadQueueDto }>,
  cancelModDownloadQueue: (instanceId: string) =>
    api.post(`app/instances/${instanceId}/mods/download-queue/cancel`, {}) as Promise<{ data: ModDownloadQueueDto }>,
  deleteMod: (instanceId: string, modId: string) =>
    api.delete(`app/instances/${instanceId}/mods/${modId}`) as Promise<{ data: ModDeleteResult }>,
  getModVersionHistory: (instanceId: string, modId: string) =>
    api.get(`app/instances/${instanceId}/mods/${modId}/versions`) as Promise<{ data: ModVersionHistoryDto }>,
  rollbackModVersion: (instanceId: string, modId: string, versionId: string) =>
    api.post(`app/instances/${instanceId}/mods/${modId}/rollback`, { versionId }) as Promise<{ data: ModVersionRollbackResultDto }>,
  getModAutoUpdate: (instanceId: string) =>
    api.get(`app/instances/${instanceId}/mods/auto-update`) as Promise<{ data: ModAutoUpdatePayload }>,
  saveModAutoUpdate: (instanceId: string, payload: ModAutoUpdateUpdateRequest) =>
    api.put(`app/instances/${instanceId}/mods/auto-update`, payload) as Promise<{ data: ModAutoUpdatePayload }>,
  runModAutoUpdate: (instanceId: string, payload?: ModAutoUpdateRunRequest) =>
    api.post(`app/instances/${instanceId}/mods/auto-update/run`, payload ?? {}) as Promise<{
      data: {
        instanceId: string
        outcome: string
        message: string
        updatedWorkshopIds: string[]
        skippedPinnedIds: string[]
        state: ModAutoUpdateState
      }
    }>,
  getGlobalModBlacklist: () =>
    api.get('app/mod-blacklist') as Promise<{ data: GlobalModBlacklistListDto }>,
  addGlobalModBlacklist: (payload: GlobalModBlacklistAddPayload) =>
    api.post('app/mod-blacklist', payload) as Promise<{ data: GlobalModBlacklistMutationResult }>,
  batchAddGlobalModBlacklist: (payload: GlobalModBlacklistBatchAddPayload) =>
    api.post('app/mod-blacklist/batch', payload) as Promise<{ data: GlobalModBlacklistBatchResult }>,
  updateGlobalModBlacklist: (workshopId: string, payload: GlobalModBlacklistUpdatePayload) =>
    api.put(`app/mod-blacklist/${encodeURIComponent(workshopId)}`, payload) as Promise<{ data: GlobalModBlacklistEntryDto }>,
  deleteGlobalModBlacklist: (workshopId: string) =>
    api.delete(`app/mod-blacklist/${encodeURIComponent(workshopId)}`) as Promise<{ data: { workshopId: string, deleted: boolean } }>,
}
