import { randomUUID } from 'node:crypto'
import path from 'node:path'
import process from 'node:process'
import { and, asc, eq, isNotNull, isNull, lt, or } from 'drizzle-orm'
import {
  authSessions,
  serverNodes,
  systemSettings,
  userPermissions,
  users,
} from './schema/index'
import {
  ensureDb,
  nowIso,
  hashPassword,
  hashSessionToken,
  generateSessionToken,
  toIsoFromMs,
  isExpiredAt,
  getAuthForcePasswordChangeState,
  saveAuthForcePasswordChangeState,
} from './connection'
import type {
  DbServerNode,
  DbSystemNetworkConfig,
  DbSystemPanelSettings,
  DbSystemSteamcmdConfig,
  SaveServerNodeInput,
  SessionTokenBundle,
} from './types'

export * from './types'
export { closeDatabase, hashPassword, initDatabase, verifyPassword } from './connection'
export * from './instance-repository'
export * from './api-token-repository'
export * from './rbac-repository'
export * from './backup-repository'
export * from './schedule-repository'
export * from './notify-repository'
export * from './player-profile-repository'
export * from './mod-blacklist-repository'
export * from './mod-version-repository'
export * from './ai-repository'
export * from './world-template-repository'
export * from './lobby-token-repository'

interface DbUserRow {
  id: string
  account: string
  password_hash: string
  email: string
  avatar: string
  status: number
  must_change_password: number
  updated_at: string
}

const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000
const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000
const REFRESH_TOKEN_REMEMBER_TTL_MS = 30 * 24 * 60 * 60 * 1000


export function userMustChangePassword(user: Pick<DbUserRow, 'must_change_password'>): boolean {
  return user.must_change_password === 1
}

/** 清除强制改密标记，并结束安装阶段的 FORCE_PASSWORD_CHANGE 待办（改密成功时由 updateUserPassword 处理） */
export async function consumeFirstLoginPasswordChangePrompt(userId: string) {
  const { drizzleDb } = ensureDb()
  const now = nowIso()
  await drizzleDb
    .update(users)
    .set({
      mustChangePassword: 0,
      updatedAt: now,
    })
    .where(
      and(
        eq(users.id, userId),
        eq(users.mustChangePassword, 1),
      ),
    )

  const state = await getAuthForcePasswordChangeState()
  if (state?.pending) {
    await saveAuthForcePasswordChangeState({
      pending: false,
      completed: true,
    })
  }
}

export async function findUserByAccount(account: string): Promise<DbUserRow | undefined> {
  const { drizzleDb } = ensureDb()
  const result = await drizzleDb
    .select({
      id: users.id,
      account: users.account,
      password_hash: users.passwordHash,
      email: users.email,
      avatar: users.avatar,
      status: users.status,
      must_change_password: users.mustChangePassword,
      updated_at: users.updatedAt,
    })
    .from(users)
    .where(
      and(
        eq(users.account, account),
        eq(users.status, 1),
      ),
    )
    .limit(1)
  return result[0]
}

/**
 * 按 userId 取用户（只回启用中的账号）。
 *
 * 用于"手上已经有 userId、但要签发会话"的路径——游客免密登录就是这种形态：
 * 它拿到的是一行内部指针（`guest.account`），不是账号名，也不该为了签发会话
 * 反查账号名再查一次（那等于把指针路径变成名字路径，正好是这里要避免的）。
 */
export async function findUserById(userId: string): Promise<DbUserRow | undefined> {
  const { drizzleDb } = ensureDb()
  const result = await drizzleDb
    .select({
      id: users.id,
      account: users.account,
      password_hash: users.passwordHash,
      email: users.email,
      avatar: users.avatar,
      status: users.status,
      must_change_password: users.mustChangePassword,
      updated_at: users.updatedAt,
    })
    .from(users)
    .where(
      and(
        eq(users.id, userId),
        eq(users.status, 1),
      ),
    )
    .limit(1)
  return result[0]
}

