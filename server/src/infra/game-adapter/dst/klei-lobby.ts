import fs from 'node:fs'
import zlib from 'node:zlib'
import {
  LOBBY_PLATFORMS,
  type LobbyModItem,
  type LobbyOwnInstanceMatch,
  type LobbyOwnInstanceStatusDto,
  type LobbyPlatform,
  type LobbyPlayerItem,
  type LobbyRegionItem,
  type LobbyRegionsResponse,
  type LobbyRoomDetailPayload,
  type LobbyRoomDetailQuery,
  type LobbyRoomDetailResponse,
  type LobbyRoomSummaryDto,
  type LobbySearchQuery,
  type LobbySearchResponse,
  type LobbyTokenStatusDto,
} from '../../../../../shared/contracts/lobby'
import {
  getSystemLobbyToken,
  listGameInstances,
  type DbGameInstance,
} from '../../../shared/db'
import { outboundHttpRequest, type OutboundHttpFetcher } from '../../../shared/http/outbound-http'
import { parseClusterIni } from './cluster-ini'
import { resolveClusterPaths } from './cluster-service'
import { maskClusterToken, readClusterTokenFile, validateClusterToken } from './cluster-token'
import { isLuaTable, parseLuaValue, skipWhitespaceAndComments, type LuaTable, type LuaValue } from './lua-literal'
import { readServerIni } from './server-ini'
import { resolveMasterServerIniPath } from './shard-layout'

const KLEI_CDN_BASE = 'https://lobby-v2-cdn.klei.com'
const REGION_CAPABILITIES_URL = `${KLEI_CDN_BASE}/regioncapabilities-v2.json`
const REGION_ID_RE = /^[a-z0-9-]{2,32}$/

const REGIONS_CACHE_TTL_MS = 15 * 60 * 1000
const LIST_CACHE_TTL_MS = 45 * 1000
const LIST_REFRESH_COOLDOWN_MS = 10 * 1000
const DETAIL_CACHE_TTL_MS = 20 * 1000
const MAX_LIST_CACHE_BUCKETS = 6
const MAX_DETAIL_CACHE_ENTRIES = 100
const MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024

const FALLBACK_REGIONS = ['ap-east-1', 'ap-southeast-1', 'us-east-1', 'eu-central-1'] as const
const DEFAULT_AGGREGATE_REGIONS = ['ap-east-1', 'ap-southeast-1', 'us-east-1', 'eu-central-1'] as const

const REGION_LABELS: Record<string, string> = {
  'ap-east-1': '亚太东区（香港）',
  'ap-southeast-1': '亚太东南（新加坡）',
  'ap-northeast-1': '亚太东北（东京）',
  'us-east-1': '美东（弗吉尼亚）',
  'us-west-1': '美西（加州）',
  'eu-central-1': '欧洲（法兰克福）',
  'eu-west-1': '欧洲（爱尔兰）',
  'sa-east-1': '南美（圣保罗）',
}

interface RegionsCacheEntry {
  regions: LobbyRegionItem[]
  fetchedAtMs: number
}

interface ListCacheEntry {
  rooms: LobbyRoomSummaryDto[]
  fetchedAtMs: number
}

interface DetailCacheEntry {
  detail: LobbyRoomDetailPayload
  roomPatch: Partial<LobbyRoomSummaryDto>
  fetchedAtMs: number
}

interface LobbyTokenCandidate {
  token: string
  source: 'system' | 'instance'
  instanceName: string | null
}

let regionsCache: RegionsCacheEntry | null = null
let regionsInFlight: Promise<RegionsCacheEntry> | null = null

const listCache = new Map<string, ListCacheEntry>()
const listInFlight = new Map<string, Promise<ListCacheEntry>>()

const detailCache = new Map<string, DetailCacheEntry>()
const detailInFlight = new Map<string, Promise<DetailCacheEntry | { errorReason: 'TOKEN_INVALID' | 'NOT_FOUND' | 'UPSTREAM_ERROR', message: string }>>()

let customFetcherForTest: OutboundHttpFetcher | null = null

export function setLobbyHttpFetcherForTest(fetcher: OutboundHttpFetcher | null): void {
  customFetcherForTest = fetcher
}

