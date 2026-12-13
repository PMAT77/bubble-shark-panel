import { randomUUID } from 'node:crypto'
import { readBrandEnv } from '../../../../../shared/brand-env'
import {
  type ModInstallStatus,
  resolveModLocalizedText,
  type SteamModListMeta,
  type SteamModListQueryResult,
  type SteamModUpstreamSource,
} from '../../../../../shared/contracts/mod'
import { observeSteamAccess, observeSteamMarketCache } from './steam-access-observation'
import {
  describeSteamProxy,
  resolveSteamProxyConfig,
  SteamWorkshopFetchError,
} from './steam-http'
import {
  enrichWorkshopItemRatings,
  mapPublishedFileDetailToDto,
  parseSteamPersonaNameFromCommunityXml,
} from './steam-workshop-detail'
import {
  buildPowerShellWorkshopFetchScript,
  resolveQueryType,
  resolveSteamSourcesForQuery,
  steamSources,
} from './steam-workshop-sources'
import {
  assertCircuitBreaker,
  assertRateLimit,
  buildBrowseUrl,
  CACHE_TTL_MS,
  createCacheKey,
  DEFAULT_PAGE_SIZE,
  DEFAULT_SORT,
  DEFAULT_TREND_DAYS,
  FAST_FAIL_TIMEOUT_MS,
  FETCH_RETRY_BASE_DELAY_MS,
  IS_UNIT_TEST,
  isRetryableSteamError,
  isSourceOpen,
  loadDiskCacheOnce,
  mapUnknownToSteamError,
  markCircuitFailure,
  markCircuitSuccess,
  type NormalizedSteamQuery,
  normalizeQuery,
  normalizeSort,
  OFFLINE_CACHE_TTL_MS,
  persistSteamCache,
  resetSteamWorkshopRuntimeForTests,
  resolveBrowseSort,
  sanitizeSteamSourceUrl,
  sanitizeSteamUserFacingMessage,
  setCacheEntry,
  type SourceQuery,
  STALE_CACHE_TTL_MS,
  steamBackgroundRefreshing,
  type SteamCallChannel,
  type SteamFetchMetrics,
  steamFetchMetrics,
  steamModCache,
  steamModInFlight,
  type SteamModRawResult,
  TOTAL_BUDGET_MS,
  waitFor,
  workshopDetailCache,
} from './steam-workshop-state'
import {
  buildWorkshopDetailUrl,
  detectHasMoreFromHtml,
  extractSsrWorkshopBrowseData,
  isKnownEmptyWorkshopBrowse,
  normalizeSteamRatingScore,
  parseLegacyWorkshopItemRating,
  parseWorkshopItems,
  resolveHtmlPaginationMeta,
  resolveItemRating,
  resolvePaginationTotals,
} from './workshop-browse-page'

export { isSteamWorkshopFetchError, SteamWorkshopFetchError } from './steam-http'
export {
  fetchWorkshopFileDetail,
  fetchWorkshopModMetadata,
  fetchWorkshopPreviewImages,
  fetchWorkshopRatings,
} from './steam-workshop-detail'
export type { WorkshopModMetadata } from './steam-workshop-state'

function toSteamResult(
  raw: SteamModRawResult,
  subscribedModStatusByWorkshopId: Map<string, ModInstallStatus>,
  pendingWorkshopIds: Set<string>,
  meta: SteamModListMeta,
): SteamModListQueryResult {
  return {
    ...raw,
    sourceUrl: sanitizeSteamSourceUrl(raw.sourceUrl),
    totalCount: raw.totalCount ?? null,
    totalPages: raw.totalPages ?? null,
    meta,
    pendingWorkshopIds: [...pendingWorkshopIds],
    items: raw.items.map((item) => {
      const subscribeStatus = subscribedModStatusByWorkshopId.get(item.workshopId) ?? null
      const subscribed = subscribeStatus !== null
      const isPending = pendingWorkshopIds.has(item.workshopId)
        || subscribeStatus === 'pending'
      return {
        ...item,
        rating: item.rating ?? null,
        subscribed,
        subscribeStatus,
        installed: subscribeStatus === 'ready',
        pendingDownload: isPending,
      }
    }),
  }
}

