import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, inArray } from 'drizzle-orm'
import type {
  AiChatMessageDto,
  AiChatMessageMetaDto,
  AiChatSessionDto,
  AiModelOptionDto,
  AiModelProfileDto,
  AiProtocol,
  AiSearchConfigDto,
  AiSearchProvider,
  SaveAiModelProfileInput,
  SaveAiSearchConfigInput,
} from '../../../../shared/contracts/ai'
import { ensureDb, nowIso } from './connection'
import { aiChatMessages, aiChatSessions, aiModelProfiles, systemSettings } from './schema/index'

const AI_SEARCH_CONFIG_SETTING_KEY = 'ai.search_config'
const MAX_SESSIONS_PER_OWNER_INSTANCE = 20
const MAX_MESSAGES_PER_SESSION = 60

/** 敏感密钥掩码：长度 > 8 时保留前 3 后 4，否则全掩 */
export function maskAiSecret(raw: string): string {
  const value = raw.trim()
  if (!value) return ''
  if (value.length <= 8) return '****'
  return `${value.slice(0, 3)}****${value.slice(-4)}`
}

export interface DbAiModelProfileRaw {
  id: string
  name: string
  presetId: string
  protocol: AiProtocol
  baseUrl: string
  apiKey: string
  model: string
  allowLocalAddress: boolean
  useSystemProxy: boolean
  enableToolCalling: boolean
  temperature: number
  isDefault: boolean
  enabled: boolean
  createdAt: string
  updatedAt: string
}

export interface DbAiSearchConfigRaw {
  provider: AiSearchProvider
  baseUrl: string
  apiKey: string
  allowLocalAddress: boolean
  useSystemProxy: boolean
  enabled: boolean
}

function normalizeProtocol(value: string): AiProtocol {
  if (value === 'anthropic' || value === 'gemini') return value
  return 'openai-compatible'
}

function normalizeSearchProvider(value: unknown): AiSearchProvider {
  if (value === 'tavily' || value === 'bocha' || value === 'brave' || value === 'searxng') {
    return value
  }
  return 'none'
}

function mapRawProfile(row: typeof aiModelProfiles.$inferSelect): DbAiModelProfileRaw {
  return {
    id: row.id,
    name: row.name,
    presetId: row.presetId,
    protocol: normalizeProtocol(row.protocol),
    baseUrl: row.baseUrl,
    apiKey: row.apiKey,
    model: row.model,
    allowLocalAddress: row.allowLocalAddress === 1,
    useSystemProxy: row.useSystemProxy === 1,
    enableToolCalling: row.enableToolCalling === 1,
    temperature: row.temperature,
    isDefault: row.isDefault === 1,
    enabled: row.enabled === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export function toMaskedAiModelProfileDto(raw: DbAiModelProfileRaw): AiModelProfileDto {
  return {
    id: raw.id,
    name: raw.name,
    presetId: raw.presetId,
    protocol: raw.protocol,
    baseUrl: raw.baseUrl,
    hasApiKey: raw.apiKey.trim().length > 0,
    apiKeyMasked: maskAiSecret(raw.apiKey),
    model: raw.model,
    allowLocalAddress: raw.allowLocalAddress,
    useSystemProxy: raw.useSystemProxy,
    enableToolCalling: raw.enableToolCalling,
    temperature: raw.temperature,
    isDefault: raw.isDefault,
    enabled: raw.enabled,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  }
}

export function supportsProtocolNativeWebSearch(protocol: AiProtocol): boolean {
  return protocol === 'anthropic' || protocol === 'gemini'
}

export async function listAiModelProfiles(): Promise<AiModelProfileDto[]> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select()
    .from(aiModelProfiles)
    .orderBy(desc(aiModelProfiles.isDefault), desc(aiModelProfiles.updatedAt))
  return rows.map(row => toMaskedAiModelProfileDto(mapRawProfile(row)))
}

export async function getAiModelProfileById(id: string): Promise<DbAiModelProfileRaw | null> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select()
    .from(aiModelProfiles)
    .where(eq(aiModelProfiles.id, id))
    .limit(1)
  return rows[0] ? mapRawProfile(rows[0]) : null
}

export async function listEnabledAiModelOptions(): Promise<AiModelOptionDto[]> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select()
    .from(aiModelProfiles)
    .where(eq(aiModelProfiles.enabled, 1))
    .orderBy(desc(aiModelProfiles.isDefault), desc(aiModelProfiles.updatedAt))
  return rows.map((row) => {
    const protocol = normalizeProtocol(row.protocol)
    return {
      id: row.id,
      name: row.name,
      model: row.model,
      protocol,
      isDefault: row.isDefault === 1,
      supportsNativeWebSearch: supportsProtocolNativeWebSearch(protocol),
    }
  })
}

