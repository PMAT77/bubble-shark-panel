import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { PermissionKey } from '../../../../shared/constants/permissions'
import type {
  ModContentLocale,
  ModInstallJobDto,
  ModInstallStatus,
  ModItemDto,
  ModListDto,
  SteamModSort,
  SteamModTrendDays,
} from '../../../../shared/contracts/mod'
import { DEFAULT_MOD_CONTENT_LOCALE } from '../../../../shared/contracts/mod'
import { resolveInstanceInstallPath } from '../../infra/game-adapter/dst/cluster-service'
import { readModDependencyMap } from '../../infra/game-adapter/dst/mod-service'
import {
  fetchWorkshopPreviewImages,
  fetchWorkshopRatings,
  isSteamWorkshopFetchError,
} from '../../infra/game-adapter/dst/steam-workshop'
import {
  getGameInstanceById,
  getInstanceModByWorkshopId,
  listInstanceMods,
  updateInstanceModByWorkshopId,
  type DbGlobalModBlacklistEntry,
} from '../../shared/db/index'
import { getBlacklistLookupMapSafe } from './mod-blacklist-service'
import { authorizeInstance } from '../system/auth'
import { getModDownloadQueueSnapshot, listModInstallJobs } from './mod-download-service'
import type { ModReadinessResult } from './mod-readiness-service'
import { resolveStoredModUpdateStatus } from './mod-update-service'

/** 单次 Mod 列表请求补缩略图的上限（见 enrichMissingModPreviewImages） */
const PREVIEW_ENRICH_LIMIT = 12
/** 明显不是 Mod 名字的脏值：展示时一律回落为 workshop-<id>，真实名称由「检查更新」按工坊标题补回 */
const UNRESOLVED_MOD_NAME_PATTERN = /^(null|undefined|nil|nan|false|true)$/i

export const MOD_INSTANCE_MESSAGES = {
  wrongNode: '当前仅支持本地节点实例 Mod 管理',
  wrongGame: '当前仅支持 DST 实例 Mod 管理',
  missingInstallPath: '实例安装目录不存在，请先完成安装',
}

export function authorizeModInstance(request: FastifyRequest, permission: PermissionKey) {
  const params = request.params as { instanceId?: string } | undefined
  return authorizeInstance(request, params?.instanceId?.trim() ?? '', permission)
}

export function normalizeWorkshopId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function normalizeDependencyIds(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  const unique = new Set<string>()
  for (const item of value) {
    const workshopId = normalizeWorkshopId(item)
    if (workshopId) {
      unique.add(workshopId)
    }
  }
  return [...unique]
}

export function normalizePositiveNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value
  }
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value, 10)
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed
    }
  }
  return fallback
}

export function normalizeSteamSort(value: unknown): SteamModSort {
  if (value === 'mostrecent' || value === 'totaluniquesubscribers' || value === 'relevance') {
    return value
  }
  return 'trend'
}

export function normalizeModContentLocale(value: unknown): ModContentLocale {
  if (value === 'en-US' || value === 'en') {
    return 'en-US'
  }
  return DEFAULT_MOD_CONTENT_LOCALE
}

export function normalizeTrendDays(value: unknown): SteamModTrendDays {
  const accepted: SteamModTrendDays[] = [1, 7, 30, 90, 180, 365, -1]
  if (typeof value === 'number' && accepted.includes(value as SteamModTrendDays)) {
    return value as SteamModTrendDays
  }
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value, 10)
    if (accepted.includes(parsed as SteamModTrendDays)) {
      return parsed as SteamModTrendDays
    }
  }
  return 7
}

export function parseModListEnrich(value: unknown): { enrichRatings: boolean, enrichPreviews: boolean } {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) {
    return { enrichRatings: false, enrichPreviews: false }
  }
  const parts = raw.split(',').map(part => part.trim())
  return {
    enrichRatings: parts.includes('ratings'),
    enrichPreviews: parts.includes('previews'),
  }
}

export function buildSubscribedModStatusMap(
  mods: Awaited<ReturnType<typeof listInstanceMods>>,
): Map<string, ModInstallStatus> {
  return new Map(mods.map(mod => [mod.workshopId, mod.installStatus]))
}