export async function createSession(token: string, userId: string) {
  const { drizzleDb } = ensureDb()
  const now = nowIso()
  await drizzleDb.insert(authSessions).values({
    token: randomUUID(),
    tokenHash: hashSessionToken(token),
    refreshTokenHash: null,
    userId,
    createdAt: now,
    lastSeenAt: now,
    expiresAt: null,
    refreshExpiresAt: null,
    rotatedAt: null,
    lastSeenIp: null,
    userAgent: null,
    revokedAt: null,
  })
}

export async function createSessionTokens(
  userId: string,
  options: {
    remember?: boolean
    ip?: string
    userAgent?: string
  } = {},
): Promise<SessionTokenBundle> {
  const { drizzleDb } = ensureDb()
  const nowMs = Date.now()
  const { bundle, row } = createSessionTokenBundle(userId, options, nowMs)

  await drizzleDb.insert(authSessions).values(row)

  return bundle
}

/** 先在内存中生成令牌对，让普通登录与刷新轮换共用同一套 TTL 和落库字段。 */
function createSessionTokenBundle(
  userId: string,
  options: { remember?: boolean, ip?: string, userAgent?: string },
  nowMs: number,
) {
  const now = toIsoFromMs(nowMs)
  const accessExpiresInMs = ACCESS_TOKEN_TTL_MS
  const refreshExpiresInMs = options.remember ? REFRESH_TOKEN_REMEMBER_TTL_MS : REFRESH_TOKEN_TTL_MS
  const accessExpiresAt = toIsoFromMs(nowMs + accessExpiresInMs)
  const refreshExpiresAt = toIsoFromMs(nowMs + refreshExpiresInMs)
  const accessToken = generateSessionToken('atk')
  const refreshToken = generateSessionToken('rtk')

  return {
    bundle: {
      accessToken,
      refreshToken,
      accessExpiresAt,
      refreshExpiresAt,
      accessExpiresInSec: Math.floor(accessExpiresInMs / 1000),
      refreshExpiresInSec: Math.floor(refreshExpiresInMs / 1000),
    },
    row: {
      token: randomUUID(),
      tokenHash: hashSessionToken(accessToken),
      refreshTokenHash: hashSessionToken(refreshToken),
      userId,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: accessExpiresAt,
      refreshExpiresAt,
      rotatedAt: null,
      lastSeenIp: options.ip ?? null,
      userAgent: options.userAgent ?? null,
      revokedAt: null,
    },
  }
}

export async function revokeSession(token: string) {
  const { drizzleDb } = ensureDb()
  const tokenHash = hashSessionToken(token)
  await drizzleDb
    .update(authSessions)
    .set({
      revokedAt: nowIso(),
    })
    .where(
      and(
        or(
          eq(authSessions.tokenHash, tokenHash),
          eq(authSessions.refreshTokenHash, tokenHash),
        ),
        isNull(authSessions.revokedAt),
      ),
    )
}

export async function revokeSessionsByUserId(userId: string) {
  const { drizzleDb } = ensureDb()
  await drizzleDb
    .update(authSessions)
    .set({
      revokedAt: nowIso(),
    })
    .where(
      and(
        eq(authSessions.userId, userId),
        isNull(authSessions.revokedAt),
      ),
    )
}

/**
 * 清理已经不可能再被使用的会话记录。
 *
 * 为什么需要：`auth_sessions` 里没有任何回收机制——每登录一次就多一行，长期运行只增不减。
 * 会话数少时无所谓，但**游客登录会把"一次登录"的成本降到一次点击**，
 * 公开预览站的这张表会天天长；而它的行里带着 user_agent 与 last_seen_ip，属于能不存就不存的东西。
 *
 * 判据是"两张令牌都不可能再生效"：access 只是刷新令牌的短命衍生物，
 * 所以只要 refresh 过期（或整条早已被吊销）就可以删。
 * 用启动时 + 每日各一次的频率调用即可，它不是热路径。
 */
export async function deleteExpiredAuthSessions(now = new Date()): Promise<void> {
  const { drizzleDb } = ensureDb()
  const nowIsoString = toIsoFromMs(now.getTime())
  await drizzleDb.delete(authSessions).where(
    or(
      and(
        isNotNull(authSessions.refreshExpiresAt),
        lt(authSessions.refreshExpiresAt, nowIsoString),
      ),
      and(
        isNotNull(authSessions.revokedAt),
        lt(authSessions.revokedAt, nowIsoString),
      ),
    ),
  )
}

