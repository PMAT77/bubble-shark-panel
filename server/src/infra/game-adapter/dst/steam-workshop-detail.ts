import { readBrandEnv } from '../../../../../shared/brand-env'
import {
  DEFAULT_MOD_CONTENT_LOCALE,
  type ModContentLocale,
  type ModLocalizedTextMap,
  resolveModLocalizedText,
  type SteamModDetailDto,
} from '../../../../../shared/contracts/mod'
import { observeSteamAccess } from './steam-access-observation'
import { SteamWorkshopFetchError, steamHttpRequest } from './steam-http'
import {
  FETCH_TIMEOUT_MS,
  loadDiskCacheOnce,
  mapUnknownToSteamError,
  OFFLINE_CACHE_TTL_MS,
  OFFICIAL_TIMEOUT_MS,
  type PublishedFileDetailItem,
  remainingTimeout,
  sanitizeSteamUserFacingMessage,
  scheduleCachePersist,
  STEAM_API_BASE_URL,
  STEAM_UPSTREAM_USER_MESSAGE,
  STEAM_WEBAPI_KEY,
  type SteamQueryFilesResponse,
  type SteamQueryFilesResponseItem,
  TOTAL_BUDGET_MS,
  WORKSHOP_BROWSE_URL,
  WORKSHOP_DETAIL_CACHE_SCHEMA,
  WORKSHOP_DETAIL_CACHE_TTL_MS,
  WORKSHOP_METADATA_BATCH_SIZE,
  WORKSHOP_METADATA_CACHE_TTL_MS,
  WORKSHOP_METADATA_MAX_BATCHES,
  WORKSHOP_RATING_CACHE_TTL_MS,
  type WorkshopDetailCacheData,
  type WorkshopModMetadata,
  workshopDetailCache,
  workshopMetadataCache,
  workshopRatingCache,
} from './steam-workshop-state'
import {
  buildWorkshopDetailUrl,
  resolveItemRating,
  type SteamModRawItem,
  type SteamVoteData,
} from './workshop-browse-page'

const EMPTY_WORKSHOP_METADATA: WorkshopModMetadata = {
  title: null,
  previewImage: null,
  updatedAt: null,
  fileSize: null,
}

const detailsInFlight = new Map<string, Promise<PublishedFileDetailItem[]>>()

