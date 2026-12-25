import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { and, desc, eq, isNull } from 'drizzle-orm'
import type { ApiTokenInstanceScope, ApiTokenItem, McpProfile } from '../../../../shared/contracts/api-token'
import { ensureDb, isExpiredAt, nowIso, toIsoFromMs } from './connection'
import { apiTokens, users } from './schema/index'

export const API_TOKEN_PREFIX = 'bsp_pat_'

export function isApiTokenRaw(token: string): boolean {
  return token.startsWith(API_TOKEN_PREFIX)
}

export function hashApiToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex')
}

export function generateApiTokenRaw(): string {
  return `${API_TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return [...new Set(parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => item.trim()))]
  }
  catch {
    return []
  }
}

function normalizeMcpProfile(raw: string): McpProfile {
  return raw === 'safe-ops' ? 'safe-ops' : 'readonly'
}

function normalizeInstanceScope(raw: string): ApiTokenInstanceScope {
  return raw === 'selected' ? 'selected' : 'all'
}

function mapApiTokenItem(row: typeof apiTokens.$inferSelect): ApiTokenItem {
  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.tokenPrefix,
    mcpProfile: normalizeMcpProfile(row.mcpProfile),
    scopes: parseJsonStringArray(row.scopesJson),
    instanceScope: normalizeInstanceScope(row.instanceScope),
    instanceIds: parseJsonStringArray(row.instanceIdsJson),
    expiresAt: row.expiresAt ?? null,
    lastUsedAt: row.lastUsedAt ?? null,
    lastUsedIp: row.lastUsedIp ?? null,
    revokedAt: row.revokedAt ?? null,
    createdAt: row.createdAt,
  }
}

export interface CreateApiTokenRecordInput {
  userId: string
  name: string
  mcpProfile: McpProfile
  scopes: readonly string[]
  instanceScope: ApiTokenInstanceScope
  instanceIds: readonly string[]
  expiresInDays?: number | null
}

/** 创建个人访问令牌：返回脱敏后的记录与仅展示一次的明文令牌 */
export async function createApiTokenRecord(
  input: CreateApiTokenRecordInput,
): Promise<{ record: ApiTokenItem, rawToken: string }> {
  const { drizzleDb } = ensureDb()
  const nowMs = Date.now()
  const createdAt = toIsoFromMs(nowMs)
  const rawToken = generateApiTokenRaw()
  const tokenPrefix = rawToken.slice(0, 14)
  const tokenHash = hashApiToken(rawToken)
  const id = `pat_${randomUUID().replace(/-/g, '').slice(0, 20)}`
  const expiresAt = typeof input.expiresInDays === 'number' && Number.isFinite(input.expiresInDays) && input.expiresInDays > 0
    ? toIsoFromMs(nowMs + Math.floor(input.expiresInDays) * 24 * 60 * 60 * 1000)
    : null
  const uniqueScopes = [...new Set(input.scopes.map(s => s.trim()).filter(Boolean))]
  const uniqueInstanceIds = input.instanceScope === 'selected'
    ? [...new Set(input.instanceIds.map(s => s.trim()).filter(Boolean))]
    : []

  const row = {
    id,
    userId: input.userId,
    name: input.name.trim(),
    tokenPrefix,
    tokenHash,
    mcpProfile: input.mcpProfile,
    scopesJson: JSON.stringify(uniqueScopes),
    instanceScope: input.instanceScope,
    instanceIdsJson: JSON.stringify(uniqueInstanceIds),
    expiresAt,
    lastUsedAt: null,
    lastUsedIp: null,
    revokedAt: null,
    createdAt,
  }
  await drizzleDb.insert(apiTokens).values(row)
  return {
    record: mapApiTokenItem(row),
    rawToken,
  }
}

/** 列出指定用户的个人访问令牌（永不返回 tokenHash） */
export async function listApiTokensByUser(userId: string): Promise<ApiTokenItem[]> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select()
    .from(apiTokens)
    .where(eq(apiTokens.userId, userId))
    .orderBy(desc(apiTokens.createdAt))
  return rows.map(mapApiTokenItem)
}

export interface ActiveApiTokenUser {
  id: string
  account: string
  password_hash: string
  email: string
  avatar: string
  status: number
  must_change_password: number
  updated_at: string
}

export type LookupApiTokenResult
  = | { status: 'active', token: ApiTokenItem, user: ActiveApiTokenUser }
    | { status: 'revoked' }
    | { status: 'invalid' }

/** 按明文令牌查验有效性与所属用户；命中活跃令牌时轻量更新最近使用时间与来源 IP */
export async function lookupApiTokenStatusByRawToken(
  rawToken: string,
  meta?: { ip?: string },
): Promise<LookupApiTokenResult> {
  if (!isApiTokenRaw(rawToken)) {
    return { status: 'invalid' }
  }
  const { drizzleDb } = ensureDb()
  const tokenHash = hashApiToken(rawToken)
  const rows = await drizzleDb
    .select({
      tokenRow: apiTokens,
      userId: users.id,
      account: users.account,
      passwordHash: users.passwordHash,
      email: users.email,
      avatar: users.avatar,
      userStatus: users.status,
      mustChangePassword: users.mustChangePassword,
      userUpdatedAt: users.updatedAt,
    })
    .from(apiTokens)
    .innerJoin(users, eq(apiTokens.userId, users.id))
    .where(eq(apiTokens.tokenHash, tokenHash))
    .limit(1)

  const hit = rows[0]
  if (!hit) {
    return { status: 'invalid' }
  }
  if (hit.tokenRow.revokedAt || isExpiredAt(hit.tokenRow.expiresAt) || hit.userStatus !== 1) {
    return { status: 'revoked' }
  }

  const now = nowIso()
  const nextIp = meta?.ip?.trim() || hit.tokenRow.lastUsedIp
  await drizzleDb
    .update(apiTokens)
    .set({
      lastUsedAt: now,
      lastUsedIp: nextIp ?? null,
    })
    .where(eq(apiTokens.id, hit.tokenRow.id))

  return {
    status: 'active',
    token: {
      ...mapApiTokenItem(hit.tokenRow),
      lastUsedAt: now,
      lastUsedIp: nextIp ?? null,
    },
    user: {
      id: hit.userId,
      account: hit.account,
      password_hash: hit.passwordHash,
      email: hit.email,
      avatar: hit.avatar,
      status: hit.userStatus,
      must_change_password: hit.mustChangePassword,
      updated_at: hit.userUpdatedAt,
    },
  }
}

export async function findActiveApiTokenByRawToken(
  rawToken: string,
  meta?: { ip?: string },
): Promise<{ token: ApiTokenItem, user: ActiveApiTokenUser } | undefined> {
  const result = await lookupApiTokenStatusByRawToken(rawToken, meta)
  if (result.status !== 'active') {
    return undefined
  }
  return { token: result.token, user: result.user }
}

/** 吊销指定用户的单枚令牌（重复吊销保持幂等；不存在或不属于该用户返回 false） */
export async function revokeApiToken(tokenId: string, userId: string): Promise<boolean> {
  const { drizzleDb } = ensureDb()
  const existing = await drizzleDb
    .select({ id: apiTokens.id, revokedAt: apiTokens.revokedAt })
    .from(apiTokens)
    .where(and(
      eq(apiTokens.id, tokenId),
      eq(apiTokens.userId, userId),
    ))
    .limit(1)
  if (!existing[0]) {
    return false
  }
  if (existing[0].revokedAt) {
    return true
  }
  await drizzleDb
    .update(apiTokens)
    .set({ revokedAt: nowIso() })
    .where(and(
      eq(apiTokens.id, tokenId),
      eq(apiTokens.userId, userId),
      isNull(apiTokens.revokedAt),
    ))
  return true
}

/** 吊销指定用户的全部活跃令牌（删除或停用成员时同步调用） */
export async function revokeAllApiTokensByUser(userId: string): Promise<void> {
  const { drizzleDb } = ensureDb()
  await drizzleDb
    .update(apiTokens)
    .set({ revokedAt: nowIso() })
    .where(and(
      eq(apiTokens.userId, userId),
      isNull(apiTokens.revokedAt),
    ))
}
