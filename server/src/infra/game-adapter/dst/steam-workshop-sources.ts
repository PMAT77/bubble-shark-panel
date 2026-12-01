import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readBrandEnv } from '../../../../../shared/brand-env'
import type { SteamModSort } from '../../../../../shared/contracts/mod'
import { isSteamWorkshopFetchError, SteamWorkshopFetchError, steamHttpRequest } from './steam-http'
import {
  enrichWorkshopItemRatings,
  fetchJsonWithTimeout,
  fetchSteamDetailsMap,
  hasNextCursor,
  mapQueryFilesItems,
  normalizeQueryFilesItems,
  resolveTotalFromQueryFiles,
} from './steam-workshop-detail'
import {
  buildBrowseUrl,
  CACHE_TTL_MS,
  DST_SERVER_ONLY_MOD_TAG,
  FETCH_RETRY_TIMES,
  FETCH_TIMEOUT_MS,
  healthRank,
  isSourceOpen,
  mapUnknownToSteamError,
  type NormalizedSteamQuery,
  OFFICIAL_TIMEOUT_MS,
  RELAY_TIMEOUT_MS,
  remainingTimeout,
  type SourceQuery,
  STEAM_API_BASE_URL,
  STEAM_RELAY_TOKEN,
  STEAM_RELAY_URL,
  STEAM_WEBAPI_KEY,
  type SteamModRawResult,
  type SteamWorkshopSource,
} from './steam-workshop-state'
import {
  buildWorkshopDetailUrl,
  normalizeSteamRatingScore,
  parseWorkshopBrowsePage,
  resolveItemRating,
  resolvePaginationTotals,
  type SteamModRawItem,
  type SteamVoteData,
} from './workshop-browse-page'

const execFileAsync = promisify(execFile)

function escapePowerShellSingleQuotedString(value: string): string {
  return value.replace(/'/g, "''")
}

export function buildPowerShellWorkshopFetchScript(sourceUrl: string, timeoutMs = FETCH_TIMEOUT_MS): string {
  const escapedUrl = escapePowerShellSingleQuotedString(sourceUrl)
  const timeoutSeconds = Math.max(1, Math.round(timeoutMs / 1000))
  return [
    '$ProgressPreference = \'SilentlyContinue\'',
    '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
    '$headers = @{ \'Accept-Language\' = \'zh-CN,zh;q=0.9,en;q=0.8\'; \'User-Agent\' = \'bubblesharkpanel-mod-fetcher/1.0\' }',
    `(Invoke-WebRequest -UseBasicParsing -Uri '${escapedUrl}' -TimeoutSec ${timeoutSeconds} -Headers $headers).Content`,
  ].join('; ')
}

async function fetchWorkshopHtmlByPowerShell(sourceUrl: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<string> {
  if (process.platform !== 'win32') {
    throw new Error('native fetch failed')
  }
  const script = buildPowerShellWorkshopFetchScript(sourceUrl, timeoutMs)
  const result = await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeout: timeoutMs + 3000,
    maxBuffer: 20 * 1024 * 1024,
  })
  const output = result.stdout?.trim()
  if (!output) {
    throw new Error('Steam 页面内容为空')
  }
  return output
}

