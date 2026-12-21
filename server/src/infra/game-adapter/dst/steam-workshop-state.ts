import fs from 'node:fs'
import path from 'node:path'
import { readBrandEnv } from '../../../../../shared/brand-env'
import { loadServerConfig } from '../../../shared/config'
import type {
  ModLocalizedTextMap,
  SteamModSort,
  SteamModTrendDays,
  SteamModUpstreamSource,
} from '../../../../../shared/contracts/mod'
import { isSteamWorkshopFetchError, SteamWorkshopFetchError } from './steam-http'
import type { SteamModRawItem, SteamVoteData } from './workshop-browse-page'

/** DST 专用服务器 Mod 标签，与 Steam 创意工坊「server_only_mod」筛选一致 */
export const DST_SERVER_ONLY_MOD_TAG = 'server_only_mod'

function readPositiveIntEnv(key: string, fallback: number): number {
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

/**
 * 反代地址归一化：**必须以 `/` 结尾**才算作「带路径前缀」。
 */
function normalizeBaseUrl(raw: string, fallback: string): string {
  const trimmed = raw.trim()
  if (!trimmed) {
    return fallback
  }
  try {
    const parsed = new URL(trimmed)
    const pathname = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`
    return `${parsed.origin}${pathname}${parsed.search}`
  }
  catch {
    return fallback
  }
}

export const STEAM_API_BASE_URL = normalizeBaseUrl(
  readBrandEnv('BSP_STEAM_WEBAPI_BASE_URL') ?? '',
  'https://api.steampowered.com/',
)
export const WORKSHOP_BROWSE_URL = normalizeBaseUrl(
  readBrandEnv('BSP_STEAM_COMMUNITY_BASE_URL') ?? '',
  'https://steamcommunity.com/',
)
export const STEAM_WEBAPI_KEY = readBrandEnv('BSP_STEAM_WEBAPI_KEY')?.trim() || ''
export const STEAM_RELAY_URL = readBrandEnv('BSP_STEAM_RELAY_URL')?.trim() || ''
export const STEAM_RELAY_TOKEN = readBrandEnv('BSP_STEAM_RELAY_TOKEN')?.trim() || ''
export const IS_UNIT_TEST = readBrandEnv('BSP_UNIT_TEST') === '1'
export const FETCH_TIMEOUT_MS = readPositiveIntEnv('BSP_STEAM_WORKSHOP_FETCH_TIMEOUT_MS', 12_000)
export const FETCH_RETRY_TIMES = readPositiveIntEnv('BSP_STEAM_WORKSHOP_FETCH_RETRY_TIMES', 2)
export const FETCH_RETRY_BASE_DELAY_MS = readPositiveIntEnv('BSP_STEAM_WORKSHOP_FETCH_RETRY_BASE_DELAY_MS', 300)
export const OFFICIAL_TIMEOUT_MS = readPositiveIntEnv('BSP_STEAM_WORKSHOP_OFFICIAL_TIMEOUT_MS', 5_000)
export const RELAY_TIMEOUT_MS = readPositiveIntEnv('BSP_STEAM_WORKSHOP_RELAY_TIMEOUT_MS', 5_000)
export const FAST_FAIL_TIMEOUT_MS = readPositiveIntEnv('BSP_STEAM_WORKSHOP_FAST_FAIL_TIMEOUT_MS', 3_500)
export const TOTAL_BUDGET_MS = readPositiveIntEnv('BSP_STEAM_WORKSHOP_TOTAL_BUDGET_MS', 10_000)
export const DEFAULT_PAGE_SIZE = 20
export const MAX_PAGE_SIZE = 50
export const DEFAULT_SORT: SteamModSort = 'trend'
export const DEFAULT_TREND_DAYS: SteamModTrendDays = 7
export const CACHE_TTL_MS = readPositiveIntEnv('BSP_STEAM_WORKSHOP_CACHE_TTL_MS', 2 * 60 * 1000)
export const STALE_CACHE_TTL_MS = readPositiveIntEnv('BSP_STEAM_WORKSHOP_STALE_TTL_MS', 30 * 60 * 1000)
export const OFFLINE_CACHE_TTL_MS = readPositiveIntEnv(
  'BSP_STEAM_WORKSHOP_OFFLINE_TTL_MS',
  7 * 24 * 60 * 60 * 1000,
)
export const WORKSHOP_DETAIL_CACHE_TTL_MS = readPositiveIntEnv('BSP_STEAM_WORKSHOP_DETAIL_CACHE_TTL_MS', 5 * 60 * 1000)
export const WORKSHOP_RATING_CACHE_TTL_MS = readPositiveIntEnv('BSP_STEAM_WORKSHOP_RATING_CACHE_TTL_MS', 10 * 60 * 1000)
export const WORKSHOP_METADATA_CACHE_TTL_MS = readPositiveIntEnv('BSP_STEAM_WORKSHOP_METADATA_CACHE_TTL_MS', 10 * 60 * 1000)
export const WORKSHOP_METADATA_BATCH_SIZE = readPositiveIntEnv('BSP_STEAM_WORKSHOP_METADATA_BATCH_SIZE', 100)
export const WORKSHOP_METADATA_MAX_BATCHES = readPositiveIntEnv('BSP_STEAM_WORKSHOP_METADATA_MAX_BATCHES', 10)
const RATE_LIMIT_WINDOW_MS = readPositiveIntEnv('BSP_STEAM_WORKSHOP_RATE_LIMIT_WINDOW_MS', 1000)
const RATE_LIMIT_PER_KEY = IS_UNIT_TEST
  ? 100_000
  : readPositiveIntEnv('BSP_STEAM_WORKSHOP_RATE_LIMIT_PER_KEY', 2)
const RATE_LIMIT_GLOBAL = IS_UNIT_TEST
  ? 100_000
  : readPositiveIntEnv('BSP_STEAM_WORKSHOP_RATE_LIMIT_GLOBAL', 8)
const CIRCUIT_BREAKER_FAIL_THRESHOLD = IS_UNIT_TEST
  ? 100_000
  : readPositiveIntEnv('BSP_STEAM_WORKSHOP_CIRCUIT_FAIL_THRESHOLD', 6)
const CIRCUIT_BREAKER_OPEN_MS = readPositiveIntEnv('BSP_STEAM_WORKSHOP_CIRCUIT_OPEN_MS', 30 * 1000)
export interface ResolveSteamWorkshopCacheFileOptions {
  disableDiskCache?: boolean
  envCacheFile?: string | undefined
  dbPath?: string | undefined
  cwd?: string
}

/**
 * 解析 Steam 创意工坊磁盘缓存文件路径：
 * 优先显式环境变量；默认跟随数据库同级 cache/ 目录（与 audit/、console-logs/ 统一），
 * 避免写入桌面端安装目录或只读容器/release 目录。
 */
export function resolveSteamWorkshopDiskCacheFile(options: ResolveSteamWorkshopCacheFileOptions = {}): string {
  const disabled = options.disableDiskCache ?? (
    readBrandEnv('BSP_STEAM_WORKSHOP_DISABLE_DISK_CACHE') === '1'
    || process.env.NODE_ENV === 'test'
    || process.argv.includes('--test')
  )
  if (disabled) {
    return ''
  }
  const explicit = (options.envCacheFile ?? readBrandEnv('BSP_STEAM_WORKSHOP_CACHE_FILE'))?.trim()
  if (explicit) {
    return explicit
  }
  let dbPath = options.dbPath?.trim()
  if (!dbPath) {
    try {
      dbPath = loadServerConfig().dbPath
    }
    catch {
      dbPath = ''
    }
  }
  if (dbPath) {
    return path.join(path.dirname(dbPath), 'cache', 'steam-workshop-mod-cache.json')
  }
  return path.resolve(options.cwd ?? process.cwd(), 'data', 'cache', 'steam-workshop-mod-cache.json')
}

export const CACHE_SCHEMA_VERSION = 10
export const WORKSHOP_DETAIL_CACHE_SCHEMA = 3
export const STEAM_UPSTREAM_USER_MESSAGE = '无法连接 Steam 创意工坊'

export interface SteamModRawResult {
  keyword: string
  page: number
  pageSize: number
  sort: SteamModSort
  trendDays: SteamModTrendDays
  hasMore: boolean
  totalCount: number | null
  totalPages: number | null
  sourceUrl: string
  upstreamSource: SteamModUpstreamSource
  items: SteamModRawItem[]
}

export interface SteamModCacheEntry {
  refreshFailed?: boolean
  fetchedAt: number
  expiresAt: number
  staleExpiresAt: number
  /** 离线兜底窗口的截止时间；超过之后这份缓存才真正作废 */
  offlineExpiresAt: number
  data: SteamModRawResult
}

export interface WorkshopDetailCacheData {
  workshopId: string
  previewImage: string | null
  fileSize: number | null
  tags: string[]
  publishedAt: string | null
  updatedAt: string | null
  detailUrl: string
  creatorName: string | null
  titles: ModLocalizedTextMap
  descriptions: ModLocalizedTextMap
}

interface PersistedCachePayload {
  entries: Record<string, SteamModCacheEntry>
  details?: Record<string, { fetchedAt: number, schemaVersion: number, data: WorkshopDetailCacheData }>
}

export interface NormalizedSteamQuery {
  keyword: string
  page: number
  requestedPageSize: number
  sort: SteamModSort
  trendDays: SteamModTrendDays
}

export interface SourceQuery extends NormalizedSteamQuery {
  deadline?: number
  timeoutMs: number
  /** 已有一个源失败过：后续源不重试 */
  fastFail: boolean
}

export interface SteamWorkshopSource {
  name: SteamModUpstreamSource
  enabled: boolean
  /** 该源的请求超时；失败过一次之后会改用 FAST_FAIL 超时 */
  timeoutMs: number
  /** 健康状态下允许的额外重试次数 */
  retryTimes: number
  queryMods: (query: SourceQuery) => Promise<SteamModRawResult>
}

export interface SourceHealth {
  consecutiveFailures: number
  openUntil: number
  lastSuccessAt: number | null
}

export type SteamCallChannel = 'user' | 'background'

export interface SteamQueryFilesResponseItem {
  publishedfileid?: string
  title?: string
  preview_url?: string
  file_url?: string
  url?: string
  vote_data?: SteamVoteData
}

export interface SteamQueryFilesResponse {
  response?: {
    total?: number
    numperpage?: number
    next_cursor?: string
    publishedfiledetails?: SteamQueryFilesResponseItem[]
  }
}

export interface PublishedFileDetailItem {
  publishedfileid?: string
  result?: number
  creator?: string
  title?: string
  description?: string
  preview_url?: string
  file_size?: number
  time_created?: number
  time_updated?: number
  tags?: Array<{ tag?: string }>
  vote_data?: SteamVoteData
}

/** 工坊单条元数据：名称、缩略图、最新版本时间（ISO）与体积 */
export interface WorkshopModMetadata {
  /** 工坊标题；查询不到时为 null */
  title: string | null
  previewImage: string | null
  /** time_updated 转 ISO；上游未返回时为 null */
  updatedAt: string | null
  fileSize: number | null
}

export interface SteamFetchMetrics {
  steam_fetch_success_total: number
  steam_fetch_success_by_source: Record<SteamModUpstreamSource, number>
  steam_fetch_fail_total: Record<string, number>
  steam_fetch_fail_by_source: Record<SteamModUpstreamSource, number>
  steam_fetch_latency_ms: number[]
  steam_cache_hit_total: {
    fresh: number
    stale: number
    miss: number
  }
  steam_circuit_open_total: number
  steam_last_success_source: SteamModUpstreamSource | null
  steam_last_success_at: number | null
}

export const steamModCache = new Map<string, SteamModCacheEntry>()
export const workshopDetailCache = new Map<string, { fetchedAt: number, schemaVersion: number, data: WorkshopDetailCacheData }>()
export const workshopRatingCache = new Map<string, { rating: number | null, expiresAt: number }>()
export const workshopMetadataCache = new Map<string, { value: WorkshopModMetadata, expiresAt: number }>()
export const steamModInFlight = new Map<string, Promise<SteamModRawResult>>()
export const steamBackgroundRefreshing = new Set<string>()
const perKeyRequestBuckets = new Map<string, number[]>()
const globalRequestBucket: number[] = []
export const steamFetchMetrics: SteamFetchMetrics = {
  steam_fetch_success_total: 0,
  steam_fetch_success_by_source: {
    official: 0,
    relay: 0,
    html: 0,
  },
  steam_fetch_fail_total: {},
  steam_fetch_fail_by_source: {
    official: 0,
    relay: 0,
    html: 0,
  },
  steam_fetch_latency_ms: [],
  steam_cache_hit_total: {
    fresh: 0,
    stale: 0,
    miss: 0,
  },
  steam_circuit_open_total: 0,
  steam_last_success_source: null,
  steam_last_success_at: null,
}
const steamCircuitState = new Map<SteamModUpstreamSource, SourceHealth>()
let diskCacheLoaded = false
let diskPersistTimer: NodeJS.Timeout | null = null

function normalizePage(value: number | undefined): number {
  if (!Number.isInteger(value) || !value || value < 1) {
    return 1
  }
  return value
}

function normalizePageSize(value: number | undefined): number {
  if (!Number.isInteger(value) || !value || value < 1) {
    return DEFAULT_PAGE_SIZE
  }
  return Math.min(MAX_PAGE_SIZE, value)
}

export function normalizeSort(value: string | undefined): SteamModSort {
  if (value === 'mostrecent' || value === 'totaluniquesubscribers' || value === 'relevance') {
    return value
  }
  return DEFAULT_SORT
}

function normalizeTrendDays(value: number | undefined): SteamModTrendDays {
  const accepted: SteamModTrendDays[] = [1, 7, 30, 90, 180, 365, -1]
  if (typeof value === 'number' && accepted.includes(value as SteamModTrendDays)) {
    return value as SteamModTrendDays
  }
  return DEFAULT_TREND_DAYS
}

export function resolveBrowseSort(sort: SteamModSort): string {
  if (sort === 'relevance') {
    return 'textsearch'
  }
  return sort
}

export function buildBrowseUrl(
  keyword: string,
  page: number,
  pageSize: number,
  sort: SteamModSort,
  trendDays: SteamModTrendDays,
): string {
  const browseSort = resolveBrowseSort(sort)
  const url = new URL('workshop/browse/', WORKSHOP_BROWSE_URL)
  url.searchParams.set('appid', '322330')
  url.searchParams.append('requiredtags[]', DST_SERVER_ONLY_MOD_TAG)
  url.searchParams.set('section', 'readytouseitems')
  url.searchParams.set('browsesort', browseSort)
  url.searchParams.set('actualsort', browseSort)
  if (sort === 'trend') {
    url.searchParams.set('days', String(trendDays))
  }
  url.searchParams.set('searchtext', keyword)
  url.searchParams.set('p', String(page))
  url.searchParams.set('numperpage', String(pageSize))
  return url.toString()
}

export function normalizeQuery(input: {
  keyword?: string
  page?: number
  pageSize?: number
  sort?: string
  trendDays?: number
}): NormalizedSteamQuery {
  return {
    keyword: input.keyword?.trim() ?? '',
    page: normalizePage(input.page),
    requestedPageSize: normalizePageSize(input.pageSize),
    sort: normalizeSort(input.sort),
    trendDays: normalizeTrendDays(input.trendDays),
  }
}

export function createCacheKey(query: NormalizedSteamQuery): string {
  return JSON.stringify({
    schemaVersion: CACHE_SCHEMA_VERSION,
    keyword: query.keyword,
    page: query.page,
    pageSize: query.requestedPageSize,
    sort: query.sort,
    trendDays: query.trendDays,
  })
}

function isPersistedCacheEntryCompatible(cacheKey: string, entry: SteamModCacheEntry): boolean {
  try {
    const parsed = JSON.parse(cacheKey) as { schemaVersion?: number }
    if (parsed.schemaVersion === CACHE_SCHEMA_VERSION) {
      return true
    }
  }
  catch {
    // ignore invalid cache key
  }
  return entry.data.totalPages != null || entry.data.totalCount != null
}

export function waitFor(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

export function remainingTimeout(deadline: number, maximum: number): number {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new SteamWorkshopFetchError('STEAM_TIMEOUT', 'Steam 请求等待超时')
  return Math.min(remaining, maximum)
}

export function isRetryableSteamError(error: SteamWorkshopFetchError): boolean {
  return error.code === 'STEAM_TIMEOUT'
    || error.code === 'STEAM_RATE_LIMIT'
    || error.code === 'STEAM_UPSTREAM_UNAVAILABLE'
}

const TECHNICAL_STEAM_ERROR_PATTERNS = [
  /^Command failed:/i,
  /powershell/i,
  /ParserError/i,
  /CategoryInfo/i,
  /FullyQualifiedErrorId/i,
  /At line:\d+/i,
  /Invoke-WebRequest/i,
  /IncompleteHashLiteral/i,
  /Unexpected token/i,
]

export function sanitizeSteamUserFacingMessage(message: string, fallback = STEAM_UPSTREAM_USER_MESSAGE): string {
  const normalized = message.trim()
  if (!normalized) {
    return fallback
  }
  if (TECHNICAL_STEAM_ERROR_PATTERNS.some(pattern => pattern.test(normalized))) {
    return fallback
  }
  return normalized
}

export function mapUnknownToSteamError(error: unknown): SteamWorkshopFetchError {
  if (isSteamWorkshopFetchError(error)) {
    return error
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError') {
      return new SteamWorkshopFetchError('STEAM_TIMEOUT', '请求 Steam 超时')
    }
    if (error.message.includes('fetch failed')) {
      return new SteamWorkshopFetchError('STEAM_UPSTREAM_UNAVAILABLE', STEAM_UPSTREAM_USER_MESSAGE)
    }
    return new SteamWorkshopFetchError(
      'STEAM_UPSTREAM_UNAVAILABLE',
      sanitizeSteamUserFacingMessage(error.message),
    )
  }
  return new SteamWorkshopFetchError('STEAM_UPSTREAM_UNAVAILABLE', STEAM_UPSTREAM_USER_MESSAGE)
}

export function sanitizeSteamSourceUrl(value: string): string {
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol)) return ''
    url.username = ''
    url.password = ''
    const sensitiveKeys = Array.from(url.searchParams.keys()).filter(key => /key|token|password|secret|authorization/i.test(key))
    for (const key of sensitiveKeys) url.searchParams.delete(key)
    return url.toString()
  }
  catch { return '' }
}

function pruneTimestampBucket(bucket: number[], now: number): number[] {
  const threshold = now - RATE_LIMIT_WINDOW_MS
  return bucket.filter(timestamp => timestamp > threshold)
}

function consumeRateLimit(map: Map<string, number[]>, key: string, limit: number, now: number): number {
  const current = pruneTimestampBucket(map.get(key) ?? [], now)
  map.set(key, current)
  if (current.length >= limit) {
    const retryAfter = RATE_LIMIT_WINDOW_MS - (now - current[0])
    return Math.max(100, retryAfter)
  }
  current.push(now)
  map.set(key, current)
  return 0
}

export function assertRateLimit(cacheKey: string) {
  const now = Date.now()
  const globalRetryAfter = (() => {
    const next = pruneTimestampBucket(globalRequestBucket, now)
    globalRequestBucket.length = 0
    globalRequestBucket.push(...next)
    if (globalRequestBucket.length >= RATE_LIMIT_GLOBAL) {
      return Math.max(100, RATE_LIMIT_WINDOW_MS - (now - globalRequestBucket[0]))
    }
    globalRequestBucket.push(now)
    return 0
  })()
  const keyRetryAfter = consumeRateLimit(perKeyRequestBuckets, cacheKey, RATE_LIMIT_PER_KEY, now)
  const retryAfterMs = Math.max(globalRetryAfter, keyRetryAfter)
  if (retryAfterMs > 0) {
    throw new SteamWorkshopFetchError('STEAM_RATE_LIMIT', 'Steam 拉取频率过高，请稍后重试', retryAfterMs)
  }
}

/** 单个上游源是否还在熔断冷却中 */
export function isSourceOpen(name: SteamModUpstreamSource, now = Date.now()): boolean {
  const state = steamCircuitState.get(name)
  return Boolean(state && state.openUntil > now)
}

/**
 * 源健康度排序：按「最近成功过的排前面」。
 */
export function healthRank(name: SteamModUpstreamSource): number {
  const state = steamCircuitState.get(name)
  if (!state || state.lastSuccessAt === null) {
    return 1
  }
  return 0
}

export function assertCircuitBreaker(name: SteamModUpstreamSource) {
  const now = Date.now()
  const state = steamCircuitState.get(name)
  if (state && state.openUntil > now) {
    throw new SteamWorkshopFetchError(
      'STEAM_UPSTREAM_UNAVAILABLE',
      'Steam 创意工坊暂时不可用，请稍后重试',
      state.openUntil - now,
    )
  }
}

export function markCircuitSuccess(name: SteamModUpstreamSource) {
  steamCircuitState.set(name, {
    consecutiveFailures: 0,
    openUntil: 0,
    lastSuccessAt: Date.now(),
  })
}

export function markCircuitFailure(name: SteamModUpstreamSource, channel: SteamCallChannel = 'user') {
  const state = steamCircuitState.get(name)
    ?? { consecutiveFailures: 0, openUntil: 0, lastSuccessAt: null }
  if (channel === 'background') {
    steamCircuitState.set(name, state)
    return
  }
  state.consecutiveFailures += 1
  if (state.consecutiveFailures >= CIRCUIT_BREAKER_FAIL_THRESHOLD) {
    state.openUntil = Date.now() + CIRCUIT_BREAKER_OPEN_MS
    state.consecutiveFailures = 0
    steamFetchMetrics.steam_circuit_open_total += 1
  }
  steamCircuitState.set(name, state)
}

export function persistSteamCache(filePath: string) {
  const now = Date.now()
  for (const [key, entry] of steamModCache) if (entry.offlineExpiresAt <= now) steamModCache.delete(key)
  for (const [key, entry] of workshopDetailCache) if (entry.fetchedAt + OFFLINE_CACHE_TTL_MS <= now) workshopDetailCache.delete(key)
  const entries = Object.fromEntries(steamModCache)
  const details = Object.fromEntries(workshopDetailCache)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const temporary = `${filePath}.tmp`
  fs.writeFileSync(temporary, JSON.stringify({ entries, details } satisfies PersistedCachePayload), 'utf8')
  fs.renameSync(temporary, filePath)
}

export function scheduleCachePersist() {
  const filePath = resolveSteamWorkshopDiskCacheFile()
  if (!filePath) {
    return
  }
  if (diskPersistTimer) {
    return
  }
  diskPersistTimer = setTimeout(() => {
    diskPersistTimer = null
    try {
      persistSteamCache(resolveSteamWorkshopDiskCacheFile() || filePath)
    }
    catch {
      // 持久缓存写入失败不影响主流程
    }
  }, 200)
}

export function loadDiskCacheOnce(filePath = resolveSteamWorkshopDiskCacheFile(), force = false) {
  if (diskCacheLoaded && !force) {
    return
  }
  diskCacheLoaded = true
  if (!filePath) {
    return
  }
  try {
    if (!fs.existsSync(filePath)) {
      return
    }
    const raw = fs.readFileSync(filePath, 'utf8')
    if (!raw.trim()) {
      return
    }
    const payload = JSON.parse(raw) as PersistedCachePayload
    const now = Date.now()
    for (const [id, entry] of Object.entries(payload.details ?? {})) {
      if (entry?.schemaVersion === WORKSHOP_DETAIL_CACHE_SCHEMA && entry.fetchedAt + OFFLINE_CACHE_TTL_MS > now && entry.data?.workshopId === id) {
        workshopDetailCache.set(id, entry)
      }
    }
    for (const [cacheKey, entry] of Object.entries(payload.entries ?? {})) {
      const offlineExpiresAt = entry?.offlineExpiresAt ?? entry?.staleExpiresAt ?? 0
      if (offlineExpiresAt > now && entry.data) {
        if (!isPersistedCacheEntryCompatible(cacheKey, entry)) {
          continue
        }
        const normalizedEntry: SteamModCacheEntry = {
          ...entry,
          offlineExpiresAt,
          data: {
            ...entry.data,
            upstreamSource: entry.data.upstreamSource ?? 'html',
            totalCount: entry.data.totalCount ?? null,
            totalPages: entry.data.totalPages ?? null,
          },
        }
        steamModCache.set(cacheKey, normalizedEntry)
      }
    }
  }
  catch {
    // 读取失败时忽略持久缓存
  }
}

export function setCacheEntry(cacheKey: string, raw: SteamModRawResult) {
  const now = Date.now()
  steamModCache.set(cacheKey, {
    fetchedAt: now,
    expiresAt: now + CACHE_TTL_MS,
    staleExpiresAt: now + STALE_CACHE_TTL_MS,
    offlineExpiresAt: now + OFFLINE_CACHE_TTL_MS,
    data: { ...raw, sourceUrl: sanitizeSteamSourceUrl(raw.sourceUrl) },
  })
  scheduleCachePersist()
}

export function resetSteamWorkshopRuntimeForTests() {
  steamModCache.clear()
  steamModInFlight.clear()
  steamBackgroundRefreshing.clear()
  workshopDetailCache.clear()
  workshopRatingCache.clear()
  workshopMetadataCache.clear()
  perKeyRequestBuckets.clear()
  globalRequestBucket.length = 0
  steamCircuitState.clear()
  if (diskPersistTimer) {
    clearTimeout(diskPersistTimer)
    diskPersistTimer = null
  }
}