export async function saveAiModelProfile(input: SaveAiModelProfileInput): Promise<AiModelProfileDto> {
  const { sqliteDb } = ensureDb()
  const now = nowIso()
  const existingId = input.id?.trim()
  const existing = existingId ? await getAiModelProfileById(existingId) : null
  const id = existing ? existing.id : (existingId || randomUUID())
  const createdAt = existing?.createdAt ?? now

  let nextApiKey = existing?.apiKey ?? ''
  if (input.clearApiKey) {
    nextApiKey = ''
  }
  else if (typeof input.apiKey === 'string' && input.apiKey.trim().length > 0) {
    nextApiKey = input.apiKey.trim()
  }

  const isDefaultInt = input.isDefault && input.enabled ? 1 : 0
  const allowLocalInt = input.allowLocalAddress ? 1 : 0
  const useProxyInt = input.useSystemProxy ? 1 : 0
  const enableToolsInt = input.enableToolCalling ? 1 : 0
  const enabledInt = input.enabled ? 1 : 0

  sqliteDb.exec('BEGIN IMMEDIATE')
  try {
    if (isDefaultInt === 1) {
      sqliteDb.prepare('UPDATE ai_model_profiles SET is_default = 0 WHERE is_default = 1').run()
    }
    if (existing) {
      sqliteDb.prepare(`
        UPDATE ai_model_profiles
        SET name = ?, preset_id = ?, protocol = ?, base_url = ?, api_key = ?,
            model = ?, allow_local_address = ?, use_system_proxy = ?,
            enable_tool_calling = ?, temperature = ?, is_default = ?, enabled = ?, updated_at = ?
        WHERE id = ?
      `).run(
        input.name,
        input.presetId || 'custom',
        input.protocol,
        input.baseUrl,
        nextApiKey,
        input.model,
        allowLocalInt,
        useProxyInt,
        enableToolsInt,
        input.temperature,
        isDefaultInt,
        enabledInt,
        now,
        id,
      )
    }
    else {
      sqliteDb.prepare(`
        INSERT INTO ai_model_profiles (
          id, name, preset_id, protocol, base_url, api_key, model,
          allow_local_address, use_system_proxy, enable_tool_calling,
          temperature, is_default, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        input.name,
        input.presetId || 'custom',
        input.protocol,
        input.baseUrl,
        nextApiKey,
        input.model,
        allowLocalInt,
        useProxyInt,
        enableToolsInt,
        input.temperature,
        isDefaultInt,
        enabledInt,
        createdAt,
        now,
      )
    }
    sqliteDb.exec('COMMIT')
  }
  catch (error) {
    try {
      sqliteDb.exec('ROLLBACK')
    }
    catch {
      // 忽略回滚次生错误
    }
    throw error
  }

  return toMaskedAiModelProfileDto({
    id,
    name: input.name,
    presetId: input.presetId || 'custom',
    protocol: input.protocol,
    baseUrl: input.baseUrl,
    apiKey: nextApiKey,
    model: input.model,
    allowLocalAddress: input.allowLocalAddress,
    useSystemProxy: input.useSystemProxy,
    enableToolCalling: input.enableToolCalling,
    temperature: input.temperature,
    isDefault: isDefaultInt === 1,
    enabled: enabledInt === 1,
    createdAt,
    updatedAt: now,
  })
}

export async function deleteAiModelProfile(id: string): Promise<boolean> {
  const { drizzleDb } = ensureDb()
  const existing = await getAiModelProfileById(id)
  if (!existing) return false
  await drizzleDb.delete(aiModelProfiles).where(eq(aiModelProfiles.id, id))
  return true
}

const DEFAULT_SEARCH_CONFIG_RAW: DbAiSearchConfigRaw = {
  provider: 'none',
  baseUrl: '',
  apiKey: '',
  allowLocalAddress: false,
  useSystemProxy: true,
  enabled: false,
}

export async function getAiSearchConfigRaw(): Promise<DbAiSearchConfigRaw> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select({ value: systemSettings.value })
    .from(systemSettings)
    .where(eq(systemSettings.key, AI_SEARCH_CONFIG_SETTING_KEY))
    .limit(1)
  if (!rows[0]?.value) {
    return { ...DEFAULT_SEARCH_CONFIG_RAW }
  }
  try {
    const parsed = JSON.parse(rows[0].value) as Partial<DbAiSearchConfigRaw>
    return {
      provider: normalizeSearchProvider(parsed.provider),
      baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl.trim() : '',
      apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '',
      allowLocalAddress: Boolean(parsed.allowLocalAddress),
      useSystemProxy: parsed.useSystemProxy !== false,
      enabled: Boolean(parsed.enabled),
    }
  }
  catch {
    return { ...DEFAULT_SEARCH_CONFIG_RAW }
  }
}

export function toMaskedAiSearchConfigDto(raw: DbAiSearchConfigRaw): AiSearchConfigDto {
  return {
    provider: raw.provider,
    baseUrl: raw.baseUrl,
    hasApiKey: raw.apiKey.trim().length > 0,
    apiKeyMasked: maskAiSecret(raw.apiKey),
    allowLocalAddress: raw.allowLocalAddress,
    useSystemProxy: raw.useSystemProxy,
    enabled: raw.enabled,
  }
}

export async function getAiSearchConfigMasked(): Promise<AiSearchConfigDto> {
  return toMaskedAiSearchConfigDto(await getAiSearchConfigRaw())
}

export async function saveAiSearchConfig(input: SaveAiSearchConfigInput): Promise<AiSearchConfigDto> {
  const { drizzleDb } = ensureDb()
  const existing = await getAiSearchConfigRaw()
  let nextApiKey = existing.apiKey
  if (input.clearApiKey) {
    nextApiKey = ''
  }
  else if (typeof input.apiKey === 'string' && input.apiKey.trim().length > 0) {
    nextApiKey = input.apiKey.trim()
  }
  const next: DbAiSearchConfigRaw = {
    provider: input.provider,
    baseUrl: input.baseUrl.trim(),
    apiKey: nextApiKey,
    allowLocalAddress: input.allowLocalAddress,
    useSystemProxy: input.useSystemProxy,
    enabled: input.provider !== 'none' && input.enabled,
  }
  const now = nowIso()
  await drizzleDb
    .insert(systemSettings)
    .values({
      key: AI_SEARCH_CONFIG_SETTING_KEY,
      value: JSON.stringify(next),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: systemSettings.key,
      set: {
        value: JSON.stringify(next),
        updatedAt: now,
      },
    })
  return toMaskedAiSearchConfigDto(next)
}

function mapSessionRow(row: typeof aiChatSessions.$inferSelect): AiChatSessionDto {
  return {
    id: row.id,
    instanceId: row.instanceId,
    title: row.title,
    mode: row.mode === 'llm' ? 'llm' : 'local',
    profileId: row.profileId ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export async function listAiChatSessions(userId: string, instanceId: string): Promise<AiChatSessionDto[]> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select()
    .from(aiChatSessions)
    .where(and(eq(aiChatSessions.userId, userId), eq(aiChatSessions.instanceId, instanceId)))
    .orderBy(desc(aiChatSessions.updatedAt))
    .limit(MAX_SESSIONS_PER_OWNER_INSTANCE)
  return rows.map(mapSessionRow)
}

export async function getAiChatSessionRecord(sessionId: string): Promise<(AiChatSessionDto & { userId: string }) | null> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select()
    .from(aiChatSessions)
    .where(eq(aiChatSessions.id, sessionId))
    .limit(1)
  if (!rows[0]) return null
  return {
    ...mapSessionRow(rows[0]),
    userId: rows[0].userId,
  }
}

export async function createAiChatSession(input: {
  userId: string
  instanceId: string
  title: string
  mode: 'local' | 'llm'
  profileId: string | null
}): Promise<AiChatSessionDto> {
  const { drizzleDb } = ensureDb()
  const id = randomUUID()
  const now = nowIso()
  const title = input.title.trim().slice(0, 60) || '新诊断会话'
  await drizzleDb.insert(aiChatSessions).values({
    id,
    userId: input.userId,
    instanceId: input.instanceId,
    title,
    mode: input.mode,
    profileId: input.profileId,
    createdAt: now,
    updatedAt: now,
  })
  await pruneExcessAiSessions(input.userId, input.instanceId)
  return {
    id,
    instanceId: input.instanceId,
    title,
    mode: input.mode,
    profileId: input.profileId,
    createdAt: now,
    updatedAt: now,
  }
}

export async function updateAiChatSessionMeta(
  sessionId: string,
  patch: { mode?: 'local' | 'llm'; profileId?: string | null; title?: string },
): Promise<void> {
  const { drizzleDb } = ensureDb()
  const setFields: Partial<typeof aiChatSessions.$inferInsert> = {
    updatedAt: nowIso(),
  }
  if (patch.mode !== undefined) setFields.mode = patch.mode
  if (patch.profileId !== undefined) setFields.profileId = patch.profileId
  if (patch.title !== undefined) setFields.title = patch.title.trim().slice(0, 60) || '新诊断会话'
  await drizzleDb
    .update(aiChatSessions)
    .set(setFields)
    .where(eq(aiChatSessions.id, sessionId))
}

async function pruneExcessAiSessions(userId: string, instanceId: string): Promise<void> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select({ id: aiChatSessions.id })
    .from(aiChatSessions)
    .where(and(eq(aiChatSessions.userId, userId), eq(aiChatSessions.instanceId, instanceId)))
    .orderBy(desc(aiChatSessions.updatedAt))
  if (rows.length <= MAX_SESSIONS_PER_OWNER_INSTANCE) return
  const removeIds = rows.slice(MAX_SESSIONS_PER_OWNER_INSTANCE).map(row => row.id)
  if (removeIds.length === 0) return
  await drizzleDb.delete(aiChatMessages).where(inArray(aiChatMessages.sessionId, removeIds))
  await drizzleDb.delete(aiChatSessions).where(inArray(aiChatSessions.id, removeIds))
}

function parseMessageMeta(raw: string): AiChatMessageMetaDto | undefined {
  if (!raw || raw === '{}') return undefined
  try {
    const parsed = JSON.parse(raw) as AiChatMessageMetaDto
    return parsed && typeof parsed === 'object' ? parsed : undefined
  }
  catch {
    return undefined
  }
}

export async function listAiChatMessages(sessionId: string): Promise<AiChatMessageDto[]> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select()
    .from(aiChatMessages)
    .where(eq(aiChatMessages.sessionId, sessionId))
    .orderBy(asc(aiChatMessages.createdAt))
  return rows.map(row => ({
    id: row.id,
    sessionId: row.sessionId,
    role: row.role === 'assistant' ? 'assistant' : 'user',
    content: row.content,
    meta: parseMessageMeta(row.metaJson),
    createdAt: row.createdAt,
  }))
}

export async function appendAiChatMessage(input: {
  sessionId: string
  role: 'user' | 'assistant'
  content: string
  meta?: AiChatMessageMetaDto
}): Promise<AiChatMessageDto> {
  const { drizzleDb } = ensureDb()
  const id = randomUUID()
  const now = nowIso()
  const metaJson = input.meta ? JSON.stringify(input.meta) : '{}'
  await drizzleDb.insert(aiChatMessages).values({
    id,
    sessionId: input.sessionId,
    role: input.role,
    content: input.content,
    metaJson,
    createdAt: now,
  })
  await drizzleDb
    .update(aiChatSessions)
    .set({ updatedAt: now })
    .where(eq(aiChatSessions.id, input.sessionId))
  await pruneExcessAiMessages(input.sessionId)
  return {
    id,
    sessionId: input.sessionId,
    role: input.role,
    content: input.content,
    meta: input.meta,
    createdAt: now,
  }
}

async function pruneExcessAiMessages(sessionId: string): Promise<void> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select({ id: aiChatMessages.id })
    .from(aiChatMessages)
    .where(eq(aiChatMessages.sessionId, sessionId))
    .orderBy(desc(aiChatMessages.createdAt))
  if (rows.length <= MAX_MESSAGES_PER_SESSION) return
  const removeIds = rows.slice(MAX_MESSAGES_PER_SESSION).map(row => row.id)
  if (removeIds.length === 0) return
  await drizzleDb.delete(aiChatMessages).where(inArray(aiChatMessages.id, removeIds))
}

export async function deleteAiChatSessionForUser(sessionId: string, userId: string, instanceId: string): Promise<boolean> {
  const { drizzleDb } = ensureDb()
  const existing = await getAiChatSessionRecord(sessionId)
  if (!existing || existing.userId !== userId || existing.instanceId !== instanceId) {
    return false
  }
  await drizzleDb.delete(aiChatMessages).where(eq(aiChatMessages.sessionId, sessionId))
  await drizzleDb.delete(aiChatSessions).where(eq(aiChatSessions.id, sessionId))
  return true
}

export async function deleteAiSessionsByInstanceId(instanceId: string): Promise<void> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select({ id: aiChatSessions.id })
    .from(aiChatSessions)
    .where(eq(aiChatSessions.instanceId, instanceId))
  const ids = rows.map(row => row.id)
  if (ids.length === 0) return
  await drizzleDb.delete(aiChatMessages).where(inArray(aiChatMessages.sessionId, ids))
  await drizzleDb.delete(aiChatSessions).where(eq(aiChatSessions.instanceId, instanceId))
}

export async function deleteAiSessionsByUserId(userId: string): Promise<void> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select({ id: aiChatSessions.id })
    .from(aiChatSessions)
    .where(eq(aiChatSessions.userId, userId))
  const ids = rows.map(row => row.id)
  if (ids.length === 0) return
  await drizzleDb.delete(aiChatMessages).where(inArray(aiChatMessages.sessionId, ids))
  await drizzleDb.delete(aiChatSessions).where(eq(aiChatSessions.userId, userId))
}