export function resetLobbyCachesForTest(): void {
  regionsCache = null
  regionsInFlight = null
  listCache.clear()
  listInFlight.clear()
  detailCache.clear()
  detailInFlight.clear()
}

function activeFetcher(): OutboundHttpFetcher {
  return customFetcherForTest ?? outboundHttpRequest
}

export function formatLobbyRegionLabel(regionId: string): string {
  return REGION_LABELS[regionId] ?? regionId
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key)
  }
  map.set(key, value)
  while (map.size > maxSize) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function gunzipIfNeeded(buffer: Buffer): Buffer {
  if (buffer.length >= 2 && buffer[0] === 0x1F && buffer[1] === 0x8B) {
    return zlib.gunzipSync(buffer, { maxOutputLength: MAX_DECOMPRESSED_BYTES })
  }
  if (buffer.length > MAX_DECOMPRESSED_BYTES) {
    throw new Error('Klei 大厅数据体积超出安全上限')
  }
  return buffer
}

export function buildLobbyConnectCommand(address: string, port: number): string | null {
  const host = address.trim()
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
    return null
  }
  if (!/^[A-Za-z0-9.:[\]-]{1,128}$/.test(host)) {
    return null
  }
  return `c_connect("${host}", ${port})`
}

function toSafeNumber(value: unknown, fallback = 0): number {
  const num = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(num) ? Math.max(0, Math.trunc(num)) : fallback
}

function toSafeString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function parseTagList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map(item => String(item).trim()).filter(Boolean).slice(0, 32)
  }
  if (typeof raw === 'string') {
    return raw.split(',').map(item => item.trim()).filter(Boolean).slice(0, 32)
  }
  return []
}

/** 安全解析 Klei 返回的 Lua 字面量（如 players / data）；不执行任意代码，失败返回 null */
function parseKleiLuaReturnTable(raw: unknown): LuaTable | null {
  if (typeof raw !== 'string') {
    return null
  }
  const text = raw.trim()
  if (!text) {
    return null
  }
  try {
    let cursor = skipWhitespaceAndComments(text, 0)
    if (/^return\b/.test(text.slice(cursor))) {
      cursor = skipWhitespaceAndComments(text, cursor + 6)
    }
    if (text[cursor] !== '{') {
      return null
    }
    const parsed = parseLuaValue(text, cursor)
    return isLuaTable(parsed.value) ? parsed.value : null
  }
  catch {
    return null
  }
}

export function parseLobbyDataLua(raw: unknown): {
  day: number | null
  daysElapsedInSeason: number | null
  daysLeftInSeason: number | null
} {
  const table = parseKleiLuaReturnTable(raw)
  if (!table) {
    return { day: null, daysElapsedInSeason: null, daysLeftInSeason: null }
  }
  const readInt = (key: string): number | null => {
    const val: LuaValue | undefined = table.entries.get(key)
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return Math.trunc(val)
    }
    return null
  }
  return {
    day: readInt('day'),
    daysElapsedInSeason: readInt('dayselapsedinseason'),
    daysLeftInSeason: readInt('daysleftinseason'),
  }
}

export function parseLobbyPlayersLua(raw: unknown): LobbyPlayerItem[] {
  const table = parseKleiLuaReturnTable(raw)
  if (!table) {
    return []
  }
  const players: LobbyPlayerItem[] = []
  for (const [, entry] of table.entries) {
    if (!isLuaTable(entry)) {
      continue
    }
    const nameRaw = entry.entries.get('name')
    const prefabRaw = entry.entries.get('prefab')
    const colourRaw = entry.entries.get('colour')
    const netIdRaw = entry.entries.get('netid')
    const name = typeof nameRaw === 'string' && nameRaw.trim() ? nameRaw.trim() : '未知玩家'
    const prefab = typeof prefabRaw === 'string' ? prefabRaw.trim().toLowerCase() : ''
    const colour = typeof colourRaw === 'string' && /^[0-9a-fA-F]{6,8}$/.test(colourRaw.trim())
      ? `#${colourRaw.trim().slice(0, 6)}`
      : null
    const netId = typeof netIdRaw === 'string' && netIdRaw.trim() ? netIdRaw.trim() : null
    players.push({ name, prefab, colour, netId })
    if (players.length >= 256) break
  }
  return players
}

