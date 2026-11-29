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
  publishedfileid?: string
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
  results?: SsrWorkshopBrowseResult[]
  next_cursor?: string
}

function decodeEmbeddedJsonParse(rawEscaped: string): unknown {
  return JSON.parse(JSON.parse(`"${rawEscaped}"`) as string)
}

export function extractSsrWorkshopBrowseData(html: string): SsrWorkshopBrowseData | null {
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
    const workshopId = result.publishedfileid?.trim() ?? ''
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
  const items = parseWorkshopItems(html, data)
  if (!items.length && !data && !/workshopItem|searchNoResults/i.test(html)) return null
  return { items, ...resolveHtmlPaginationMeta(html, page, pageSize, data) }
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
      pageSize,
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