function resolveDegradedUpstreamMessage(error: SteamWorkshopFetchError): string {
  if (error.code === 'STEAM_TIMEOUT') {
    return '暂时无法连接 Steam 创意工坊，请稍后点击刷新重试'
  }
  if (error.code === 'STEAM_RATE_LIMIT') {
    return 'Steam 请求频率过高，请稍后点击刷新重试'
  }
  if (error.code === 'STEAM_PARSE_FAILED') {
    return 'Steam 创意工坊页面已改版，暂时无法解析列表，请稍后点击刷新重试'
  }
  if (error.code === 'STEAM_UPSTREAM_UNAVAILABLE') {
    return '暂时无法连接 Steam 创意工坊，请稍后点击刷新重试'
  }
  return sanitizeSteamUserFacingMessage(
    error.message,
    '暂时无法连接 Steam 创意工坊，请稍后点击刷新重试',
  )
}

function enrichMeta(
  meta: Omit<SteamModListMeta, 'upstreamSource' | 'lastSuccessSource' | 'lastSuccessAt'>,
  upstreamSource: SteamModUpstreamSource,
): SteamModListMeta {
  return {
    ...meta,
    upstreamSource,
    lastSuccessSource: steamFetchMetrics.steam_last_success_source ?? undefined,
    lastSuccessAt: steamFetchMetrics.steam_last_success_at
      ? new Date(steamFetchMetrics.steam_last_success_at).toISOString()
      : undefined,
  }
}

function buildDegradedEmptySteamResult(
  query: NormalizedSteamQuery,
  subscribedModStatusByWorkshopId: Map<string, ModInstallStatus>,
  pendingWorkshopIds: Set<string>,
  steamError: SteamWorkshopFetchError,
  traceId: string,
): SteamModListQueryResult {
  const sourceUrl = buildBrowseUrl(
    query.keyword,
    query.page,
    query.requestedPageSize,
    query.sort,
    query.trendDays,
  )
  return toSteamResult(
    {
      keyword: query.keyword,
      page: query.page,
      pageSize: query.requestedPageSize,
      sort: query.sort,
      trendDays: query.trendDays,
      hasMore: false,
      totalCount: null,
      totalPages: null,
      sourceUrl,
      upstreamSource: 'html',
      items: [],
    },
    subscribedModStatusByWorkshopId,
    pendingWorkshopIds,
    enrichMeta({
      cached: false,
      stale: false,
      cacheAgeMs: 0,
      source: 'live',
      fetchTraceId: traceId,
      upstreamUnavailable: true,
      upstreamMessage: resolveDegradedUpstreamMessage(steamError),
      retryAfterMs: steamError.retryAfterMs,
      steamErrorCode: steamError.code,
    }, 'html'),
  )
}

async function fetchLiveWithPolicy(
  query: NormalizedSteamQuery,
  cacheKey: string,
  traceId: string,
  channel: SteamCallChannel = 'user',
): Promise<SteamModRawResult> {
  let lastError: SteamWorkshopFetchError | null = null
  const enabledSources = resolveSteamSourcesForQuery(query)
  const deadline = Date.now() + TOTAL_BUDGET_MS
  let failedSourceSeen = false

  for (const source of enabledSources) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      break
    }
    const sourceQuery: SourceQuery = {
      ...query,
      deadline,
      timeoutMs: failedSourceSeen
        ? Math.min(FAST_FAIL_TIMEOUT_MS, remaining)
        : Math.min(source.timeoutMs, remaining),
      fastFail: failedSourceSeen,
    }
    const retryTimes = failedSourceSeen ? 0 : source.retryTimes
    for (let attempt = 0; attempt <= retryTimes; attempt++) {
      if (Date.now() >= deadline) break
      sourceQuery.timeoutMs = Math.min(sourceQuery.timeoutMs, deadline - Date.now())
      try {
        assertCircuitBreaker(source.name)
        assertRateLimit(cacheKey)
        const startedAt = Date.now()
        const payload = await source.queryMods(sourceQuery)
        steamFetchMetrics.steam_fetch_success_total += 1
        steamFetchMetrics.steam_fetch_success_by_source[source.name] += 1
        steamFetchMetrics.steam_fetch_latency_ms.push(Date.now() - startedAt)
        steamFetchMetrics.steam_last_success_source = source.name
        steamFetchMetrics.steam_last_success_at = Date.now()
        markCircuitSuccess(source.name)
        observeSteamAccess('market', { status: 'success', message: '最近一次市场列表请求成功', cached: false })
        if (process.env.NODE_ENV !== 'test') {
          console.info(`[steam-workshop] fetch_success trace=${traceId} key=${cacheKey} source=${source.name} channel=${channel}`)
        }
        return payload
      }
      catch (error) {
        const steamError = mapUnknownToSteamError(error)
        lastError = steamError
        observeSteamAccess('market', { status: 'failed', message: `最近一次市场列表请求失败（${source.name}: ${steamError.code}）`, cached: false })
        steamFetchMetrics.steam_fetch_fail_total[steamError.code] = (steamFetchMetrics.steam_fetch_fail_total[steamError.code] ?? 0) + 1
        steamFetchMetrics.steam_fetch_fail_by_source[source.name] += 1
        markCircuitFailure(source.name, channel)
        const shouldRetry = isRetryableSteamError(steamError) && attempt < retryTimes
        if (!shouldRetry) {
          break
        }
        const retryAfter = steamError.retryAfterMs ?? 0
        const jitter = Math.floor(Math.random() * 100)
        const backoff = FETCH_RETRY_BASE_DELAY_MS * 2 ** attempt + jitter
        const wait = Math.max(backoff, retryAfter)
        if (wait >= deadline - Date.now()) break
        await waitFor(wait)
      }
    }
    failedSourceSeen = true
  }
  throw (lastError ?? new SteamWorkshopFetchError('STEAM_UPSTREAM_UNAVAILABLE', 'Steam 上游不可用'))
}