export async function fetchJsonWithTimeout(
  url: string,
  headers?: Record<string, string>,
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<unknown> {
  const response = await steamHttpRequest(url, {
    headers: {
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'User-Agent': 'bubblesharkpanel-mod-fetcher/1.0',
      ...headers,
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
  return await response.json()
}

function unixSecondsToIso(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null
  }
  return new Date(value * 1000).toISOString()
}

function parsePublishedFileTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) {
    return []
  }
  const unique = new Set<string>()
  for (const item of tags) {
    if (typeof item === 'object' && item && 'tag' in item) {
      const tag = String((item as { tag?: string }).tag ?? '').trim()
      if (tag) {
        unique.add(tag)
      }
    }
  }
  return [...unique]
}

function acceptLanguageForLocale(locale: ModContentLocale): string {
  return locale === 'zh-CN'
    ? 'zh-CN,zh;q=0.9,en;q=0.8'
    : 'en-US,en;q=0.9,zh;q=0.8'
}

function mergeLocalizedText(
  map: ModLocalizedTextMap,
  locale: ModContentLocale,
  value: string,
): void {
  const trimmed = value.trim()
  if (!trimmed) {
    return
  }
  for (const existing of Object.values(map)) {
    if (existing?.trim() === trimmed) {
      return
    }
  }
  map[locale] = trimmed
}

function buildWorkshopDetailFromCache(
  data: WorkshopDetailCacheData,
  preferredLocale: ModContentLocale,
): Omit<SteamModDetailDto, 'subscribed' | 'subscribeStatus' | 'installed'> {
  const titleResolved = resolveModLocalizedText(data.titles, preferredLocale)
  const descriptionResolved = resolveModLocalizedText(data.descriptions, preferredLocale)
  const contentLocale = titleResolved.contentLocale === descriptionResolved.contentLocale
    ? titleResolved.contentLocale
    : preferredLocale
  return {
    workshopId: data.workshopId,
    title: titleResolved.value || `Workshop Mod ${data.workshopId}`,
    description: descriptionResolved.value,
    contentLocale,
    titles: { ...data.titles },
    descriptions: { ...data.descriptions },
    previewImage: data.previewImage,
    fileSize: data.fileSize,
    tags: [...data.tags],
    publishedAt: data.publishedAt,
    updatedAt: data.updatedAt,
    detailUrl: data.detailUrl,
    creatorName: data.creatorName,
  }
}

function mapPublishedFileDetailBase(item: PublishedFileDetailItem): Omit<WorkshopDetailCacheData, 'titles' | 'descriptions' | 'creatorName'> & {
  creatorSteamId: string | null
} {
  const workshopId = item.publishedfileid?.trim() ?? ''
  return {
    workshopId,
    previewImage: item.preview_url?.trim() || null,
    fileSize: typeof item.file_size === 'number' && Number.isFinite(item.file_size) && item.file_size >= 0
      ? item.file_size
      : null,
    tags: parsePublishedFileTags(item.tags),
    publishedAt: unixSecondsToIso(item.time_created),
    updatedAt: unixSecondsToIso(item.time_updated),
    detailUrl: buildWorkshopDetailUrl(workshopId),
    creatorSteamId: item.creator?.trim() || null,
  }
}

export function mapPublishedFileDetailToDto(item: PublishedFileDetailItem): Omit<SteamModDetailDto, 'subscribed' | 'subscribeStatus' | 'installed'> {
  const base = mapPublishedFileDetailBase(item)
  const titles: ModLocalizedTextMap = {}
  const descriptions: ModLocalizedTextMap = {}
  mergeLocalizedText(titles, DEFAULT_MOD_CONTENT_LOCALE, item.title?.trim() || `Workshop Mod ${base.workshopId}`)
  mergeLocalizedText(descriptions, DEFAULT_MOD_CONTENT_LOCALE, item.description?.trim() ?? '')
  return buildWorkshopDetailFromCache({
    ...base,
    creatorName: null,
    titles,
    descriptions,
  }, DEFAULT_MOD_CONTENT_LOCALE)
}

async function performPublishedFileDetailsRequest(
  workshopIds: string[],
  options?: { locale?: ModContentLocale, deadline?: number },
): Promise<PublishedFileDetailItem[]> {
  const uniqueIds = [...new Set(workshopIds.map(id => id.trim()).filter(Boolean))]
  if (uniqueIds.length === 0) {
    return []
  }
  const url = new URL('ISteamRemoteStorage/GetPublishedFileDetails/v1/', STEAM_API_BASE_URL).toString()
  const body = new URLSearchParams()
  body.set('itemcount', String(uniqueIds.length))
  for (let index = 0; index < uniqueIds.length; index++) {
    body.set(`publishedfileids[${index}]`, uniqueIds[index])
  }
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'bubblesharkpanel-mod-fetcher/1.0',
      'Accept-Language': acceptLanguageForLocale(options?.locale ?? DEFAULT_MOD_CONTENT_LOCALE),
    }
    const response = await steamHttpRequest(url, {
      method: 'POST',
      headers,
      body: body.toString(),
      timeoutMs: remainingTimeout(options?.deadline ?? Date.now() + TOTAL_BUDGET_MS, FETCH_TIMEOUT_MS),
    })
    if (response.status === 429) {
      const retryAfterSeconds = Number.parseInt(response.headers.get('Retry-After') ?? '', 10)
      const retryAfterMs = Number.isFinite(retryAfterSeconds) ? Math.max(1000, retryAfterSeconds * 1000) : 0
      throw new SteamWorkshopFetchError('STEAM_RATE_LIMIT', 'Steam 返回限流，请稍后重试', retryAfterMs || undefined)
    }
    if (response.status >= 400) {
      throw new SteamWorkshopFetchError('STEAM_UPSTREAM_UNAVAILABLE', `Steam 返回 ${response.status}`)
    }
    const payload = await response.json() as {
      response?: {
        publishedfiledetails?: PublishedFileDetailItem[]
      }
    }
    observeSteamAccess('metadata', { status: 'success', message: '最近一次详情或版本元数据请求成功' })
    return payload.response?.publishedfiledetails ?? []
  }
  catch (error) {
    observeSteamAccess('metadata', { status: 'failed', message: '最近一次详情或版本元数据请求失败，可继续管理本地 Mod' })
    throw mapUnknownToSteamError(error)
  }
}