/**
 * 清理缺少 token_hash 的历史遗留明文会话行。
 * 鉴权已彻底禁止按主键 token 列直接登录；启动时清掉旧行可避免数据库快照或磁盘中残留明文凭证。
 */
export async function purgeLegacyPlaintextAuthSessions(): Promise<void> {
  const { drizzleDb } = ensureDb()
  await drizzleDb.delete(authSessions).where(isNull(authSessions.tokenHash))
}

export async function findUserByToken(token: string): Promise<DbUserRow | undefined> {
  const { drizzleDb } = ensureDb()
  const tokenHash = hashSessionToken(token)
  const now = nowIso()
  const result = await drizzleDb
    .select({
      sessionToken: authSessions.token,
      expiresAt: authSessions.expiresAt,
      id: users.id,
      account: users.account,
      password_hash: users.passwordHash,
      email: users.email,
      avatar: users.avatar,
      status: users.status,
      must_change_password: users.mustChangePassword,
      updated_at: users.updatedAt,
    })
    .from(authSessions)
    .innerJoin(users, eq(authSessions.userId, users.id))
    .where(
      and(
        eq(authSessions.tokenHash, tokenHash),
        isNull(authSessions.revokedAt),
        eq(users.status, 1),
      ),
    )
    .limit(1)
  const row = result[0]
  if (!row) {
    return undefined
  }
  if (isExpiredAt(row.expiresAt)) {
    // access token 过期后应允许客户端使用 refresh token 续期，
    // 这里不能直接撤销整条会话记录（否则会连带使 refresh token 失效）。
    return undefined
  }
  await drizzleDb
    .update(authSessions)
    .set({
      lastSeenAt: now,
    })
    .where(eq(authSessions.token, row.sessionToken))
  return {
    id: row.id,
    account: row.account,
    password_hash: row.password_hash,
    email: row.email,
    avatar: row.avatar,
    status: row.status,
    must_change_password: row.must_change_password,
    updated_at: row.updated_at,
  }
}