async function getOrCreateLiveFetchTask(
  cacheKey: string,
  query: NormalizedSteamQuery,
  traceId: string,
  channel: SteamCallChannel = 'user',
): Promise<SteamModRawResult> {
  const currentTask = steamModInFlight.get(cacheKey)
  if (currentTask) {
    return await currentTask
  }
  const task = (async () => {
    const raw = await fetchLiveWithPolicy(query, cacheKey, traceId, channel)
    setCacheEntry(cacheKey, raw)
    return raw
  })()
  steamModInFlight.set(cacheKey, task)
  try {
    return await task
  }
  catch (error) {
    const cached = steamModCache.get(cacheKey)
    if (cached) cached.refreshFailed = true
    throw error
  }
  finally {
    steamModInFlight.delete(cacheKey)
  }
}

function scheduleBackgroundRefresh(cacheKey: string, query: NormalizedSteamQuery) {
  if (steamBackgroundRefreshing.has(cacheKey) || steamModInFlight.has(cacheKey)) {
    return
  }
  steamBackgroundRefreshing.add(cacheKey)
  const traceId = randomUUID()
  void getOrCreateLiveFetchTask(cacheKey, query, traceId, 'background')
    .catch(() => {
      // 后台刷新失败不影响本次请求
    })
    .finally(() => {
      steamBackgroundRefreshing.delete(cacheKey)
    })
}