export async function requestPublishedFileDetails(
  workshopIds: string[],
  options?: { locale?: ModContentLocale, deadline?: number },
): Promise<PublishedFileDetailItem[]> {
  const ids = [...new Set(workshopIds.map(id => id.trim()).filter(Boolean))].sort()
  const key = JSON.stringify([ids, options?.locale ?? DEFAULT_MOD_CONTENT_LOCALE])
  const existing = detailsInFlight.get(key)
  if (existing) return existing
  const task = performPublishedFileDetailsRequest(ids, options)
  detailsInFlight.set(key, task)
  try { return await task }
  finally { if (detailsInFlight.get(key) === task) detailsInFlight.delete(key) }
}

async function fetchWorkshopLocalizedContent(
  workshopId: string,
  preferredLocale: ModContentLocale = DEFAULT_MOD_CONTENT_LOCALE,
  deadline = Date.now() + TOTAL_BUDGET_MS,
): Promise<{
  base: Omit<WorkshopDetailCacheData, 'creatorName'>
  creatorSteamId: string | null
}> {
  const normalizedId = workshopId.trim()
  const fallbackLocale: ModContentLocale = preferredLocale === 'zh-CN' ? 'en-US' : 'zh-CN'

  async function fetchLocale(locale: ModContentLocale) {
    const items = await requestPublishedFileDetails([normalizedId], { locale, deadline })
    const item = items.find(row => row.publishedfileid?.trim() === normalizedId) ?? items[0]
    return { locale, item }
  }

  const primaryResult = await fetchLocale(preferredLocale)
  const localeResults: Array<{ locale: ModContentLocale, item: PublishedFileDetailItem | undefined }> = []
  if (primaryResult.item?.result === 1) {
    localeResults.push(primaryResult)
  }
  if ((primaryResult.item?.result !== 1 || preferredLocale !== fallbackLocale) && deadline > Date.now()) {
    const fallbackResult = await fetchLocale(fallbackLocale).catch((error) => {
      if (primaryResult.item?.result !== 1) throw error
      return { locale: fallbackLocale, item: undefined }
    })
    if (fallbackResult.item?.result === 1 && !localeResults.some(entry => entry.locale === fallbackLocale)) {
      localeResults.push(fallbackResult)
    }
  }
  const validItems = localeResults.filter(entry => entry.item?.result === 1)
  const primary = validItems.find(entry => entry.locale === preferredLocale)?.item
    ?? validItems.find(entry => entry.locale === DEFAULT_MOD_CONTENT_LOCALE)?.item
    ?? validItems[0]?.item
  if (!primary) {
    throw new SteamWorkshopFetchError('STEAM_PARSE_FAILED', 'Mod 不存在或无法读取')
  }
  const baseFields = mapPublishedFileDetailBase(primary)
  const titles: ModLocalizedTextMap = {}
  const descriptions: ModLocalizedTextMap = {}
  for (const { locale, item } of validItems) {
    if (!item) {
      continue
    }
    mergeLocalizedText(titles, locale, item.title?.trim() || `Workshop Mod ${baseFields.workshopId}`)
    mergeLocalizedText(descriptions, locale, item.description?.trim() ?? '')
  }
  return {
    base: {
      ...baseFields,
      titles,
      descriptions,
    },
    creatorSteamId: primary.creator?.trim() || null,
  }
}

export function parseSteamPersonaNameFromCommunityXml(xml: string): string | null {
  const matched = xml.match(/<steamID><!\[CDATA\[([^\]]+)\]\]><\/steamID>/i)
    ?? xml.match(/<steamID>([^<]+)<\/steamID>/i)
  const name = matched?.[1]?.trim()
  return name || null
}

