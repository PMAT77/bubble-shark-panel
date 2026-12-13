export interface SteamModRawItem {
  workshopId: string
  title: string
  previewImage: string | null
  detailUrl: string
  rating: number | null
}

export interface SteamVoteData {
  score?: number
  votes_up?: number
  votes_down?: number
}

export function buildWorkshopDetailUrl(workshopId: string): string {
  return `https://steamcommunity.com/sharedfiles/filedetails/?id=${workshopId}`
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, '\'')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, code) => {
      const value = Number.parseInt(String(code), 10)
      return Number.isFinite(value) ? String.fromCharCode(value) : ''
    })
}

interface SsrWorkshopBrowseResult {
  publishedfileid?: string | number
  title?: string
  preview_url?: string
  score?: number
  star_rating?: number
  total_votes?: number
  vote_data?: SteamVoteData
}

interface SsrWorkshopBrowseData {
  current_page?: number
  total_pages?: number
  total_count?: number
  /** 上游实际使用的每页条数（Steam 会忽略 numperpage 参数） */
  num_per_page?: number
  results?: SsrWorkshopBrowseResult[]
  next_cursor?: string
}

function decodeEmbeddedJsonParse(rawEscaped: string): unknown {
  return JSON.parse(JSON.parse(`"${rawEscaped}"`) as string)
}

function extractLegacySsrWorkshopBrowseData(html: string): SsrWorkshopBrowseData | null {
  for (const match of html.matchAll(/JSON\.parse\("((?:\\.|[^"\\])*)"\)/g)) {
    try {
      const payload = decodeEmbeddedJsonParse(match[1]) as { queryData?: string }
      if (!payload.queryData) {
        continue
      }
      const queryData = JSON.parse(payload.queryData) as {
        queries?: Array<{ state?: { data?: SsrWorkshopBrowseData } }>
      }
      for (const query of queryData.queries ?? []) {
        const data = query.state?.data
        if (!data || !Array.isArray(data.results)) {
          continue
        }
        return data
      }
    }
    catch {
      // 尝试下一个 JSON.parse 块
    }
  }
  return null
}

/** 新版创意工坊页把渲染数据放在 `<script id="valve-ssr-data">` 里 */
const VALVE_SSR_SCRIPT_PATTERN = /<script[^>]*\bid="valve-ssr-data"[^>]*>([\s\S]*?)<\/script>/i

function readValveString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }
  return undefined
}

function readValveCount(value: unknown): number | undefined {
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' ? Number.parseInt(value, 10) : Number.NaN
  if (!Number.isFinite(parsed) || parsed < 0) {
    return undefined
  }
  return Math.trunc(parsed)
}

function normalizeValveSsrResult(raw: unknown): SsrWorkshopBrowseResult | null {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const record = raw as Record<string, unknown>
  const publishedFileId = readValveString(record.publishedfileid)?.trim()
  if (!publishedFileId) {
    return null
  }
  return {
    publishedfileid: publishedFileId,
    title: readValveString(record.title),
    preview_url: readValveString(record.preview_url),
    score: typeof record.score === 'number' ? record.score : undefined,
    star_rating: typeof record.star_rating === 'number' ? record.star_rating : undefined,
    total_votes: typeof record.total_votes === 'number' ? record.total_votes : undefined,
  }
}

function normalizeValveSsrData(data: Record<string, unknown>, queryKey: unknown): SsrWorkshopBrowseData | null {
  if (!Array.isArray(data.results)) {
    return null
  }
  const results: SsrWorkshopBrowseResult[] = []
  for (const raw of data.results) {
    const item = normalizeValveSsrResult(raw)
    if (item) {
      results.push(item)
    }
  }
  const queryOptions = Array.isArray(queryKey) && queryKey[1] && typeof queryKey[1] === 'object'
    ? queryKey[1] as Record<string, unknown>
    : null
  const currentPage = readValveCount(data.current_page)
  const totalPages = readValveCount(data.total_pages)
  const totalCount = readValveCount(data.total_count)
  const numPerPage = readValveCount(queryOptions?.num_per_page) ?? readValveCount(data.num_per_page)
  const nextCursor = readValveString(data.next_cursor)?.trim()
  return {
    results,
    ...(currentPage === undefined ? {} : { current_page: currentPage }),
    ...(totalPages === undefined ? {} : { total_pages: totalPages }),
    ...(totalCount === undefined ? {} : { total_count: totalCount }),
    ...(numPerPage === undefined || numPerPage === 0 ? {} : { num_per_page: numPerPage }),
    ...(nextCursor ? { next_cursor: nextCursor } : {}),
  }
}

