import { z } from 'zod'

export const LOBBY_PLATFORMS = ['Steam', 'Rail', 'Switch'] as const
export const lobbyPlatformSchema = z.enum(LOBBY_PLATFORMS)
export type LobbyPlatform = z.infer<typeof lobbyPlatformSchema>

export const lobbyRegionIdSchema = z.string().trim().regex(/^(?:all|[a-z0-9-]{2,32})$/, '大区标识格式无效')

export const lobbySortBySchema = z.enum([
  'players_desc',
  'players_asc',
  'name_asc',
  'day_desc',
])
export type LobbySortBy = z.infer<typeof lobbySortBySchema>

export const lobbyTriFilterSchema = z.enum(['all', 'yes', 'no'])
export type LobbyTriFilter = z.infer<typeof lobbyTriFilterSchema>

export const lobbyTokenSourceSchema = z.enum(['system', 'instance', 'none'])
export type LobbyTokenSource = z.infer<typeof lobbyTokenSourceSchema>

export const lobbyTokenStatusSchema = z.object({
  configured: z.boolean(),
  source: lobbyTokenSourceSchema,
  maskedToken: z.string().nullable(),
  fallbackInstanceName: z.string().nullable(),
})
export type LobbyTokenStatusDto = z.infer<typeof lobbyTokenStatusSchema>

export const lobbyTokenSavePayloadSchema = z.object({
  /** 传入非空 pds-... 字符串保存系统专用令牌；传入 null 或空字符串则清除系统专用令牌 */
  lobbyToken: z.string().trim().max(512).nullable(),
})
export type LobbyTokenSavePayload = z.infer<typeof lobbyTokenSavePayloadSchema>

export const lobbyRegionItemSchema = z.object({
  id: z.string(),
  label: z.string(),
})
export type LobbyRegionItem = z.infer<typeof lobbyRegionItemSchema>

export const lobbyRegionsResponseSchema = z.object({
  regions: z.array(lobbyRegionItemSchema),
  defaultRegion: z.string(),
  tokenStatus: lobbyTokenStatusSchema,
  cachedAt: z.string(),
})
export type LobbyRegionsResponse = z.infer<typeof lobbyRegionsResponseSchema>

const queryBooleanSchema = z.union([z.boolean(), z.enum(['true', 'false', '1', '0'])]).transform(
  value => value === true || value === 'true' || value === '1',
)

export const lobbySearchQuerySchema = z.object({
  region: lobbyRegionIdSchema.default('ap-east-1'),
  platform: lobbyPlatformSchema.default('Steam'),
  keyword: z.string().trim().max(120).optional().default(''),
  gameMode: z.string().trim().max(48).optional().default('all'),
  season: z.enum(['all', 'autumn', 'winter', 'spring', 'summer']).optional().default('all'),
  hasPassword: lobbyTriFilterSchema.optional().default('all'),
  hasMods: lobbyTriFilterSchema.optional().default('all'),
  hasVacancy: queryBooleanSchema.optional().default(false),
  hideEmpty: queryBooleanSchema.optional().default(false),
  dedicatedOnly: queryBooleanSchema.optional().default(false),
  onlyMine: queryBooleanSchema.optional().default(false),
  pinOwnFirst: queryBooleanSchema.optional().default(true),
  sortBy: lobbySortBySchema.optional().default('players_desc'),
  page: z.coerce.number().int().min(1).max(1000).optional().default(1),
  pageSize: z.coerce.number().int().min(10).max(100).optional().default(25),
  refresh: queryBooleanSchema.optional().default(false),
})
export type LobbySearchQuery = z.infer<typeof lobbySearchQuerySchema>

export const lobbyOwnInstanceMatchSchema = z.object({
  instanceId: z.string(),
  instanceName: z.string(),
  matchLevel: z.enum(['exact', 'name']),
})
export type LobbyOwnInstanceMatch = z.infer<typeof lobbyOwnInstanceMatchSchema>