async function fetchSteamPersonaName(steamId: string, deadline = Date.now() + TOTAL_BUDGET_MS): Promise<string | null> {
  const normalizedId = steamId.trim()
  if (!normalizedId) {
    return null
  }
  try {
    const summaryUrl = new URL('ISteamUser/GetPlayerSummaries/v0002/', STEAM_API_BASE_URL)
    summaryUrl.searchParams.set('steamids', normalizedId)
    if (STEAM_WEBAPI_KEY) {
      summaryUrl.searchParams.set('key', STEAM_WEBAPI_KEY)
    }
    const summaryResponse = await steamHttpRequest(summaryUrl.toString(), {
      headers: {
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'User-Agent': 'bubblesharkpanel-mod-fetcher/1.0',
      },
      timeoutMs: remainingTimeout(deadline, FETCH_TIMEOUT_MS),
    })
    if (summaryResponse.status >= 200 && summaryResponse.status < 300) {
      const payload = await summaryResponse.json() as {
        response?: {
          players?: Array<{ personaname?: string }>
        }
      }
      const personaName = payload.response?.players?.[0]?.personaname?.trim()
      if (personaName) {
        return personaName
      }
    }
    const profileResponse = await steamHttpRequest(
      new URL(`profiles/${normalizedId}/?xml=1`, WORKSHOP_BROWSE_URL).toString(),
      {
        headers: {
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'User-Agent': 'bubblesharkpanel-mod-fetcher/1.0',
        },
        timeoutMs: remainingTimeout(deadline, FETCH_TIMEOUT_MS),
      },
    )
    if (profileResponse.status < 200 || profileResponse.status >= 300) {
      return null
    }
    const xml = await profileResponse.text()
    return parseSteamPersonaNameFromCommunityXml(xml)
  }
  catch {
    return null
  }
}

export async function fetchWorkshopFileDetail(
  workshopId: string,
  preferredLocale: ModContentLocale = DEFAULT_MOD_CONTENT_LOCALE,
): Promise<Omit<SteamModDetailDto, 'subscribed' | 'subscribeStatus' | 'installed'>> {
  const normalizedId = workshopId.trim()
  if (!normalizedId) {
    throw new SteamWorkshopFetchError('STEAM_PARSE_FAILED', '创意工坊 ID 不能为空')
  }
  loadDiskCacheOnce()
  const cached = workshopDetailCache.get(normalizedId)
  if (
    cached
    && cached.schemaVersion === WORKSHOP_DETAIL_CACHE_SCHEMA
    && Date.now() - cached.fetchedAt < WORKSHOP_DETAIL_CACHE_TTL_MS
  ) {
    return { ...buildWorkshopDetailFromCache(cached.data, preferredLocale), cache: { source: 'cache-fresh', fetchedAt: new Date(cached.fetchedAt).toISOString() } }
  }
  const deadline = Date.now() + TOTAL_BUDGET_MS
  try {
    const { base, creatorSteamId } = await fetchWorkshopLocalizedContent(normalizedId, preferredLocale, deadline)
    let creatorName: string | null = null
    if (creatorSteamId) {
      creatorName = await fetchSteamPersonaName(creatorSteamId, deadline)
    }
    const cacheData: WorkshopDetailCacheData = {
      ...base,
      creatorName,
    }
    const fetchedAt = Date.now()
    workshopDetailCache.set(normalizedId, {
      fetchedAt,
      schemaVersion: WORKSHOP_DETAIL_CACHE_SCHEMA,
      data: cacheData,
    })
    scheduleCachePersist()
    return { ...buildWorkshopDetailFromCache(cacheData, preferredLocale), cache: { source: 'live', fetchedAt: new Date(fetchedAt).toISOString() } }
  }
  catch (error) {
    if (cached?.schemaVersion === WORKSHOP_DETAIL_CACHE_SCHEMA && cached.fetchedAt + OFFLINE_CACHE_TTL_MS > Date.now()) {
      return { ...buildWorkshopDetailFromCache(cached.data, preferredLocale), cache: { source: 'cache-offline', fetchedAt: new Date(cached.fetchedAt).toISOString() } }
    }
    throw error
  }
}

function normalizePublishedFileVoteData(item: SteamQueryFilesResponseItem): SteamQueryFilesResponseItem {
  const voteDataRaw = (item as { vote_data?: unknown }).vote_data
  if (typeof voteDataRaw === 'string') {
    try {
      const parsed = JSON.parse(voteDataRaw) as SteamVoteData
      return { ...item, vote_data: parsed }
    }
    catch {
      return item
    }
  }
  return item
}

export function normalizeQueryFilesItems(payload: unknown): SteamQueryFilesResponseItem[] {
  if (typeof payload !== 'object' || !payload) {
    return []
  }
  const typed = payload as SteamQueryFilesResponse
  if (!Array.isArray(typed.response?.publishedfiledetails)) {
    return []
  }
  return typed.response.publishedfiledetails
}