export function parseLobbyModsInfo(raw: unknown): LobbyModItem[] {
  if (!Array.isArray(raw)) {
    return []
  }
  const mods: LobbyModItem[] = []
  // Klei Lobby mods_info 为 5 元组扁平数组：[modId, name, version, compatibleVersion, enabled, ...]
  for (let i = 0; i + 4 < raw.length; i += 5) {
    const rawId = String(raw[i] ?? '').trim()
    const workshopId = rawId.replace(/^workshop-/i, '')
    const name = String(raw[i + 1] ?? '').trim() || rawId || '未命名 Mod'
    const version = String(raw[i + 2] ?? '').trim()
    const enabled = Boolean(raw[i + 4])
    if (!workshopId && !name) continue
    mods.push({ workshopId, name, version, enabled })
    if (mods.length >= 200) break
  }
  return mods
}

function normalizeRawLobbyRoom(
  raw: unknown,
  region: string,
  platform: LobbyPlatform,
): LobbyRoomSummaryDto | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const item = raw as Record<string, unknown>
  const rowId = toSafeString(item.__rowId).trim()
  if (!rowId) {
    return null
  }
  const address = toSafeString(item.__addr).trim()
  const port = Math.min(65535, toSafeNumber(item.port, 0))
  const parsedData = parseLobbyDataLua(item.data)
  const rawDay = typeof item.day === 'number' && Number.isFinite(item.day)
    ? Math.max(0, Math.trunc(item.day))
    : parsedData.day

  return {
    rowId,
    region,
    platform,
    name: toSafeString(item.name).trim() || '未命名房间',
    host: toSafeString(item.host).trim(),
    address,
    port,
    connected: toSafeNumber(item.connected, 0),
    maxConnections: toSafeNumber(item.maxconnections, 0),
    mode: toSafeString(item.mode).trim().toLowerCase(),
    intent: toSafeString(item.intent).trim().toLowerCase(),
    season: toSafeString(item.season).trim().toLowerCase(),
    day: rawDay,
    hasPassword: Boolean(item.password),
    pvp: Boolean(item.pvp),
    dedicated: Boolean(item.dedicated),
    hasMods: Boolean(item.mods),
    clanOnly: Boolean(item.clanonly),
    tags: parseTagList(item.tags),
    version: typeof item.v === 'number' && Number.isFinite(item.v) ? Math.trunc(item.v) : null,
    connectCommand: buildLobbyConnectCommand(address, port),
    ownInstance: null,
  }
}

async function resolveLobbyTokenCandidates(): Promise<LobbyTokenCandidate[]> {
  const candidates: LobbyTokenCandidate[] = []
  const seen = new Set<string>()

  const sysToken = await getSystemLobbyToken()
  if (sysToken && !validateClusterToken(sysToken)) {
    candidates.push({ token: sysToken, source: 'system', instanceName: null })
    seen.add(sysToken)
  }

  let instances: DbGameInstance[] = []
  try {
    instances = await listGameInstances()
  }
  catch {
    instances = []
  }

  // 优先运行中实例，其次已停服实例，读取 cluster_token.txt
  const dstInstances = instances
    .filter(item => item.gameCode === 'dst' && Boolean(item.installPath))
    .sort((a, b) => (a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1))

  for (const instance of dstInstances) {
    if (!instance.installPath) continue
    try {
      const paths = resolveClusterPaths(instance.installPath)
      const token = readClusterTokenFile(paths.clusterTokenPath)
      if (!token || seen.has(token) || validateClusterToken(token)) {
        continue
      }
      candidates.push({
        token,
        source: 'instance',
        instanceName: instance.name,
      })
      seen.add(token)
    }
    catch {
      // 跳过无权读取或不存在的实例目录
    }
  }

  return candidates
}