async function fetchWorkshopHtmlByNative(sourceUrl: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<string> {
  try {
    const response = await steamHttpRequest(sourceUrl, {
      headers: {
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'User-Agent': 'bubblesharkpanel-mod-fetcher/1.0',
      },
      timeoutMs,
    })
    if (response.status === 429) {
      const retryAfterSeconds = Number.parseInt(response.headers.get('Retry-After') ?? '', 10)
      const retryAfterMs = Number.isFinite(retryAfterSeconds) ? Math.max(1000, retryAfterSeconds * 1000) : 0
      throw new SteamWorkshopFetchError('STEAM_RATE_LIMIT', 'Steam 返回限流，请稍后重试', retryAfterMs || undefined)
    }
    if (response.status >= 400) {
      throw new SteamWorkshopFetchError('STEAM_UPSTREAM_UNAVAILABLE', `Steam 返回 ${response.status}`)
    }
    const html = await response.text()
    if (!html.trim()) {
      throw new SteamWorkshopFetchError('STEAM_PARSE_FAILED', 'Steam 页面内容为空')
    }
    return html
  }
  catch (error) {
    throw mapUnknownToSteamError(error)
  }
}

async function fetchSteamWorkshopHtml(sourceUrl: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<string> {
  const deadline = Date.now() + timeoutMs
  try {
    return await fetchWorkshopHtmlByNative(sourceUrl, timeoutMs)
  }
  catch (error) {
    if (process.platform !== 'win32' || readBrandEnv('BSP_STEAM_WORKSHOP_DISABLE_POWERSHELL_FALLBACK') === '1') {
      throw error
    }
    if (isSteamWorkshopFetchError(error) && error.code === 'STEAM_RATE_LIMIT') {
      throw error
    }
    try {
      return await fetchWorkshopHtmlByPowerShell(sourceUrl, remainingTimeout(deadline, timeoutMs))
    }
    catch (fallbackError) {
      throw mapUnknownToSteamError(fallbackError)
    }
  }
}

export function resolveQueryType(sort: SteamModSort): number {
  if (sort === 'relevance') {
    return 12
  }
  if (sort === 'mostrecent') {
    return 1
  }
  if (sort === 'totaluniquesubscribers') {
    return 9
  }
  return 3
}

function parseRelayItems(payload: unknown): SteamModRawItem[] {
  if (typeof payload !== 'object' || !payload) {
    return []
  }
  const directItems = (payload as { items?: unknown }).items
  if (!Array.isArray(directItems)) {
    return []
  }
  const dedup = new Set<string>()
  const result: SteamModRawItem[] = []
  for (const item of directItems) {
    if (typeof item !== 'object' || !item) {
      continue
    }
    const row = item as Record<string, unknown>
    const workshopId = typeof row.workshopId === 'string' ? row.workshopId.trim() : ''
    const title = typeof row.title === 'string' ? row.title.trim() : ''
    if (!workshopId || !title || dedup.has(workshopId)) {
      continue
    }
    result.push({
      workshopId,
      title,
      previewImage: typeof row.previewImage === 'string' && row.previewImage.trim() ? row.previewImage : null,
      detailUrl: typeof row.detailUrl === 'string' && row.detailUrl.trim()
        ? row.detailUrl
        : buildWorkshopDetailUrl(workshopId),
      rating: typeof row.rating === 'number'
        ? normalizeSteamRatingScore(row.rating)
        : resolveItemRating(row as { vote_data?: SteamVoteData, score?: number }),
    })
    dedup.add(workshopId)
  }
  return result
}

async function queryByOfficialApi(query: SourceQuery): Promise<SteamModRawResult> {
  if (query.sort === 'relevance' && !query.keyword) {
    throw new SteamWorkshopFetchError('STEAM_PARSE_FAILED', '相关性排序需要搜索关键词')
  }
  const queryFilesUrl = new URL('IPublishedFileService/QueryFiles/v1/', STEAM_API_BASE_URL)
  queryFilesUrl.searchParams.set('key', STEAM_WEBAPI_KEY)
  const inputJson: Record<string, unknown> = {
    query_type: resolveQueryType(query.sort),
    cursor: '*',
    page: query.page,
    numperpage: query.requestedPageSize,
    creator_appid: 322330,
    appid: 322330,
    search_text: query.keyword,
    filetype: 18,
    return_previews: true,
    return_short_description: true,
    return_vote_data: true,
    strip_description_bbcode: true,
    requiredtags: DST_SERVER_ONLY_MOD_TAG,
    cache_max_age_seconds: query.sort === 'relevance' ? 0 : Math.max(30, Math.floor(CACHE_TTL_MS / 1000)),
  }
  if (query.sort === 'relevance') {
    Object.assign(inputJson, {
      search_text_target: 0,
    })
  }
  else {
    inputJson.language = 6 // schinese
  }
  if (query.sort === 'trend') {
    const trendDays = query.trendDays === -1 ? 7 : Math.min(7, query.trendDays)
    Object.assign(inputJson, {
      days: trendDays,
      include_recent_votes_only: true,
    })
  }
  queryFilesUrl.searchParams.set('input_json', JSON.stringify(inputJson))
  const payload = await fetchJsonWithTimeout(
    queryFilesUrl.toString(),
    undefined,
    query.timeoutMs,
  )
  const items = mapQueryFilesItems(normalizeQueryFilesItems(payload))
  const total = resolveTotalFromQueryFiles(payload)
  const totalCount = total
  const pagination = resolvePaginationTotals({
    page: query.page,
    pageSize: query.requestedPageSize,
    totalCount,
    totalPages: null,
    hasMoreHint: hasNextCursor(payload),
  })
  const { hasMore, totalPages } = pagination
  if (items.length === 0 && query.keyword && !hasNextCursor(payload)) {
    return {
      keyword: query.keyword,
      page: query.page,
      pageSize: query.requestedPageSize,
      sort: query.sort,
      trendDays: query.trendDays,
      hasMore,
      totalCount,
      totalPages,
      sourceUrl: queryFilesUrl.toString(),
      upstreamSource: 'official',
      items: [],
    }
  }
  if (items.length === 0) {
    throw new SteamWorkshopFetchError('STEAM_PARSE_FAILED', 'Steam QueryFiles 返回空结果')
  }
  const missingDetailIds = items
    .filter(item => !item.previewImage || !item.detailUrl)
    .map(item => item.workshopId)
  if (missingDetailIds.length > 0) {
    const detailsMap = await fetchSteamDetailsMap(missingDetailIds, query.deadline).catch(() => new Map<string, SteamModRawItem>())
    for (const item of items) {
      const detail = detailsMap.get(item.workshopId)
      if (!detail) {
        continue
      }
      item.previewImage = item.previewImage || detail.previewImage
      item.detailUrl = item.detailUrl || detail.detailUrl
      item.rating = item.rating ?? detail.rating
    }
  }
  await enrichWorkshopItemRatings(items, query.deadline)
  return {
    keyword: query.keyword,
    page: query.page,
    pageSize: query.requestedPageSize,
    sort: query.sort,
    trendDays: query.trendDays,
    hasMore,
    totalCount: pagination.totalCount,
    totalPages,
    sourceUrl: queryFilesUrl.toString(),
    upstreamSource: 'official',
    items,
  }
}

async function queryByRelayApi(query: SourceQuery): Promise<SteamModRawResult> {
  const relayUrl = new URL('/query-files', STEAM_RELAY_URL.endsWith('/') ? STEAM_RELAY_URL : `${STEAM_RELAY_URL}/`)
  relayUrl.searchParams.set('keyword', query.keyword)
  relayUrl.searchParams.set('page', String(query.page))
  relayUrl.searchParams.set('pageSize', String(query.requestedPageSize))
  relayUrl.searchParams.set('sort', query.sort)
  relayUrl.searchParams.set('trendDays', String(query.trendDays))
  relayUrl.searchParams.set('requiredtags', DST_SERVER_ONLY_MOD_TAG)
  const payload = await fetchJsonWithTimeout(relayUrl.toString(), STEAM_RELAY_TOKEN
    ? {
        Authorization: `Bearer ${STEAM_RELAY_TOKEN}`,
      }
    : undefined, query.timeoutMs)
  const relayItems = parseRelayItems(payload)
  const items = relayItems.length > 0 ? relayItems : mapQueryFilesItems(normalizeQueryFilesItems(payload))
  if (items.length === 0) {
    throw new SteamWorkshopFetchError('STEAM_PARSE_FAILED', 'Relay 返回空结果')
  }
  const relayMeta = payload as {
    hasMore?: unknown
    totalCount?: unknown
    totalPages?: unknown
    sourceUrl?: unknown
    next_cursor?: unknown
    response?: { next_cursor?: unknown, total?: unknown }
  }
  const relayTotalCount = typeof relayMeta.totalCount === 'number'
    ? relayMeta.totalCount
    : typeof relayMeta.response?.total === 'number'
      ? relayMeta.response.total
      : null
  const relayUpstreamTotalPages = typeof relayMeta.totalPages === 'number'
    ? relayMeta.totalPages
    : null
  const relayHasMoreHint = typeof relayMeta.hasMore === 'boolean'
    ? relayMeta.hasMore
    : Boolean(
        relayMeta.next_cursor
        || relayMeta.response?.next_cursor,
      )
  const relayPagination = resolvePaginationTotals({
    page: query.page,
    pageSize: query.requestedPageSize,
    totalCount: relayTotalCount,
    totalPages: relayUpstreamTotalPages,
    hasMoreHint: relayHasMoreHint,
  })
  await enrichWorkshopItemRatings(items, query.deadline)
  return {
    keyword: query.keyword,
    page: query.page,
    pageSize: query.requestedPageSize,
    sort: query.sort,
    trendDays: query.trendDays,
    hasMore: relayPagination.hasMore,
    totalCount: relayPagination.totalCount,
    totalPages: relayPagination.totalPages,
    sourceUrl: typeof relayMeta.sourceUrl === 'string' && relayMeta.sourceUrl.trim()
      ? relayMeta.sourceUrl
      : relayUrl.toString(),
    upstreamSource: 'relay',
    items,
  }
}

async function queryByHtml(query: SourceQuery): Promise<SteamModRawResult> {
  const sourceUrl = buildBrowseUrl(
    query.keyword,
    query.page,
    query.requestedPageSize,
    query.sort,
    query.trendDays,
  )
  const html = await fetchSteamWorkshopHtml(sourceUrl, query.timeoutMs)
  const page = parseWorkshopBrowsePage(html, query.page, query.requestedPageSize)
  if (!page) throw new SteamWorkshopFetchError('STEAM_PARSE_FAILED', 'Steam 页面结构变更，解析失败')
  const { items } = page
  await enrichWorkshopItemRatings(items, query.deadline)
  return {
    keyword: query.keyword,
    page: query.page,
    pageSize: query.requestedPageSize,
    sort: query.sort,
    trendDays: query.trendDays,
    hasMore: page.hasMore,
    totalCount: page.totalCount,
    totalPages: page.totalPages,
    sourceUrl,
    upstreamSource: 'html',
    items,
  }
}

export const steamSources: SteamWorkshopSource[] = [
  {
    name: 'official',
    enabled: Boolean(STEAM_WEBAPI_KEY),
    timeoutMs: OFFICIAL_TIMEOUT_MS,
    retryTimes: FETCH_RETRY_TIMES,
    queryMods: queryByOfficialApi,
  },
  {
    name: 'relay',
    enabled: Boolean(STEAM_RELAY_URL),
    timeoutMs: RELAY_TIMEOUT_MS,
    retryTimes: FETCH_RETRY_TIMES,
    queryMods: queryByRelayApi,
  },
  {
    name: 'html',
    enabled: true,
    timeoutMs: FETCH_TIMEOUT_MS,
    retryTimes: FETCH_RETRY_TIMES,
    queryMods: queryByHtml,
  },
]

export function resolveSteamSourcesForQuery(query: NormalizedSteamQuery): SteamWorkshopSource[] {
  const now = Date.now()
  const usable = steamSources.filter(source => source.enabled && !isSourceOpen(source.name, now))
  const byHealth = (list: SteamWorkshopSource[]) => [...list].sort((a, b) => {
    const rankDiff = healthRank(a.name) - healthRank(b.name)
    if (rankDiff !== 0) {
      return rankDiff
    }
    return steamSources.indexOf(a) - steamSources.indexOf(b)
  })
  if (query.sort === 'relevance' && query.keyword) {
    const preferredOrder = ['html', 'official', 'relay']
    return byHealth(preferredOrder
      .map(name => usable.find(source => source.name === name))
      .filter((source): source is SteamWorkshopSource => Boolean(source)))
  }
  return byHealth(usable)
}