export async function fetchDstSteamWorkshopMods(input: {
  keyword?: string
  page?: number
  pageSize?: number
  sort?: string
  trendDays?: number
  subscribedModStatusByWorkshopId: Map<string, ModInstallStatus>
  pendingWorkshopIds?: Set<string>
}): Promise<SteamModListQueryResult> {
  loadDiskCacheOnce()
  const query = normalizeQuery(input)
  const pendingWorkshopIds = input.pendingWorkshopIds ?? new Set<string>()
  const subscribedModStatusByWorkshopId = input.subscribedModStatusByWorkshopId
  const cacheKey = createCacheKey(query)
  const traceId = randomUUID()
  const now = Date.now()
  const cacheEntry = steamModCache.get(cacheKey)
  if (cacheEntry && cacheEntry.expiresAt > now) {
    observeSteamMarketCache(true, cacheEntry.fetchedAt)
    steamFetchMetrics.steam_cache_hit_total.fresh += 1
    return toSteamResult(cacheEntry.data, subscribedModStatusByWorkshopId, pendingWorkshopIds, enrichMeta({
      cached: true,
      stale: false,
      dataFetchedAt: new Date(cacheEntry.fetchedAt).toISOString(),
      cacheAgeMs: now - cacheEntry.fetchedAt,
      source: 'cache-fresh',
      fetchTraceId: traceId,
    }, cacheEntry.data.upstreamSource))
  }
  if (cacheEntry && cacheEntry.staleExpiresAt > now) {
    observeSteamMarketCache(true, cacheEntry.fetchedAt)
    steamFetchMetrics.steam_cache_hit_total.stale += 1
    scheduleBackgroundRefresh(cacheKey, query)
    return toSteamResult(cacheEntry.data, subscribedModStatusByWorkshopId, pendingWorkshopIds, enrichMeta({
      cached: true,
      stale: true,
      offline: cacheEntry.refreshFailed === true,
      dataFetchedAt: new Date(cacheEntry.fetchedAt).toISOString(),
      cacheAgeMs: now - cacheEntry.fetchedAt,
      source: 'cache-stale',
      fetchTraceId: traceId,
    }, cacheEntry.data.upstreamSource))
  }
  steamFetchMetrics.steam_cache_hit_total.miss += 1
  try {
    const liveData = await getOrCreateLiveFetchTask(cacheKey, query, traceId)
    observeSteamMarketCache(false, steamModCache.get(cacheKey)?.fetchedAt ?? Date.now())
    return toSteamResult(liveData, subscribedModStatusByWorkshopId, pendingWorkshopIds, enrichMeta({
      cached: false,
      stale: false,
      dataFetchedAt: new Date(steamModCache.get(cacheKey)?.fetchedAt ?? Date.now()).toISOString(),
      cacheAgeMs: 0,
      source: 'live',
      fetchTraceId: traceId,
    }, liveData.upstreamSource))
  }
  catch (error) {
    const stale = steamModCache.get(cacheKey)
    const failedAt = Date.now()
    if (stale && stale.staleExpiresAt > failedAt) {
      observeSteamMarketCache(true, stale.fetchedAt)
      const steamError = mapUnknownToSteamError(error)
      return toSteamResult(stale.data, subscribedModStatusByWorkshopId, pendingWorkshopIds, enrichMeta({
        cached: true,
        stale: true,
        offline: true,
        dataFetchedAt: new Date(stale.fetchedAt).toISOString(),
        cacheAgeMs: failedAt - stale.fetchedAt,
        source: 'cache-stale',
        retryAfterMs: steamError.retryAfterMs,
        fetchTraceId: traceId,
      }, stale.data.upstreamSource))
    }
    if (stale && stale.offlineExpiresAt > failedAt) {
      observeSteamMarketCache(true, stale.fetchedAt)
      const steamError = mapUnknownToSteamError(error)
      return toSteamResult(stale.data, subscribedModStatusByWorkshopId, pendingWorkshopIds, enrichMeta({
        cached: true,
        stale: true,
        offline: true,
        dataFetchedAt: new Date(stale.fetchedAt).toISOString(),
        cacheAgeMs: failedAt - stale.fetchedAt,
        source: 'cache-stale',
        retryAfterMs: steamError.retryAfterMs,
        steamErrorCode: steamError.code,
        fetchTraceId: traceId,
      }, stale.data.upstreamSource))
    }
    return buildDegradedEmptySteamResult(
      query,
      subscribedModStatusByWorkshopId,
      pendingWorkshopIds,
      mapUnknownToSteamError(error),
      traceId,
    )
  }
}

/** 面板启动后后台预热默认 Mod 市场列表（sort=trend, page=1） */
export function scheduleWarmSteamWorkshopModCache(): void {
  if (IS_UNIT_TEST) return
  if (readBrandEnv('BSP_STEAM_WORKSHOP_WARM_CACHE') === '0') {
    return
  }
  loadDiskCacheOnce()
  const query = normalizeQuery({
    keyword: '',
    page: 1,
    pageSize: DEFAULT_PAGE_SIZE,
    sort: DEFAULT_SORT,
    trendDays: DEFAULT_TREND_DAYS,
  })
  const cacheKey = createCacheKey(query)
  const entry = steamModCache.get(cacheKey)
  const now = Date.now()
  if (entry && entry.expiresAt > now) {
    return
  }
  scheduleBackgroundRefresh(cacheKey, query)
}

/** 上游链路快照：面板「环境自检」据此说明 Mod 市场为什么连不上、该配什么 */
export interface SteamUpstreamStatus {
  configuredSources: SteamModUpstreamSource[]
  /** 当前源顺序（健康度排序后的实际尝试顺序） */
  sourceOrder: SteamModUpstreamSource[]
  /** 处于熔断冷却中的源 */
  openSources: SteamModUpstreamSource[]
  lastSuccessSource: SteamModUpstreamSource | null
  lastSuccessAt: string | null
  proxy: { enabled: boolean, source: string | null, host: string | null }
}