export const lobbyRoomSummarySchema = z.object({
  rowId: z.string(),
  region: z.string(),
  platform: lobbyPlatformSchema,
  name: z.string(),
  host: z.string(),
  address: z.string(),
  port: z.number().int().min(0).max(65535),
  connected: z.number().int().min(0),
  maxConnections: z.number().int().min(0),
  mode: z.string(),
  intent: z.string(),
  season: z.string(),
  day: z.number().int().min(0).nullable(),
  hasPassword: z.boolean(),
  pvp: z.boolean(),
  dedicated: z.boolean(),
  hasMods: z.boolean(),
  clanOnly: z.boolean(),
  tags: z.array(z.string()),
  version: z.number().int().nullable(),
  connectCommand: z.string().nullable(),
  ownInstance: lobbyOwnInstanceMatchSchema.nullable(),
})
export type LobbyRoomSummaryDto = z.infer<typeof lobbyRoomSummarySchema>

export const lobbyOwnInstanceStatusSchema = z.object({
  instanceId: z.string(),
  instanceName: z.string(),
  clusterName: z.string(),
  status: z.string(),
  foundInLobby: z.boolean(),
  matchedRowId: z.string().nullable(),
  matchedRegion: z.string().nullable(),
  matchLevel: z.enum(['exact', 'name']).nullable(),
})
export type LobbyOwnInstanceStatusDto = z.infer<typeof lobbyOwnInstanceStatusSchema>

export const lobbySearchResponseSchema = z.object({
  region: z.string(),
  platform: lobbyPlatformSchema,
  totalInRegion: z.number().int().min(0),
  filteredTotal: z.number().int().min(0),
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
  cachedAt: z.string(),
  fromCache: z.boolean(),
  refreshCooldownSec: z.number().int().min(0),
  warnings: z.array(z.string()),
  tokenStatus: lobbyTokenStatusSchema,
  ownInstances: z.array(lobbyOwnInstanceStatusSchema),
  items: z.array(lobbyRoomSummarySchema),
})
export type LobbySearchResponse = z.infer<typeof lobbySearchResponseSchema>

export const lobbyRoomDetailQuerySchema = z.object({
  region: z.string().trim().regex(/^[a-z0-9-]{2,32}$/, '大区标识格式无效'),
  rowId: z.string().trim().min(1, '房间 ID 不能为空').max(128),
  platform: lobbyPlatformSchema.optional().default('Steam'),
})
export type LobbyRoomDetailQuery = z.infer<typeof lobbyRoomDetailQuerySchema>

export const lobbyPlayerItemSchema = z.object({
  name: z.string(),
  prefab: z.string(),
  colour: z.string().nullable(),
  netId: z.string().nullable(),
})
export type LobbyPlayerItem = z.infer<typeof lobbyPlayerItemSchema>

export const lobbyModItemSchema = z.object({
  workshopId: z.string(),
  name: z.string(),
  version: z.string(),
  enabled: z.boolean(),
})
export type LobbyModItem = z.infer<typeof lobbyModItemSchema>

export const lobbyRoomDetailPayloadSchema = z.object({
  description: z.string(),
  day: z.number().int().min(0).nullable(),
  daysElapsedInSeason: z.number().int().min(0).nullable(),
  daysLeftInSeason: z.number().int().min(0).nullable(),
  players: z.array(lobbyPlayerItemSchema),
  mods: z.array(lobbyModItemSchema),
  secondariesCount: z.number().int().min(0),
  connectCommand: z.string().nullable(),
  connectCommandWithPasswordHint: z.string().nullable(),
})
export type LobbyRoomDetailPayload = z.infer<typeof lobbyRoomDetailPayloadSchema>

export const lobbyRoomDetailUnavailableReasonSchema = z.enum([
  'TOKEN_REQUIRED',
  'TOKEN_INVALID',
  'NOT_FOUND',
  'UPSTREAM_ERROR',
])
export type LobbyRoomDetailUnavailableReason = z.infer<typeof lobbyRoomDetailUnavailableReasonSchema>

export const lobbyRoomDetailResponseSchema = z.object({
  detailAvailable: z.boolean(),
  unavailableReason: lobbyRoomDetailUnavailableReasonSchema.nullable(),
  unavailableMessage: z.string().nullable(),
  tokenStatus: lobbyTokenStatusSchema,
  room: lobbyRoomSummarySchema.nullable(),
  detail: lobbyRoomDetailPayloadSchema.nullable(),
})
export type LobbyRoomDetailResponse = z.infer<typeof lobbyRoomDetailResponseSchema>