export async function rotateSessionByRefreshToken(
  refreshToken: string,
  options: {
    ip?: string
    userAgent?: string
  } = {},
): Promise<{ user: Pick<DbUserRow, 'id' | 'account' | 'email' | 'avatar' | 'must_change_password'>, tokens: SessionTokenBundle } | undefined> {
  const { sqliteDb } = ensureDb()
  const nowMs = Date.now()
  const now = toIsoFromMs(nowMs)
  const refreshTokenHash = hashSessionToken(refreshToken)
  /**
   * 刷新令牌是单次凭证：查、占用、签发后继会话必须原子完成。
   * 这里直接用同步 SQLite 事务，避免异步 Drizzle 代理在 BEGIN 与后续语句之间让出事件循环，
   * 也避免两个并发刷新都先读到「未吊销」再各自创建一个后继会话。
   */
  sqliteDb.exec('BEGIN IMMEDIATE')
  try {
    const row = sqliteDb.prepare(`
      SELECT s.token AS session_token, s.refresh_expires_at, s.created_at,
        u.id AS user_id, u.account, u.email, u.avatar, u.must_change_password
      FROM auth_sessions s
      INNER JOIN users u ON u.id = s.user_id
      WHERE s.refresh_token_hash = ? AND s.revoked_at IS NULL AND u.status = 1
      LIMIT 1
    `).get(refreshTokenHash) as {
      session_token: string
      refresh_expires_at: string | null
      created_at: string
      user_id: string
      account: string
      email: string
      avatar: string
      must_change_password: number
    } | undefined

    if (!row) {
      sqliteDb.exec('COMMIT')
      return undefined
    }
    if (isExpiredAt(row.refresh_expires_at, nowMs)) {
      sqliteDb.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE token = ? AND revoked_at IS NULL')
        .run(now, row.session_token)
      sqliteDb.exec('COMMIT')
      return undefined
    }

    const claimed = sqliteDb.prepare(`
      UPDATE auth_sessions SET revoked_at = ?, rotated_at = ?
      WHERE token = ? AND revoked_at IS NULL
    `).run(now, now, row.session_token)
    if (Number(claimed.changes) !== 1) {
      sqliteDb.exec('COMMIT')
      return undefined
    }

    const createdAtMs = Date.parse(row.created_at)
    const refreshExpiresAtMs = row.refresh_expires_at ? Date.parse(row.refresh_expires_at) : Number.NaN
    const remember = !Number.isNaN(createdAtMs)
      && !Number.isNaN(refreshExpiresAtMs)
      && refreshExpiresAtMs - createdAtMs > REFRESH_TOKEN_TTL_MS
    const { bundle: tokens, row: next } = createSessionTokenBundle(row.user_id, {
      remember,
      ip: options.ip,
      userAgent: options.userAgent,
    }, nowMs)

    sqliteDb.prepare(`
      INSERT INTO auth_sessions (
        token, token_hash, refresh_token_hash, user_id, created_at, last_seen_at,
        expires_at, refresh_expires_at, rotated_at, last_seen_ip, user_agent, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      next.token, next.tokenHash, next.refreshTokenHash, next.userId, next.createdAt, next.lastSeenAt,
      next.expiresAt, next.refreshExpiresAt, next.rotatedAt, next.lastSeenIp, next.userAgent, next.revokedAt,
    )
    sqliteDb.exec('COMMIT')
    return {
      user: {
        id: row.user_id,
        account: row.account,
        email: row.email,
        avatar: row.avatar,
        must_change_password: row.must_change_password,
      },
      tokens,
    }
  }
  catch (error) {
    sqliteDb.exec('ROLLBACK')
    throw error
  }
}

export async function findPermissionsByUserId(userId: string): Promise<string[]> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select({
      permission: userPermissions.permission,
    })
    .from(userPermissions)
    .where(eq(userPermissions.userId, userId))
    .orderBy(asc(userPermissions.permission))
  return rows.map(row => row.permission)
}

export async function updateUserPassword(
  userId: string,
  newPassword: string,
  options: { keepSessions?: boolean } = {},
) {
  const { drizzleDb } = ensureDb()
  const now = nowIso()
  await drizzleDb
    .update(users)
    .set({
      passwordHash: hashPassword(newPassword),
      mustChangePassword: 0,
      updatedAt: now,
    })
    .where(eq(users.id, userId))

  if (!options.keepSessions) {
    await revokeSessionsByUserId(userId)
  }

  const state = await getAuthForcePasswordChangeState()
  if (state?.pending) {
    await saveAuthForcePasswordChangeState({
      pending: false,
      completed: true,
    })
  }
}

export async function getSystemNetworkConfig(): Promise<DbSystemNetworkConfig | undefined> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select({
      value: systemSettings.value,
    })
    .from(systemSettings)
    .where(eq(systemSettings.key, 'network.config'))
    .limit(1)

  const row = rows[0]
  if (!row?.value) {
    return undefined
  }
  return JSON.parse(row.value) as DbSystemNetworkConfig
}

export async function saveSystemNetworkConfig(config: DbSystemNetworkConfig) {
  const { drizzleDb } = ensureDb()
  const now = nowIso()
  await drizzleDb
    .insert(systemSettings)
    .values({
      key: 'network.config',
      value: JSON.stringify(config),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: systemSettings.key,
      set: {
        value: JSON.stringify(config),
        updatedAt: now,
      },
    })
}

/** 面板端口出厂默认；与 server/src/modules/system/defaults.ts 保持一致（生产 compose 发布端口默认 9527） */
const DEFAULT_PANEL_PORT = 9527

function normalizePanelSettings(raw: unknown): DbSystemPanelSettings {
  if (!raw || typeof raw !== 'object') {
    return {
      panelPort: DEFAULT_PANEL_PORT,
      theme: 'system',
      autoUpdate: true,
      checkUpdateBeforeStart: false,
      updateCheckIntervalHours: 3,
      updateSource: 'auto',
    }
  }
  const value = raw as Partial<DbSystemPanelSettings>
  const panelPort = Number.isInteger(value.panelPort) ? value.panelPort as number : DEFAULT_PANEL_PORT
  const theme = value.theme === 'light' || value.theme === 'dark' || value.theme === 'system'
    ? value.theme
    : 'system'
  return {
    panelPort: panelPort > 0 && panelPort <= 65535 ? panelPort : DEFAULT_PANEL_PORT,
    theme,
    autoUpdate: typeof value.autoUpdate === 'boolean' ? value.autoUpdate : true,
    checkUpdateBeforeStart: typeof value.checkUpdateBeforeStart === 'boolean'
      ? value.checkUpdateBeforeStart
      : false,
    updateCheckIntervalHours: Number.isFinite(value.updateCheckIntervalHours)
      && (value.updateCheckIntervalHours as number) > 0
      ? Math.min(168, Math.max(1, Math.trunc(value.updateCheckIntervalHours as number)))
      : 1,
    updateSource: value.updateSource === 'offline' || value.updateSource === 'pull'
      ? value.updateSource
      : 'auto',
  }
}

function normalizeSteamcmdConfig(raw: unknown): DbSystemSteamcmdConfig {
  const defaultConfig: DbSystemSteamcmdConfig = {
    steamcmdPath: process.platform === 'win32' ? 'steamcmd.exe' : 'steamcmd',
    installRoot: process.platform === 'win32'
      ? path.resolve(process.cwd(), 'data', 'instances')
      : '/var/lib/bubblesharkpanel/instances',
  }
  if (!raw || typeof raw !== 'object') {
    return defaultConfig
  }
  const value = raw as Partial<DbSystemSteamcmdConfig>
  const steamcmdPath = value.steamcmdPath?.trim() || defaultConfig.steamcmdPath
  const installRoot = value.installRoot?.trim() || defaultConfig.installRoot
  return {
    steamcmdPath,
    installRoot,
  }
}

export async function getSystemPanelSettings(): Promise<DbSystemPanelSettings | undefined> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select({
      value: systemSettings.value,
    })
    .from(systemSettings)
    .where(eq(systemSettings.key, 'panel.settings'))
    .limit(1)

  const row = rows[0]
  if (!row?.value) {
    return undefined
  }
  return normalizePanelSettings(JSON.parse(row.value))
}

export async function saveSystemPanelSettings(settings: DbSystemPanelSettings) {
  const { drizzleDb } = ensureDb()
  const now = nowIso()
  await drizzleDb
    .insert(systemSettings)
    .values({
      key: 'panel.settings',
      value: JSON.stringify(settings),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: systemSettings.key,
      set: {
        value: JSON.stringify(settings),
        updatedAt: now,
      },
    })
}

export async function getSystemSteamcmdConfig(): Promise<DbSystemSteamcmdConfig | undefined> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select({
      value: systemSettings.value,
    })
    .from(systemSettings)
    .where(eq(systemSettings.key, 'steamcmd.config'))
    .limit(1)
  const row = rows[0]
  if (!row?.value) {
    return undefined
  }
  return normalizeSteamcmdConfig(JSON.parse(row.value))
}

export async function saveSystemSteamcmdConfig(config: DbSystemSteamcmdConfig) {
  const { drizzleDb } = ensureDb()
  const now = nowIso()
  const normalized = normalizeSteamcmdConfig(config)
  await drizzleDb
    .insert(systemSettings)
    .values({
      key: 'steamcmd.config',
      value: JSON.stringify(normalized),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: systemSettings.key,
      set: {
        value: JSON.stringify(normalized),
        updatedAt: now,
      },
    })
}

function normalizeNodeUsage(value: number | undefined) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0
  }
  return Math.max(0, Math.min(100, Number(value.toFixed(2))))
}

export async function saveServerNode(input: SaveServerNodeInput): Promise<DbServerNode> {
  const { drizzleDb } = ensureDb()
  const now = nowIso()
  const payload: DbServerNode = {
    id: input.id,
    name: input.name,
    host: input.host,
    sshPort: Number.isInteger(input.sshPort) ? input.sshPort as number : 22,
    status: input.status ?? 'offline',
    cpuUsage: normalizeNodeUsage(input.cpuUsage),
    memoryUsage: normalizeNodeUsage(input.memoryUsage),
    diskUsage: normalizeNodeUsage(input.diskUsage),
    lastHeartbeatAt: input.lastHeartbeatAt ?? null,
    createdAt: now,
    updatedAt: now,
  }
  await drizzleDb
    .insert(serverNodes)
    .values(payload)
    .onConflictDoUpdate({
      target: serverNodes.id,
      set: {
        name: payload.name,
        host: payload.host,
        sshPort: payload.sshPort,
        status: payload.status,
        cpuUsage: payload.cpuUsage,
        memoryUsage: payload.memoryUsage,
        diskUsage: payload.diskUsage,
        lastHeartbeatAt: payload.lastHeartbeatAt,
        updatedAt: now,
      },
    })
  const current = await getServerNodeById(input.id)
  if (!current) {
    throw new Error(`server node upsert failed: ${input.id}`)
  }
  return current
}

export async function getServerNodeById(id: string): Promise<DbServerNode | undefined> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select({
      id: serverNodes.id,
      name: serverNodes.name,
      host: serverNodes.host,
      sshPort: serverNodes.sshPort,
      status: serverNodes.status,
      cpuUsage: serverNodes.cpuUsage,
      memoryUsage: serverNodes.memoryUsage,
      diskUsage: serverNodes.diskUsage,
      lastHeartbeatAt: serverNodes.lastHeartbeatAt,
      createdAt: serverNodes.createdAt,
      updatedAt: serverNodes.updatedAt,
    })
    .from(serverNodes)
    .where(eq(serverNodes.id, id))
    .limit(1)
  const row = rows[0]
  if (!row) {
    return undefined
  }
  return {
    ...row,
    status: row.status === 'online' ? 'online' : 'offline',
    cpuUsage: Number(row.cpuUsage),
    memoryUsage: Number(row.memoryUsage),
    diskUsage: Number(row.diskUsage),
  }
}

export async function listServerNodes(): Promise<DbServerNode[]> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select({
      id: serverNodes.id,
      name: serverNodes.name,
      host: serverNodes.host,
      sshPort: serverNodes.sshPort,
      status: serverNodes.status,
      cpuUsage: serverNodes.cpuUsage,
      memoryUsage: serverNodes.memoryUsage,
      diskUsage: serverNodes.diskUsage,
      lastHeartbeatAt: serverNodes.lastHeartbeatAt,
      createdAt: serverNodes.createdAt,
      updatedAt: serverNodes.updatedAt,
    })
    .from(serverNodes)
    .orderBy(asc(serverNodes.createdAt))
  return rows.map(row => ({
    ...row,
    status: row.status === 'online' ? 'online' : 'offline',
    cpuUsage: Number(row.cpuUsage),
    memoryUsage: Number(row.memoryUsage),
    diskUsage: Number(row.diskUsage),
  }))
}
export interface DbDesktopNetworkConfig {
  lanAccessEnabled: boolean
  port: number
  hasCustomPassword: boolean
}

export async function getSystemDesktopNetworkConfig(): Promise<DbDesktopNetworkConfig | undefined> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select({
      value: systemSettings.value,
    })
    .from(systemSettings)
    .where(eq(systemSettings.key, 'desktop.network'))
    .limit(1)

  const row = rows[0]
  if (!row?.value) {
    return undefined
  }
  const parsed = JSON.parse(row.value) as Partial<DbDesktopNetworkConfig>
  const port = Number.isInteger(parsed.port) && (parsed.port as number) > 0 && (parsed.port as number) <= 65535
    ? parsed.port as number
    : 8888
  return {
    lanAccessEnabled: parsed.lanAccessEnabled === true,
    port,
    hasCustomPassword: parsed.hasCustomPassword === true,
  }
}

export async function saveSystemDesktopNetworkConfig(config: DbDesktopNetworkConfig) {
  const { drizzleDb } = ensureDb()
  const now = nowIso()
  await drizzleDb
    .insert(systemSettings)
    .values({
      key: 'desktop.network',
      value: JSON.stringify(config),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: systemSettings.key,
      set: {
        value: JSON.stringify(config),
        updatedAt: now,
      },
    })
}

export type { InstanceResourceConfig, InstanceStartupSnapshot } from '../../../../shared/contracts/instance-resources'