export function hasNextCursor(payload: unknown): boolean {
  if (typeof payload !== 'object' || !payload) {
    return false
  }
  const typed = payload as SteamQueryFilesResponse
  const nextCursor = typed.response?.next_cursor?.trim()
  return Boolean(nextCursor && nextCursor !== '*' && nextCursor !== '0')
}

export function resolveTotalFromQueryFiles(payload: unknown): number | null {
  if (typeof payload !== 'object' || !payload) {
    return null
  }
  const typed = payload as SteamQueryFilesResponse
  const total = typed.response?.total
  return typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : null
}

function mapPublishedFileDetailsToRatingMap(items: SteamQueryFilesResponseItem[]): Map<string, number | null> {
  const result = new Map<string, number | null>()
  for (const rawItem of items) {
    const item = normalizePublishedFileVoteData(rawItem)
    const workshopId = item.publishedfileid?.trim() ?? ''
    if (!workshopId) {
      continue
    }
    result.set(workshopId, resolveItemRating(item))
  }
  return result
}

export function mapQueryFilesItems(items: SteamQueryFilesResponseItem[]): SteamModRawItem[] {
  const dedup = new Set<string>()
  const result: SteamModRawItem[] = []
  for (const item of items) {
    const workshopId = item.publishedfileid?.trim() ?? ''
    const title = item.title?.trim() ?? ''
    if (!workshopId || !title || dedup.has(workshopId)) {
      continue
    }
    const normalizedItem = normalizePublishedFileVoteData(item)
    result.push({
      workshopId,
      title,
      previewImage: normalizedItem.preview_url?.trim() || null,
      detailUrl: normalizedItem.file_url?.trim() || normalizedItem.url?.trim() || buildWorkshopDetailUrl(workshopId),
      rating: resolveItemRating(normalizedItem),
    })
    dedup.add(workshopId)
  }
  return result
}

export async function fetchSteamDetailsMap(workshopIds: string[], deadline = Date.now() + TOTAL_BUDGET_MS): Promise<Map<string, SteamModRawItem>> {
  const apiKey = readBrandEnv('BSP_STEAM_WEBAPI_KEY')?.trim() || ''
  if (!apiKey || workshopIds.length === 0) {
    return new Map()
  }
  const detailsUrl = new URL('IPublishedFileService/GetDetails/v1/', STEAM_API_BASE_URL)
  detailsUrl.searchParams.set('key', apiKey)
  detailsUrl.searchParams.set('includevotes', 'true')
  detailsUrl.searchParams.set('return_vote_data', 'true')
  detailsUrl.searchParams.set('appid', '322330')
  for (let index = 0; index < workshopIds.length; index++) {
    detailsUrl.searchParams.set(`publishedfileids[${index}]`, workshopIds[index])
  }
  const payload = await fetchJsonWithTimeout(detailsUrl.toString(), undefined, remainingTimeout(deadline, OFFICIAL_TIMEOUT_MS))
  const items = normalizeQueryFilesItems(payload)
  const ratingMap = mapPublishedFileDetailsToRatingMap(items)
  const fullItems = mapQueryFilesItems(items)
  const result = new Map(fullItems.map(item => [item.workshopId, item]))
  for (const workshopId of workshopIds) {
    if (result.has(workshopId)) {
      const existing = result.get(workshopId)!
      if (existing.rating === null) {
        existing.rating = ratingMap.get(workshopId) ?? null
      }
      continue
    }
    const rating = ratingMap.get(workshopId)
    if (rating === undefined) {
      continue
    }
    result.set(workshopId, {
      workshopId,
      title: '',
      previewImage: null,
      detailUrl: buildWorkshopDetailUrl(workshopId),
      rating,
    })
  }
  return result
}