export async function getLobbyTokenStatus(): Promise<LobbyTokenStatusDto> {
  const candidates = await resolveLobbyTokenCandidates()
  const primary = candidates[0]
  if (!primary) {
    return {
      configured: false,
      source: 'none',
      maskedToken: null,
      fallbackInstanceName: null,
    }
  }
  return {
    configured: true,
    source: primary.source,
    maskedToken: maskClusterToken(primary.token),
    fallbackInstanceName: primary.source === 'instance' ? primary.instanceName : null,
  }
}

export async function fetchLobbyRegions(): Promise<LobbyRegionsResponse> {
  const now = Date.now()
  let entry: RegionsCacheEntry
  if (regionsCache && now - regionsCache.fetchedAtMs < REGIONS_CACHE_TTL_MS) {
    entry = regionsCache
  }
  else {
    if (!regionsInFlight) {
      regionsInFlight = (async (): Promise<RegionsCacheEntry> => {
        try {
          const res = await activeFetcher()(REGION_CAPABILITIES_URL, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            timeoutMs: 8000,
            maxBytes: 1024 * 1024,
          })
          if (res.status < 200 || res.status >= 300) {
            throw new Error(`HTTP ${res.status}`)
          }
          const json = JSON.parse(gunzipIfNeeded(res.buffer).toString('utf8')) as {
            LobbyRegions?: Array<{ Region?: unknown }>
          }
          const ids = (json.LobbyRegions ?? [])
            .map(item => (typeof item?.Region === 'string' ? item.Region.trim() : ''))
            .filter(id => REGION_ID_RE.test(id))
          const unique = [...new Set(ids)]
          const ordered = unique.length > 0 ? unique : [...FALLBACK_REGIONS]
          const next: RegionsCacheEntry = {
            regions: ordered.map(id => ({ id, label: formatLobbyRegionLabel(id) })),
            fetchedAtMs: Date.now(),
          }
          regionsCache = next
          return next
        }
        catch {
          const fallback: RegionsCacheEntry = regionsCache ?? {
            regions: FALLBACK_REGIONS.map(id => ({ id, label: formatLobbyRegionLabel(id) })),
            fetchedAtMs: Date.now(),
          }
          regionsCache = fallback
          return fallback
        }
        finally {
          regionsInFlight = null
        }
      })()
    }
    entry = await regionsInFlight
  }

  const defaultRegion = entry.regions.some(r => r.id === 'ap-east-1')
    ? 'ap-east-1'
    : (entry.regions[0]?.id ?? 'ap-east-1')
  const tokenStatus = await getLobbyTokenStatus()

  return {
    regions: entry.regions,
    defaultRegion,
    tokenStatus,
    cachedAt: new Date(entry.fetchedAtMs).toISOString(),
  }
}

async function fetchSingleRegionRooms(
  region: string,
  platform: LobbyPlatform,
  forceRefresh: boolean,
): Promise<{ rooms: LobbyRoomSummaryDto[], fetchedAtMs: number, fromCache: boolean, cooldownRemainingSec: number }> {
  if (!REGION_ID_RE.test(region)) {
    throw new Error('大区标识格式无效')
  }
  if (!(LOBBY_PLATFORMS as readonly string[]).includes(platform)) {
    throw new Error('平台参数无效')
  }

  const cacheKey = `${region}:${platform}`
  const existing = listCache.get(cacheKey)
  const now = Date.now()

  if (existing) {
    const ageMs = now - existing.fetchedAtMs
    if (!forceRefresh && ageMs < LIST_CACHE_TTL_MS) {
      return {
        rooms: existing.rooms,
        fetchedAtMs: existing.fetchedAtMs,
        fromCache: true,
        cooldownRemainingSec: Math.max(0, Math.ceil((LIST_REFRESH_COOLDOWN_MS - ageMs) / 1000)),
      }
    }
    if (forceRefresh && ageMs < LIST_REFRESH_COOLDOWN_MS) {
      return {
        rooms: existing.rooms,
        fetchedAtMs: existing.fetchedAtMs,
        fromCache: true,
        cooldownRemainingSec: Math.ceil((LIST_REFRESH_COOLDOWN_MS - ageMs) / 1000),
      }
    }
  }

  let task = listInFlight.get(cacheKey)
  if (!task) {
    task = (async (): Promise<ListCacheEntry> => {
      const url = `${KLEI_CDN_BASE}/${region}-${platform}.json.gz`
      const res = await activeFetcher()(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        timeoutMs: 12000,
        maxBytes: MAX_DECOMPRESSED_BYTES,
      })
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`拉取 Klei 大厅列表失败（HTTP ${res.status}）`)
      }
      const text = gunzipIfNeeded(res.buffer).toString('utf8')
      const parsed = JSON.parse(text) as { GET?: unknown[] }
      const rawList = Array.isArray(parsed?.GET) ? parsed.GET : []
      const rooms: LobbyRoomSummaryDto[] = []
      for (const raw of rawList) {
        const normalized = normalizeRawLobbyRoom(raw, region, platform)
        if (normalized) {
          rooms.push(normalized)
        }
      }
      const entry: ListCacheEntry = { rooms, fetchedAtMs: Date.now() }
      setBoundedMapEntry(listCache, cacheKey, entry, MAX_LIST_CACHE_BUCKETS)
      return entry
    })()
    listInFlight.set(cacheKey, task)
    task.finally(() => {
      if (listInFlight.get(cacheKey) === task) {
        listInFlight.delete(cacheKey)
      }
    }).catch(() => {})
  }

  const entry = await task
  return {
    rooms: entry.rooms,
    fetchedAtMs: entry.fetchedAtMs,
    fromCache: false,
    cooldownRemainingSec: Math.ceil(LIST_REFRESH_COOLDOWN_MS / 1000),
  }
}