export function getSteamUpstreamStatus(): SteamUpstreamStatus {
  const now = Date.now()
  const enabled = steamSources.filter(source => source.enabled)
  return {
    configuredSources: enabled.map(source => source.name),
    sourceOrder: resolveSteamSourcesForQuery({
      keyword: '',
      page: 1,
      requestedPageSize: DEFAULT_PAGE_SIZE,
      sort: DEFAULT_SORT,
      trendDays: DEFAULT_TREND_DAYS,
    }).map(source => source.name),
    openSources: enabled.filter(source => isSourceOpen(source.name, now)).map(source => source.name),
    lastSuccessSource: steamFetchMetrics.steam_last_success_source,
    lastSuccessAt: steamFetchMetrics.steam_last_success_at
      ? new Date(steamFetchMetrics.steam_last_success_at).toISOString()
      : null,
    proxy: describeSteamProxy(resolveSteamProxyConfig()),
  }
}

export function getSteamWorkshopMetricsSnapshot(): Readonly<SteamFetchMetrics> {
  return {
    steam_fetch_success_total: steamFetchMetrics.steam_fetch_success_total,
    steam_fetch_success_by_source: { ...steamFetchMetrics.steam_fetch_success_by_source },
    steam_fetch_fail_total: { ...steamFetchMetrics.steam_fetch_fail_total },
    steam_fetch_fail_by_source: { ...steamFetchMetrics.steam_fetch_fail_by_source },
    steam_fetch_latency_ms: [...steamFetchMetrics.steam_fetch_latency_ms],
    steam_cache_hit_total: { ...steamFetchMetrics.steam_cache_hit_total },
    steam_circuit_open_total: steamFetchMetrics.steam_circuit_open_total,
    steam_last_success_source: steamFetchMetrics.steam_last_success_source,
    steam_last_success_at: steamFetchMetrics.steam_last_success_at,
  }
}

export const __steamWorkshopTestUtils = {
  waitForListRefresh: async (query: Parameters<typeof normalizeQuery>[0]) => {
    await steamModInFlight.get(createCacheKey(normalizeQuery(query)))?.catch(() => {})
  },
  persistCacheTo: persistSteamCache,
  loadCacheFrom: (filePath: string) => loadDiskCacheOnce(filePath, true),
  ageDetailCache: (workshopId: string, ageMs: number) => {
    const entry = workshopDetailCache.get(workshopId)
    if (entry) entry.fetchedAt = Date.now() - ageMs
  },
  sanitizeSteamSourceUrl,
  buildPowerShellWorkshopFetchScript,
  sanitizeSteamUserFacingMessage,
  parseWorkshopItems,
  detectHasMoreFromHtml,
  resolveHtmlPaginationMeta,
  resolvePaginationTotals,
  extractSsrWorkshopBrowseData,
  isKnownEmptyWorkshopBrowse,
  createCacheKey,
  normalizeQuery,
  normalizeSort,
  resolveQueryType,
  resolveBrowseSort,
  buildBrowseUrl,
  mapUnknownToSteamError,
  mapPublishedFileDetailToDto,
  parseSteamPersonaNameFromCommunityXml,
  resolveModLocalizedText,
  normalizeSteamRatingScore,
  resolveItemRating,
  parseLegacyWorkshopItemRating,
  enrichWorkshopItemRatings,
  clearWorkshopDetailCache: () => {
    workshopDetailCache.clear()
  },
  clearSteamModListCache: () => {
    steamModCache.clear()
    steamModInFlight.clear()
    steamBackgroundRefreshing.clear()
  },
  seedCacheEntry: (query: {
    keyword?: string
    page?: number
    pageSize?: number
    sort?: string
    trendDays?: number
  }, ageMs: number) => {
    const normalized = normalizeQuery(query)
    const cacheKey = createCacheKey(normalized)
    const fetchedAt = Date.now() - ageMs
    steamModCache.set(cacheKey, {
      fetchedAt,
      expiresAt: fetchedAt + CACHE_TTL_MS,
      staleExpiresAt: fetchedAt + STALE_CACHE_TTL_MS,
      offlineExpiresAt: fetchedAt + OFFLINE_CACHE_TTL_MS,
      data: {
        keyword: normalized.keyword,
        page: normalized.page,
        pageSize: normalized.requestedPageSize,
        sort: normalized.sort,
        trendDays: normalized.trendDays,
        hasMore: false,
        totalCount: 1,
        totalPages: 1,
        sourceUrl: 'https://steamcommunity.com/workshop/browse/',
        upstreamSource: 'html',
        items: [{
          workshopId: '1234567890',
          title: 'Cached Mod',
          previewImage: null,
          detailUrl: buildWorkshopDetailUrl('1234567890'),
          rating: null,
        }],
      },
    })
  },
  resetRuntimeForTests: resetSteamWorkshopRuntimeForTests,
}