export function normalizeSteamWorkshopError(error: unknown): {
  message: string
  data: Record<string, unknown>
} {
  if (isSteamWorkshopFetchError(error)) {
    if (error.code === 'STEAM_TIMEOUT') {
      return {
        message: '拉取 Steam 超时，请检查网络后重试',
        data: { steamErrorCode: error.code },
      }
    }
    if (error.code === 'STEAM_RATE_LIMIT') {
      return {
        message: 'Steam 请求频率过高，请稍后重试',
        data: {
          steamErrorCode: error.code,
          retryAfterMs: error.retryAfterMs ?? undefined,
        },
      }
    }
    if (error.code === 'STEAM_PARSE_FAILED') {
      return {
        message: 'Steam 页面结构变化导致解析失败，请稍后重试',
        data: { steamErrorCode: error.code },
      }
    }
    return {
      message: '无法连接 Steam 创意工坊，请检查服务器网络或代理设置后重试',
      data: {
        steamErrorCode: error.code,
        retryAfterMs: error.retryAfterMs ?? undefined,
      },
    }
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.message.includes('fetch failed')) {
      return {
        message: '无法连接 Steam 创意工坊，请检查服务器网络或代理设置后重试',
        data: {},
      }
    }
    const technicalPatterns = [
      /^Command failed:/i,
      /powershell/i,
      /ParserError/i,
      /CategoryInfo/i,
      /FullyQualifiedErrorId/i,
      /At line:\d+/i,
    ]
    const message = error.message.trim()
    if (!message || technicalPatterns.some(pattern => pattern.test(message))) {
      return {
        message: '无法连接 Steam 创意工坊，请检查服务器网络或代理设置后重试',
        data: {},
      }
    }
    return { message, data: {} }
  }
  return {
    message: '拉取 Steam 创意工坊模组失败',
    data: {},
  }
}

export function getRuntimeRiskTip(instanceStatus: ModListDto['instanceStatus']): string | null {
  if (instanceStatus !== 'running') {
    return null
  }
  return '实例运行中修改 Mod 可能导致玩家同步失败，建议在停服窗口执行并重启实例。'
}

function resolveDisplayModName(name: string | null | undefined, workshopId: string): string {
  const trimmed = name?.trim() ?? ''
  if (!trimmed || UNRESOLVED_MOD_NAME_PATTERN.test(trimmed)) {
    return `workshop-${workshopId}`
  }
  return trimmed
}

function toDto(
  mod: Awaited<ReturnType<typeof listInstanceMods>>[number],
  dependencyMap: Record<string, string[]>,
  installedIds: Set<string>,
  ratingMap: Map<string, number | null>,
  blacklistMap: Map<string, DbGlobalModBlacklistEntry> = new Map(),
): ModItemDto {
  const dependencyIds = dependencyMap[mod.workshopId] ?? []
  const missingDependencyIds = dependencyIds.filter(id => !installedIds.has(id))
  const dependentModIds = Object.entries(dependencyMap)
    .filter(([workshopId, dependencies]) => workshopId !== mod.workshopId && dependencies.includes(mod.workshopId))
    .map(([workshopId]) => workshopId)
  const blacklistEntry = blacklistMap.get(mod.workshopId)
  return {
    id: mod.id,
    workshopId: mod.workshopId,
    name: resolveDisplayModName(mod.name, mod.workshopId),
    previewImage: mod.previewImage,
    rating: ratingMap.get(mod.workshopId) ?? null,
    enabled: mod.enabled,
    pinned: Boolean(mod.pinned),
    loadOrder: mod.loadOrder,
    version: mod.version,
    contentSource: mod.contentSource,
    installStatus: mod.installStatus,
    installError: mod.installError,
    localUpdatedAt: mod.localUpdatedAt,
    remoteUpdatedAt: mod.remoteUpdatedAt,
    updateCheckedAt: mod.updateCheckedAt,
    updateStatus: resolveStoredModUpdateStatus(mod),
    dependencyIds,
    missingDependencyIds,
    dependentModIds,
    blacklisted: Boolean(blacklistEntry),
    blacklistReason: blacklistEntry?.reason ?? null,
    createdAt: mod.createdAt,
    updatedAt: mod.updatedAt,
  }
}

function buildActiveInstallJobs(
  instanceId: string,
  mods: Awaited<ReturnType<typeof listInstanceMods>>,
): ModInstallJobDto[] {
  const memoryJobs = listModInstallJobs(instanceId)
  const queue = getModDownloadQueueSnapshot(instanceId)
  const queueRunning = queue?.status === 'running' || queue?.status === 'pausing'
  if (!queueRunning || !queue) {
    return memoryJobs
  }
  const trackedIds = new Set(memoryJobs.map(job => job.workshopId))
  const queueIds = new Set([...queue.currentWorkshopIds, ...queue.queueWorkshopIds])
  const syntheticJobs: ModInstallJobDto[] = []
  for (const mod of mods) {
    if (mod.installStatus !== 'pending' || trackedIds.has(mod.workshopId)) {
      continue
    }
    if (!queueIds.has(mod.workshopId)) {
      continue
    }
    syntheticJobs.push({
      instanceId,
      workshopId: mod.workshopId,
      status: 'downloading',
      phase: null,
      error: null,
      startedAt: mod.updatedAt,
      finishedAt: null,
    })
  }
  return [...memoryJobs, ...syntheticJobs]
}