interface LocalPublicInstanceFingerprint {
  instanceId: string
  instanceName: string
  clusterName: string
  status: string
  serverPort: number | null
  maxPlayers: number | null
}

function collectVisiblePublicInstanceFingerprints(
  instances: readonly DbGameInstance[],
): LocalPublicInstanceFingerprint[] {
  const results: LocalPublicInstanceFingerprint[] = []
  for (const instance of instances) {
    if (instance.gameCode !== 'dst' || !instance.installPath) continue
    try {
      const paths = resolveClusterPaths(instance.installPath)
      if (!fs.existsSync(paths.clusterIniPath)) continue
      const cluster = parseClusterIni(fs.readFileSync(paths.clusterIniPath, 'utf8')).fields
      if (cluster.networkMode !== 'public') continue
      const clusterName = cluster.clusterName.trim()
      if (!clusterName) continue
      const masterIniPath = resolveMasterServerIniPath(instance.installPath)
      const serverPort = fs.existsSync(masterIniPath)
        ? readServerIni(fs.readFileSync(masterIniPath, 'utf8')).serverPort
        : (instance.gamePort ?? null)
      results.push({
        instanceId: instance.id,
        instanceName: instance.name,
        clusterName,
        status: instance.status,
        serverPort,
        maxPlayers: cluster.maxPlayers ?? null,
      })
    }
    catch {
      // 跳过配置损坏的实例，不阻断大厅检索
    }
  }
  return results
}

function annotateOwnInstances(
  rooms: readonly LobbyRoomSummaryDto[],
  visibleInstances: readonly DbGameInstance[],
): { annotatedRooms: LobbyRoomSummaryDto[], ownInstances: LobbyOwnInstanceStatusDto[] } {
  const fingerprints = collectVisiblePublicInstanceFingerprints(visibleInstances)
  if (fingerprints.length === 0) {
    return { annotatedRooms: [...rooms], ownInstances: [] }
  }

  const roomMatches = new Map<string, LobbyOwnInstanceMatch>()
  const ownStatuses: LobbyOwnInstanceStatusDto[] = []

  for (const fp of fingerprints) {
    const targetName = fp.clusterName.toLowerCase()
    const exactMatch = rooms.find(
      room => room.name.trim().toLowerCase() === targetName
        && fp.serverPort !== null
        && room.port === fp.serverPort,
    )
    const nameMatch = exactMatch
      ? null
      : rooms.find(
          room => room.name.trim().toLowerCase() === targetName
            && (fp.maxPlayers === null || room.maxConnections === fp.maxPlayers),
        )
    const matched = exactMatch ?? nameMatch ?? null
    const matchLevel: 'exact' | 'name' | null = exactMatch ? 'exact' : nameMatch ? 'name' : null

    if (matched && matchLevel && !roomMatches.has(matched.rowId)) {
      roomMatches.set(matched.rowId, {
        instanceId: fp.instanceId,
        instanceName: fp.instanceName,
        matchLevel,
      })
    }

    // 顶部核验栏展示运行中公网服，以及已停服但刚好仍残留在大厅的公网服
    if (fp.status === 'running' || matched) {
      ownStatuses.push({
        instanceId: fp.instanceId,
        instanceName: fp.instanceName,
        clusterName: fp.clusterName,
        status: fp.status,
        foundInLobby: Boolean(matched),
        matchedRowId: matched?.rowId ?? null,
        matchedRegion: matched?.region ?? null,
        matchLevel,
      })
    }
  }

  const annotatedRooms = rooms.map((room) => {
    const own = roomMatches.get(room.rowId) ?? null
    return own ? { ...room, ownInstance: own } : room
  })

  return { annotatedRooms, ownInstances: ownStatuses }
}