async function fetchWorkshopRatingsByGetDetails(workshopIds: string[], deadline = Date.now() + TOTAL_BUDGET_MS): Promise<Map<string, number | null>> {
  const uniqueIds = [...new Set(workshopIds.map(id => id.trim()).filter(Boolean))]
  const result = new Map<string, number | null>()
  if (uniqueIds.length === 0) {
    return result
  }
  const apiKey = readBrandEnv('BSP_STEAM_WEBAPI_KEY')?.trim() || ''
  if (!apiKey) {
    for (const workshopId of uniqueIds) {
      result.set(workshopId, null)
    }
    return result
  }
  const detailsUrl = new URL('IPublishedFileService/GetDetails/v1/', STEAM_API_BASE_URL)
  detailsUrl.searchParams.set('key', apiKey)
  detailsUrl.searchParams.set('includevotes', 'true')
  detailsUrl.searchParams.set('return_vote_data', 'true')
  detailsUrl.searchParams.set('appid', '322330')
  for (let index = 0; index < uniqueIds.length; index++) {
    detailsUrl.searchParams.set(`publishedfileids[${index}]`, uniqueIds[index])
  }
  const payload = await fetchJsonWithTimeout(detailsUrl.toString(), undefined, remainingTimeout(deadline, OFFICIAL_TIMEOUT_MS))
  const ratingMap = mapPublishedFileDetailsToRatingMap(normalizeQueryFilesItems(payload))
  for (const workshopId of uniqueIds) {
    result.set(workshopId, ratingMap.get(workshopId) ?? null)
  }
  return result
}

export async function enrichWorkshopItemRatings(items: SteamModRawItem[], deadline = Date.now() + TOTAL_BUDGET_MS): Promise<void> {
  const missingIds = items
    .filter(item => item.rating === null)
    .map(item => item.workshopId)
  const apiKey = readBrandEnv('BSP_STEAM_WEBAPI_KEY')?.trim() || ''
  if (missingIds.length === 0 || !apiKey) {
    return
  }
  try {
    const ratingMap = await fetchWorkshopRatingsByGetDetails(missingIds, deadline)
    for (const item of items) {
      if (item.rating === null) {
        item.rating = ratingMap.get(item.workshopId) ?? null
      }
    }
  }
  catch {
    // 评分补全失败不影响主流程
  }
}

export async function fetchWorkshopPreviewImages(workshopIds: string[]): Promise<Map<string, string | null>> {
  const uniqueIds = [...new Set(workshopIds.map(id => id.trim()).filter(Boolean))]
  const result = new Map<string, string | null>()
  if (uniqueIds.length === 0) {
    return result
  }
  try {
    const items = await requestPublishedFileDetails(uniqueIds, { locale: DEFAULT_MOD_CONTENT_LOCALE })
    for (const item of items) {
      const workshopId = item.publishedfileid?.trim()
      if (!workshopId) {
        continue
      }
      result.set(workshopId, item.preview_url?.trim() || null)
    }
  }
  catch {
    // 补图失败不影响主流程
  }
  for (const workshopId of uniqueIds) {
    if (!result.has(workshopId)) {
      result.set(workshopId, null)
    }
  }
  return result
}

function mapPublishedFileDetailToMetadata(item: PublishedFileDetailItem): WorkshopModMetadata {
  return {
    title: item.title?.trim() || null,
    previewImage: item.preview_url?.trim() || null,
    updatedAt: unixSecondsToIso(item.time_updated),
    fileSize: typeof item.file_size === 'number' && Number.isFinite(item.file_size) ? item.file_size : null,
  }
}

/**
 * 批量取工坊元数据（名称/缩略图/最新版本时间），供 Mod 名称回填与「是否有更新」判定使用。
 */