function extractValveSsrData(html: string): SsrWorkshopBrowseData | null {
  const script = html.match(VALVE_SSR_SCRIPT_PATTERN)?.[1]
  if (!script) {
    return null
  }
  try {
    const payload = JSON.parse(script) as { renderContext?: { queryData?: unknown } }
    const rawQueryData = payload.renderContext?.queryData
    const queryData = typeof rawQueryData === 'string' ? JSON.parse(rawQueryData) : rawQueryData
    const queries = (queryData as { queries?: unknown } | null)?.queries
    if (!Array.isArray(queries)) {
      return null
    }
    let fallback: SsrWorkshopBrowseData | null = null
    for (const query of queries) {
      if (!query || typeof query !== 'object') {
        continue
      }
      const record = query as { queryKey?: unknown, state?: { data?: unknown } }
      const data = record.state?.data
      if (!data || typeof data !== 'object') {
        continue
      }
      const normalized = normalizeValveSsrData(data as Record<string, unknown>, record.queryKey)
      if (!normalized) {
        continue
      }
      const queryName = Array.isArray(record.queryKey) ? record.queryKey[0] : undefined
      if (queryName === 'workshop_browse') {
        return normalized
      }
      fallback ??= normalized
    }
    return fallback
  }
  catch {
    // 脚本内容不是合法 JSON：当作未知格式，交给上层判定为解析失败
    return null
  }
}

export function extractSsrWorkshopBrowseData(html: string): SsrWorkshopBrowseData | null {
  return extractLegacySsrWorkshopBrowseData(html) ?? extractValveSsrData(html)
}

/** 上游回报的每页条数优先于请求参数（Steam 会忽略 numperpage） */
function resolveEffectivePageSize(data: SsrWorkshopBrowseData | null, requested: number): number {
  const reported = data?.num_per_page
  return typeof reported === 'number' && reported > 0 ? reported : requested
}

export function normalizeSteamRatingScore(score: unknown): number | null {
  if (typeof score !== 'number' || !Number.isFinite(score)) {
    return null
  }
  const normalized = Math.min(1, Math.max(0, score))
  return Math.round(normalized * 50) / 10
}

function resolveSsrStarRating(starRating: unknown): number | null {
  if (typeof starRating !== 'number' || !Number.isFinite(starRating)) {
    return null
  }
  if (starRating >= 1 && starRating <= 5) {
    return Math.round(starRating * 10) / 10
  }
  return null
}

export function resolveItemRating(source: {
  vote_data?: SteamVoteData
  score?: number
  votes_up?: number
  votes_down?: number
  star_rating?: number
}): number | null {
  const ssrRating = resolveSsrStarRating(source.star_rating)
  if (ssrRating !== null) {
    return ssrRating
  }
  const voteData = source.vote_data
  if (typeof voteData?.score === 'number') {
    return normalizeSteamRatingScore(voteData.score)
  }
  if (typeof source.score === 'number') {
    return normalizeSteamRatingScore(source.score)
  }
  const votesUp = voteData?.votes_up ?? source.votes_up
  const votesDown = voteData?.votes_down ?? source.votes_down
  if (typeof votesUp === 'number' && typeof votesDown === 'number' && votesUp + votesDown > 0) {
    return normalizeSteamRatingScore((votesUp + 1) / (votesUp + votesDown + 2))
  }
  return null
}

export function parseLegacyWorkshopItemRating(block: string): number | null {
  const tooltipMatch = block.match(/data-tooltip-html="([^"]+)"/i)
    ?? block.match(/data-tooltip-text="([^"]+)"/i)
  if (!tooltipMatch?.[1]) {
    return null
  }
  const decoded = decodeHtmlEntities(
    tooltipMatch[1]
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, '\''),
  )
  const percentMatch = decoded.match(/(\d{1,3})%/)
  if (!percentMatch) {
    return null
  }
  const percent = Number.parseInt(percentMatch[1], 10)
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
    return null
  }
  return normalizeSteamRatingScore(percent / 100)
}

function mapSsrWorkshopResults(results: SsrWorkshopBrowseResult[]): SteamModRawItem[] {
  const dedup = new Set<string>()
  const items: SteamModRawItem[] = []
  for (const result of results) {
    const workshopId = String(result.publishedfileid ?? '').trim()
    const title = result.title?.trim() ?? ''
    if (!workshopId || !title || dedup.has(workshopId)) {
      continue
    }
    items.push({
      workshopId,
      title,
      previewImage: result.preview_url?.trim() || null,
      detailUrl: buildWorkshopDetailUrl(workshopId),
      rating: resolveItemRating(result),
    })
    dedup.add(workshopId)
  }
  return items
}