function matchesGameMode(room: LobbyRoomSummaryDto, filterMode: string): boolean {
  if (!filterMode || filterMode === 'all') return true
  const target = filterMode.toLowerCase()
  return room.mode === target || room.intent === target
}

export async function searchLobbyRooms(
  query: LobbySearchQuery,
  visibleInstances: readonly DbGameInstance[],
): Promise<LobbySearchResponse> {
  const warnings: string[] = []
  let rawRooms: LobbyRoomSummaryDto[] = []
  let fetchedAtMs = Date.now()
  let fromCache = false
  let cooldownSec = 0

  if (query.region === 'all') {
    const regionsInfo = await fetchLobbyRegions()
    const availableIds = new Set(regionsInfo.regions.map(item => item.id))
    const targetRegions = DEFAULT_AGGREGATE_REGIONS.filter(id => availableIds.has(id))
    const regionsToQuery = targetRegions.length > 0 ? targetRegions : regionsInfo.regions.slice(0, 4).map(r => r.id)
    const settled = await Promise.allSettled(
      regionsToQuery.map(regionId => fetchSingleRegionRooms(regionId, query.platform, query.refresh)),
    )
    const dedup = new Map<string, LobbyRoomSummaryDto>()
    let oldestFetched = Number.POSITIVE_INFINITY
    let allCached = true
    let failedCount = 0

    settled.forEach((result, idx) => {
      if (result.status === 'fulfilled') {
        oldestFetched = Math.min(oldestFetched, result.value.fetchedAtMs)
        if (!result.value.fromCache) allCached = false
        cooldownSec = Math.max(cooldownSec, result.value.cooldownRemainingSec)
        for (const room of result.value.rooms) {
          if (!dedup.has(room.rowId)) {
            dedup.set(room.rowId, room)
          }
        }
      }
      else {
        failedCount += 1
        const regionId = regionsToQuery[idx] ?? 'unknown'
        warnings.push(`大区 ${formatLobbyRegionLabel(regionId)} 暂时不可达，已跳过`)
      }
    })

    if (failedCount === regionsToQuery.length) {
      throw new Error('无法连接 Klei 联机大厅服务器，请检查网络或代理配置')
    }

    rawRooms = [...dedup.values()]
    fetchedAtMs = Number.isFinite(oldestFetched) ? oldestFetched : Date.now()
    fromCache = allCached
  }
  else {
    const single = await fetchSingleRegionRooms(query.region, query.platform, query.refresh)
    rawRooms = single.rooms
    fetchedAtMs = single.fetchedAtMs
    fromCache = single.fromCache
    cooldownSec = single.cooldownRemainingSec
  }

  const { annotatedRooms, ownInstances } = annotateOwnInstances(rawRooms, visibleInstances)

  const kw = query.keyword.trim().toLowerCase()
  const filtered = annotatedRooms.filter((room) => {
    if (query.onlyMine && !room.ownInstance) return false
    if (!matchesGameMode(room, query.gameMode)) return false
    if (query.season !== 'all' && room.season !== query.season) return false
    if (query.hasPassword === 'yes' && !room.hasPassword) return false
    if (query.hasPassword === 'no' && room.hasPassword) return false
    if (query.hasMods === 'yes' && !room.hasMods) return false
    if (query.hasMods === 'no' && room.hasMods) return false
    if (query.hasVacancy && room.maxConnections > 0 && room.connected >= room.maxConnections) return false
    if (query.hideEmpty && room.connected <= 0) return false
    if (query.dedicatedOnly && !room.dedicated) return false
    if (kw) {
      const addrPort = room.address ? `${room.address}:${room.port}` : ''
      const matchedText = room.name.toLowerCase().includes(kw)
        || room.host.toLowerCase().includes(kw)
        || addrPort.toLowerCase().includes(kw)
        || room.tags.some(tag => tag.toLowerCase().includes(kw))
        || (room.ownInstance?.instanceName.toLowerCase().includes(kw) ?? false)
      if (!matchedText) return false
    }
    return true
  })

  filtered.sort((a, b) => {
    if (query.pinOwnFirst) {
      const ownDiff = (b.ownInstance ? 1 : 0) - (a.ownInstance ? 1 : 0)
      if (ownDiff !== 0) return ownDiff
    }
    switch (query.sortBy) {
      case 'players_asc':
        return a.connected - b.connected || a.name.localeCompare(b.name, 'zh-Hans-CN')
      case 'name_asc':
        return a.name.localeCompare(b.name, 'zh-Hans-CN')
      case 'day_desc':
        return (b.day ?? -1) - (a.day ?? -1) || b.connected - a.connected
      case 'players_desc':
      default:
        return b.connected - a.connected || a.name.localeCompare(b.name, 'zh-Hans-CN')
    }
  })

  const totalInRegion = annotatedRooms.length
  const filteredTotal = filtered.length
  const start = (query.page - 1) * query.pageSize
  const items = filtered.slice(start, start + query.pageSize)
  const tokenStatus = await getLobbyTokenStatus()

  return {
    region: query.region,
    platform: query.platform,
    totalInRegion,
    filteredTotal,
    page: query.page,
    pageSize: query.pageSize,
    cachedAt: new Date(fetchedAtMs).toISOString(),
    fromCache,
    refreshCooldownSec: cooldownSec,
    warnings,
    tokenStatus,
    ownInstances,
    items,
  }
}