export function collectPendingWorkshopIds(
  instanceId: string,
  mods: Awaited<ReturnType<typeof listInstanceMods>>,
): Set<string> {
  const pending = new Set(
    mods.filter(mod => mod.installStatus === 'pending').map(mod => mod.workshopId),
  )
  for (const job of listModInstallJobs(instanceId)) {
    if (job.status === 'downloading') {
      pending.add(job.workshopId)
    }
  }
  return pending
}

async function enrichMissingModPreviewImages(instanceId: string, mods: Awaited<ReturnType<typeof listInstanceMods>>) {
  const missingIds = mods
    .filter(mod => !mod.previewImage?.trim())
    .map(mod => mod.workshopId)
    .slice(0, PREVIEW_ENRICH_LIMIT)
  if (missingIds.length === 0) {
    return
  }
  const previewMap = await fetchWorkshopPreviewImages(missingIds)
  await Promise.all(missingIds.map(async (workshopId) => {
    const previewImage = previewMap.get(workshopId)
    if (!previewImage) {
      return
    }
    await updateInstanceModByWorkshopId(instanceId, workshopId, { previewImage })
  }))
}

export async function buildModListPayload(
  instanceId: string,
  options?: { enrichRatings?: boolean, enrichPreviews?: boolean },
): Promise<ModListDto> {
  const instance = await getGameInstanceById(instanceId)
  if (!instance) {
    throw new Error('实例不存在')
  }
  const installPath = resolveInstanceInstallPath(instance)
  let mods = await listInstanceMods(instanceId)
  if (options?.enrichPreviews) {
    await enrichMissingModPreviewImages(instanceId, mods)
    mods = await listInstanceMods(instanceId)
  }
  const dependencyMap = readModDependencyMap(installPath)
  const installedIds = new Set(
    mods.filter(item => item.installStatus === 'ready').map(item => item.workshopId),
  )
  const ratingMap = options?.enrichRatings
    ? await fetchWorkshopRatings(mods.map(item => item.workshopId))
    : new Map<string, number | null>(mods.map(item => [item.workshopId, null]))
  const blacklistMap = await getBlacklistLookupMapSafe(mods.map(item => item.workshopId))
  return {
    instanceId,
    instanceName: instance.name,
    instanceStatus: instance.status,
    riskTip: getRuntimeRiskTip(instance.status),
    mods: mods.map(item => toDto(item, dependencyMap, installedIds, ratingMap, blacklistMap)),
    activeInstallJobs: buildActiveInstallJobs(instanceId, mods),
  }
}

export async function buildLightweightModDto(instanceId: string, workshopId: string): Promise<ModItemDto | null> {
  const mod = await getInstanceModByWorkshopId(instanceId, workshopId)
  if (!mod) {
    return null
  }
  const instance = await getGameInstanceById(instanceId)
  if (!instance) {
    return null
  }
  const installPath = resolveInstanceInstallPath(instance)
  const dependencyMap = readModDependencyMap(installPath)
  const readyMods = await listInstanceMods(instanceId)
  const installedIds = new Set(
    readyMods.filter(item => item.installStatus === 'ready').map(item => item.workshopId),
  )
  const blacklistMap = await getBlacklistLookupMapSafe([mod.workshopId])
  return toDto(mod, dependencyMap, installedIds, new Map([[mod.workshopId, null]]), blacklistMap)
}

export async function enrichInstallJobDto(instanceId: string, job: ModInstallJobDto): Promise<ModInstallJobDto> {
  if (job.status !== 'success') {
    return job
  }
  const mod = await buildLightweightModDto(instanceId, job.workshopId)
  return mod ? { ...job, mod } : job
}

export function normalizeLoadOrder(mods: Awaited<ReturnType<typeof listInstanceMods>>) {
  return mods
    .sort((a, b) => a.loadOrder - b.loadOrder || a.createdAt.localeCompare(b.createdAt))
    .map((mod, index) => ({ ...mod, loadOrder: index }))
}

/** 把一次状态校准的结果落到日志，便于排查「面板说就绪、游戏里没有」 */
export function logModReadinessResult(app: FastifyInstance, instanceId: string, result: ModReadinessResult) {
  if (result.demotedToPending.length > 0) {
    app.log.warn(
      { instanceId, workshopIds: result.demotedToPending },
      'Mod 创意工坊内容缺失，已由「已就绪」降级为等待下载',
    )
  }
  for (const item of result.markedFailed) {
    app.log.warn(
      { instanceId, workshopId: item.workshopId, error: item.error },
      'Mod 文件未能落位到 ugc_mods，DST 启动时无法加载该 Mod',
    )
  }
  if (result.renamed.length > 0) {
    app.log.info({ instanceId, renamed: result.renamed }, '已按 modinfo.lua 补齐 Mod 名称')
  }
}