function parseLegacyWorkshopItems(html: string): SteamModRawItem[] {
  const sectionMatch
    = html.match(/<div class="workshopBrowseItems">([\s\S]*?)<\/div>\s*<div class="workshopBrowsePagingControls">/i)
      ?? html.match(/<div id="searchResultsRows">([\s\S]*?)<\/div>\s*<div class="workshopBrowsePagingControls">/i)
  const source = sectionMatch?.[1] ?? html
  const cardRegex = /<div[^>]*class="workshopItem"[^>]*>[\s\S]*?<\/div>\s*<\/div>/gi
  const idRegex = /data-publishedfileid="(\d+)"/i
  const titleRegex = /<div class="workshopItemTitle[^"]*">([\s\S]*?)<\/div>/i
  const hrefRegex = /<a[^>]+href="(https:\/\/steamcommunity\.com\/sharedfiles\/filedetails\/\?id=\d+[^"]*)"/i
  const imageRegex = /<img[^>]+class="[^"]*workshopItemPreviewImage[^"]*"[^>]+(?:data-src|src)="([^"]+)"/i
  const items: SteamModRawItem[] = []
  const dedup = new Set<string>()

  for (const card of source.matchAll(cardRegex)) {
    const block = card[0] ?? ''
    const workshopId = block.match(idRegex)?.[1]?.trim()
    const rawTitle = (block.match(titleRegex)?.[1] ?? '').replace(/<[^>]+>/g, '')
    const title = decodeHtmlEntities(rawTitle).trim()
    const detailUrl = block.match(hrefRegex)?.[1]?.trim()
      ?? (workshopId ? buildWorkshopDetailUrl(workshopId) : '')
    if (!detailUrl || !workshopId || !title || dedup.has(workshopId)) {
      continue
    }
    const imageMatch = block.match(imageRegex)
    const previewImage = imageMatch?.[1]?.trim() || null
    items.push({
      workshopId,
      title,
      previewImage,
      detailUrl,
      rating: parseLegacyWorkshopItemRating(block),
    })
    dedup.add(workshopId)
  }
  return items
}

export function parseWorkshopItems(html: string, ssrData = extractSsrWorkshopBrowseData(html)): SteamModRawItem[] {
  if (ssrData?.results) {
    const ssrItems = mapSsrWorkshopResults(ssrData.results)
    if (ssrItems.length > 0 || ssrData.total_count === 0) {
      return ssrItems
    }
  }
  return parseLegacyWorkshopItems(html)
}

export function isKnownEmptyWorkshopBrowse(html: string): boolean {
  if (/searchNoResults/i.test(html)) {
    return true
  }
  const ssrData = extractSsrWorkshopBrowseData(html)
  return Boolean(ssrData && ssrData.total_count === 0)
}

export function parseWorkshopBrowsePage(html: string, page: number, pageSize: number) {
  const data = extractSsrWorkshopBrowseData(html)
  const effectivePageSize = resolveEffectivePageSize(data, pageSize)
  const items = parseWorkshopItems(html, data)
  if (!items.length && !data && !/workshopItem|searchNoResults/i.test(html)) return null
  return { items, pageSize: effectivePageSize, ...resolveHtmlPaginationMeta(html, page, effectivePageSize, data) }
}

export function detectHasMoreFromHtml(html: string, page: number, pageSize: number): boolean {
  const pagination = resolveHtmlPaginationMeta(html, page, pageSize)
  return pagination.hasMore
}

export function resolvePaginationTotals(input: {
  page: number
  pageSize: number
  totalCount: number | null
  totalPages: number | null
  hasMoreHint?: boolean
}): {
  hasMore: boolean
  totalCount: number | null
  totalPages: number | null
} {
  const { page, pageSize, totalCount } = input
  let totalPages = input.totalPages
  if (totalPages === null && totalCount !== null && pageSize > 0) {
    totalPages = totalCount === 0 ? 0 : Math.max(1, Math.ceil(totalCount / pageSize))
  }
  const hasMore = totalPages !== null
    ? page < totalPages
    : Boolean(input.hasMoreHint)
  return {
    hasMore,
    totalCount,
    totalPages,
  }
}

export function resolveHtmlPaginationMeta(html: string, page: number, pageSize: number, ssrData = extractSsrWorkshopBrowseData(html)): {
  hasMore: boolean
  totalCount: number | null
  totalPages: number | null
} {
  if (ssrData) {
    const totalCount = typeof ssrData.total_count === 'number' && ssrData.total_count >= 0
      ? ssrData.total_count
      : null
    const upstreamTotalPages = typeof ssrData.total_pages === 'number' && ssrData.total_pages >= 0
      ? ssrData.total_pages
      : null
    const nextCursor = ssrData.next_cursor?.trim()
    const hasMoreHint = upstreamTotalPages !== null
      ? page < upstreamTotalPages
      : Boolean(nextCursor && nextCursor !== '*' && nextCursor !== '0')
    return resolvePaginationTotals({
      page,
      pageSize: resolveEffectivePageSize(ssrData, pageSize),
      totalCount,
      totalPages: upstreamTotalPages,
      hasMoreHint,
    })
  }
  const nextPage = page + 1
  const nextPagePattern = new RegExp(`[?&]p=${nextPage}(?:&|")`)
  return resolvePaginationTotals({
    page,
    pageSize,
    totalCount: null,
    totalPages: null,
    hasMoreHint: nextPagePattern.test(html),
  })
}