export async function fetchLobbyRoomDetail(
  query: LobbyRoomDetailQuery,
  visibleInstances: readonly DbGameInstance[],
): Promise<LobbyRoomDetailResponse> {
  if (!REGION_ID_RE.test(query.region)) {
    throw new Error('大区标识格式无效')
  }

  // 先查列表缓存拿基础房间信息，便于无令牌时也能降级展示
  let baseRoom: LobbyRoomSummaryDto | null = null
  const cachedList = listCache.get(`${query.region}:${query.platform}`)
  if (cachedList) {
    const found = cachedList.rooms.find(item => item.rowId === query.rowId) ?? null
    if (found) {
      baseRoom = annotateOwnInstances([found], visibleInstances).annotatedRooms[0] ?? found
    }
  }

  const tokenStatus = await getLobbyTokenStatus()
  const detailKey = `${query.region}:${query.rowId}`
  const cachedDetail = detailCache.get(detailKey)
  if (cachedDetail && Date.now() - cachedDetail.fetchedAtMs < DETAIL_CACHE_TTL_MS) {
    const mergedRoom = baseRoom ? { ...baseRoom, ...cachedDetail.roomPatch } : null
    return {
      detailAvailable: true,
      unavailableReason: null,
      unavailableMessage: null,
      tokenStatus,
      room: mergedRoom,
      detail: cachedDetail.detail,
    }
  }

  const candidates = await resolveLobbyTokenCandidates()
  if (candidates.length === 0) {
    return {
      detailAvailable: false,
      unavailableReason: 'TOKEN_REQUIRED',
      unavailableMessage: '查看在线玩家名单与完整 Mod 清单需要有效的 Klei 令牌，请在系统设置配置「大厅查询令牌」或先为任意实例填写 Klei 令牌。',
      tokenStatus,
      room: baseRoom,
      detail: null,
    }
  }

  let task = detailInFlight.get(detailKey)
  if (!task) {
    task = (async () => {
      const url = `https://lobby-v2-${query.region}.klei.com/lobby/read`
      let lastAuthError = false

      for (const candidate of candidates) {
        const res = await activeFetcher()(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            __gameId: 'DontStarveTogether',
            __token: candidate.token,
            query: {
              __rowId: query.rowId,
            },
          }),
          timeoutMs: 8000,
          maxBytes: 4 * 1024 * 1024,
        })

        if (res.status === 401 || res.status === 403) {
          lastAuthError = true
          continue
        }
        if (res.status < 200 || res.status >= 300) {
          return {
            errorReason: 'UPSTREAM_ERROR' as const,
            message: `Klei 详情接口返回异常（HTTP ${res.status}）`,
          }
        }

        const parsed = JSON.parse(gunzipIfNeeded(res.buffer).toString('utf8')) as { GET?: unknown[] }
        const first = Array.isArray(parsed?.GET) ? parsed.GET[0] : undefined
        if (!first || typeof first !== 'object' || Array.isArray(first)) {
          return {
            errorReason: 'NOT_FOUND' as const,
            message: '该房间已关闭或已离开当前大厅列表',
          }
        }

        const raw = first as Record<string, unknown>
        const normalizedRoom = normalizeRawLobbyRoom(raw, query.region, query.platform)
        const dataLua = parseLobbyDataLua(raw.data)
        const players = parseLobbyPlayersLua(raw.players)
        const mods = parseLobbyModsInfo(raw.mods_info)
        const secondariesObj = raw.secondaries && typeof raw.secondaries === 'object' && !Array.isArray(raw.secondaries)
          ? raw.secondaries as Record<string, unknown>
          : {}
        const connectCommand = normalizedRoom?.connectCommand ?? baseRoom?.connectCommand ?? null
        const hasPassword = normalizedRoom?.hasPassword ?? baseRoom?.hasPassword ?? false
        const connectCommandWithPasswordHint = connectCommand && hasPassword
          ? connectCommand.replace(/\)$/, ', "你的房间密码")')
          : connectCommand

        const detail: LobbyRoomDetailPayload = {
          description: toSafeString(raw.desc).trim(),
          day: dataLua.day ?? normalizedRoom?.day ?? null,
          daysElapsedInSeason: dataLua.daysElapsedInSeason,
          daysLeftInSeason: dataLua.daysLeftInSeason,
          players,
          mods,
          secondariesCount: Object.keys(secondariesObj).length,
          connectCommand,
          connectCommandWithPasswordHint,
        }

        const entry: DetailCacheEntry = {
          detail,
          roomPatch: normalizedRoom ?? {},
          fetchedAtMs: Date.now(),
        }
        setBoundedMapEntry(detailCache, detailKey, entry, MAX_DETAIL_CACHE_ENTRIES)
        return entry
      }

      if (lastAuthError) {
        return {
          errorReason: 'TOKEN_INVALID' as const,
          message: 'Klei 令牌无效或已过期，请在系统设置中更新「大厅查询令牌」',
        }
      }
      return {
        errorReason: 'UPSTREAM_ERROR' as const,
        message: '未能获取房间详情，请稍后重试',
      }
    })()

    detailInFlight.set(detailKey, task)
    task.finally(() => {
      if (detailInFlight.get(detailKey) === task) {
        detailInFlight.delete(detailKey)
      }
    }).catch(() => {})
  }

  const outcome = await task
  if ('errorReason' in outcome) {
    return {
      detailAvailable: false,
      unavailableReason: outcome.errorReason,
      unavailableMessage: outcome.message,
      tokenStatus,
      room: baseRoom,
      detail: null,
    }
  }

  const mergedRoom = baseRoom
    ? { ...baseRoom, ...outcome.roomPatch, ownInstance: baseRoom.ownInstance }
    : (outcome.roomPatch.rowId ? outcome.roomPatch as LobbyRoomSummaryDto : null)

  return {
    detailAvailable: true,
    unavailableReason: null,
    unavailableMessage: null,
    tokenStatus,
    room: mergedRoom,
    detail: outcome.detail,
  }
}