export async function fetchWorkshopModMetadata(
  workshopIds: string[],
  options?: { force?: boolean },
): Promise<{ ok: boolean, message?: string, items: Map<string, WorkshopModMetadata> }> {
  const uniqueIds = [...new Set(workshopIds.map(id => id.trim()).filter(Boolean))]
  const deadline = Date.now() + TOTAL_BUDGET_MS
  const items = new Map<string, WorkshopModMetadata>()
  if (uniqueIds.length === 0) {
    return { ok: true, items }
  }

  const now = Date.now()
  const pendingIds: string[] = []
  for (const workshopId of uniqueIds) {
    const cached = workshopMetadataCache.get(workshopId)
    if (!options?.force && cached && cached.expiresAt > now) {
      items.set(workshopId, cached.value)
      continue
    }
    pendingIds.push(workshopId)
  }
  if (pendingIds.length === 0) {
    return { ok: true, items }
  }

  const batches: string[][] = []
  for (let index = 0; index < pendingIds.length; index += WORKSHOP_METADATA_BATCH_SIZE) {
    batches.push(pendingIds.slice(index, index + WORKSHOP_METADATA_BATCH_SIZE))
  }
  const truncated = batches.length > WORKSHOP_METADATA_MAX_BATCHES
  const plannedBatches = truncated ? batches.slice(0, WORKSHOP_METADATA_MAX_BATCHES) : batches

  let failedMessage: string | undefined
  let failed = truncated
  if (truncated) {
    failedMessage = 'Mod 数量超出单次检查上限，本次只检查了前一部分'
  }

  for (const batch of plannedBatches) {
    const batchIds = new Set(batch)
    try {
      const responseItems = await requestPublishedFileDetails(batch, { locale: DEFAULT_MOD_CONTENT_LOCALE, deadline })
      const found = new Set<string>()
      for (const item of responseItems) {
        const workshopId = item.publishedfileid?.trim()
        if (!workshopId || !batchIds.has(workshopId)) {
          continue
        }
        const metadata = mapPublishedFileDetailToMetadata(item)
        found.add(workshopId)
        items.set(workshopId, metadata)
        workshopMetadataCache.set(workshopId, {
          value: metadata,
          expiresAt: Date.now() + WORKSHOP_METADATA_CACHE_TTL_MS,
        })
      }
      for (const workshopId of batch) {
        if (found.has(workshopId)) {
          continue
        }
        items.set(workshopId, EMPTY_WORKSHOP_METADATA)
        workshopMetadataCache.set(workshopId, {
          value: EMPTY_WORKSHOP_METADATA,
          expiresAt: Date.now() + WORKSHOP_METADATA_CACHE_TTL_MS,
        })
      }
    }
    catch (error) {
      failed = true
      failedMessage = failedMessage
        ?? sanitizeSteamUserFacingMessage(
          error instanceof Error ? error.message : '',
          STEAM_UPSTREAM_USER_MESSAGE,
        )
    }
  }

  return failed ? { ok: false, message: failedMessage, items } : { ok: true, items }
}

export async function fetchWorkshopRatings(workshopIds: string[]): Promise<Map<string, number | null>> {
  const uniqueIds = [...new Set(workshopIds.map(id => id.trim()).filter(Boolean))]
  const result = new Map<string, number | null>()
  if (uniqueIds.length === 0) {
    return result
  }
  const now = Date.now()
  const missingIds: string[] = []
  for (const workshopId of uniqueIds) {
    const cached = workshopRatingCache.get(workshopId)
    if (cached && cached.expiresAt > now) {
      result.set(workshopId, cached.rating)
    }
    else {
      missingIds.push(workshopId)
    }
  }
  if (missingIds.length === 0) {
    return result
  }
  const apiKey = readBrandEnv('BSP_STEAM_WEBAPI_KEY')?.trim() || ''
  if (apiKey) {
    try {
      const fromGetDetails = await fetchWorkshopRatingsByGetDetails(missingIds)
      for (const [workshopId, rating] of fromGetDetails) {
        if (rating !== null) {
          result.set(workshopId, rating)
          workshopRatingCache.set(workshopId, { rating, expiresAt: now + WORKSHOP_RATING_CACHE_TTL_MS })
        }
      }
    }
    catch {
      // fallback below
    }
  }
  const stillMissingIds = missingIds.filter(workshopId => !result.has(workshopId))
  if (stillMissingIds.length > 0) {
    try {
      const items = await requestPublishedFileDetails(stillMissingIds, { locale: DEFAULT_MOD_CONTENT_LOCALE })
      for (const item of items) {
        const workshopId = item.publishedfileid?.trim()
        if (!workshopId) {
          continue
        }
        const rating = resolveItemRating(item)
        if (rating !== null) {
          result.set(workshopId, rating)
          workshopRatingCache.set(workshopId, { rating, expiresAt: now + WORKSHOP_RATING_CACHE_TTL_MS })
        }
      }
    }
    catch {
      // 评分补全失败不影响主流程
    }
  }
  for (const workshopId of uniqueIds) {
    if (!result.has(workshopId)) {
      result.set(workshopId, null)
      workshopRatingCache.set(workshopId, { rating: null, expiresAt: now + WORKSHOP_RATING_CACHE_TTL_MS })
    }
  }
  return result
}
