import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import { ALL_PERMISSIONS, GUEST_ROLE_PERMISSIONS } from '../../../../shared/constants/permissions'
import { deleteBackupById, listBackupsSummary, openBackupReadStream } from '../../domain/panel-capabilities/backups'
import {
  closeDatabase,
  createApiTokenRecord,
  createBackupRecord,
  createGameInstance,
  createSessionTokens,
  findUserByToken,
  initDatabase,
  newBackupId,
  revokeSession,
} from '../../shared/db/index'
import { ensureDb, hashPassword, nowIso } from '../../shared/db/connection'
import {
  authSessions,
  instanceGrants,
  rolePermissions,
  roles,
  systemSettings,
  userPermissions,
  userRoles,
  users,
} from '../../shared/db/schema/index'
import { backfillBackupDownloadPermission } from '../../shared/db/rbac-migration'
import { registerAuthModule } from '../auth/index'
import { registerScheduleModule } from '../schedule/index'
import { registerDatabaseBackupRoutes } from '../system/db-backup-routes'
import { DB_BACKUP_INSTANCE_ID } from '../system/db-snapshot-service'
import { verifyPanelDatabaseFile } from '../system/db-snapshot-verify'
import { registerBackupModule } from './index'

const TEST_PASSWORD = 'Sec-Test#2026'
const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle')

let tempRoot = ''
let dbFilePath = ''
let backupsRoot = ''
let previousBackupsRoot: string | undefined
let app: FastifyInstance

let adminToken = ''
let adminPat = ''
let guestToken = ''
let readonlyToken = ''
let scopedOpsToken = ''
let instanceAId = ''
let instanceBId = ''
let instanceABackupId = ''
let instanceBBackupId = ''
let dbBackupId = ''
let dbScheduleTaskId = ''

async function createAccountWithPermissions(input: {
  account: string
  roleId?: string
  permissions: readonly string[]
  grantedInstanceIds?: readonly string[]
}): Promise<{ userId: string, accessToken: string }> {
  const { drizzleDb } = ensureDb()
  const userId = randomUUID()
  const now = nowIso()
  await drizzleDb.insert(users).values({
    id: userId,
    account: input.account,
    passwordHash: hashPassword(TEST_PASSWORD),
    email: `${input.account}@local`,
    avatar: '',
    status: 1,
    mustChangePassword: 0,
    createdAt: now,
    updatedAt: now,
  })
  if (input.roleId) {
    await drizzleDb.insert(userRoles).values({ userId, roleId: input.roleId, createdAt: now })
  }
  if (input.permissions.length > 0) {
    await drizzleDb.insert(userPermissions).values(
      input.permissions.map(permission => ({ userId, permission, createdAt: now })),
    )
  }
  for (const instanceId of input.grantedInstanceIds ?? []) {
    await drizzleDb.insert(instanceGrants).values({
      userId,
      instanceId,
      grantedBy: null,
      createdAt: now,
    })
  }
  const bundle = await createSessionTokens(userId)
  return { userId, accessToken: bundle.accessToken }
}

describe('安全边界：备份权限范围、面板数据库快照隔离与会话令牌校验', () => {
  before(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-backup-sec-'))
    dbFilePath = path.join(tempRoot, 'panel.sqlite')
    backupsRoot = path.join(tempRoot, 'backups')
    fs.mkdirSync(backupsRoot, { recursive: true })
    previousBackupsRoot = process.env.BSP_BACKUPS_ROOT
    process.env.BSP_BACKUPS_ROOT = backupsRoot

    await initDatabase(dbFilePath, migrationsFolder)

    app = Fastify({ logger: false })
    registerAuthModule(app)
    registerBackupModule(app)
    registerDatabaseBackupRoutes(app)
    registerScheduleModule(app)
    await app.ready()

    const { drizzleDb } = ensureDb()
    const adminRole = (await drizzleDb.select().from(roles).where(eq(roles.key, 'system-admin')))[0]!
    const guestRole = (await drizzleDb.select().from(roles).where(eq(roles.key, 'guest')))[0]!

    instanceAId = `inst-a-${randomUUID().slice(0, 8)}`
    instanceBId = `inst-b-${randomUUID().slice(0, 8)}`
    await createGameInstance({
      id: instanceAId,
      nodeId: 'local-node',
      name: '测试服 A',
      gameCode: '343050',
      installPath: path.join(tempRoot, 'inst-a'),
    })
    await createGameInstance({
      id: instanceBId,
      nodeId: 'local-node',
      name: '测试服 B',
      gameCode: '343050',
      installPath: path.join(tempRoot, 'inst-b'),
    })

    const admin = await createAccountWithPermissions({
      account: `sec-admin-${randomUUID().slice(0, 6)}`,
      roleId: adminRole.id,
      permissions: ALL_PERMISSIONS,
      grantedInstanceIds: [instanceAId, instanceBId],
    })
    adminToken = admin.accessToken

    const pat = await createApiTokenRecord({
      userId: admin.userId,
      name: 'admin-pat',
      mcpProfile: 'safe-ops',
      scopes: [...ALL_PERMISSIONS],
      instanceScope: 'all',
      instanceIds: [],
    })
    adminPat = pat.rawToken

    const guest = await createAccountWithPermissions({
      account: `sec-guest-${randomUUID().slice(0, 6)}`,
      roleId: guestRole.id,
      permissions: GUEST_ROLE_PERMISSIONS,
      grantedInstanceIds: [instanceAId, instanceBId],
    })
    guestToken = guest.accessToken

    const readonlyUser = await createAccountWithPermissions({
      account: `sec-ro-${randomUUID().slice(0, 6)}`,
      permissions: ['backup:read', 'schedule:read', 'instance:read'],
      grantedInstanceIds: [instanceAId],
    })
    readonlyToken = readonlyUser.accessToken

    // 仅负责测试服 A 的副管理：有完整实例备份与计划任务权限，但无 settings:write
    const scopedOps = await createAccountWithPermissions({
      account: `sec-ops-${randomUUID().slice(0, 6)}`,
      permissions: [
        'instance:read',
        'backup:read',
        'backup:download',
        'backup:create',
        'backup:delete',
        'backup:restore',
        'backup:import',
        'schedule:read',
        'schedule:write',
      ],
      grantedInstanceIds: [instanceAId],
    })
    scopedOpsToken = scopedOps.accessToken

    const fileA = path.join(backupsRoot, `${instanceAId}-manual.tar.gz`)
    const fileB = path.join(backupsRoot, `${instanceBId}-manual.tar.gz`)
    fs.writeFileSync(fileA, 'archive-a')
    fs.writeFileSync(fileB, 'archive-b')
    instanceABackupId = newBackupId()
    instanceBBackupId = newBackupId()
    await createBackupRecord({
      id: instanceABackupId,
      instanceId: instanceAId,
      filePath: fileA,
      sizeBytes: 9,
      note: 'A',
      kind: 'manual',
      status: 'completed',
      createdBy: 'admin',
    })
    await createBackupRecord({
      id: instanceBBackupId,
      instanceId: instanceBId,
      filePath: fileB,
      sizeBytes: 9,
      note: 'B',
      kind: 'manual',
      status: 'completed',
      createdBy: 'admin',
    })
  })

  after(async () => {
    await app.close()
    closeDatabase()
    if (previousBackupsRoot === undefined) {
      delete process.env.BSP_BACKUPS_ROOT
    }
    else {
      process.env.BSP_BACKUPS_ROOT = previousBackupsRoot
    }
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('auth_sessions.token 主键 UUID 不可直接用于登录认证或吊销会话', async () => {
    const { drizzleDb } = ensureDb()
    const adminUser = await findUserByToken(adminToken)
    assert.ok(adminUser, '真实 accessToken 必须正常认证')

    const rows = await drizzleDb
      .select()
      .from(authSessions)
      .where(eq(authSessions.userId, adminUser.id))
    assert.ok(rows.length > 0)
    const primaryKeyUuid = rows[0]!.token
    assert.notEqual(primaryKeyUuid, adminToken)

    // 关键断言：数据库主键列原文绝不能通过认证
    assert.equal(await findUserByToken(primaryKeyUuid), undefined)

    // 用主键 UUID 调 revokeSession 也不得吊销真实会话
    await revokeSession(primaryKeyUuid)
    assert.ok(await findUserByToken(adminToken), '用主键 UUID 不得影响真实会话')
  })

  it('面板数据库快照脱敏：导出副本不含 auth_sessions 且仍通过完整性校验', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/app/system/db/backup',
      headers: { token: adminToken },
    })
    const body = JSON.parse(res.body) as { status: number, data?: { backupId?: string }, error?: string }
    assert.equal(body.status, 1, body.error)
    assert.ok(body.data?.backupId)
    dbBackupId = body.data.backupId

    const dbDir = path.join(backupsRoot, 'db')
    const files = fs.readdirSync(dbDir).filter(name => name.endsWith('.sqlite'))
    assert.equal(files.length, 1)
    const snapshotPath = path.join(dbDir, files[0]!)

    const verify = verifyPanelDatabaseFile(snapshotPath, migrationsFolder)
    assert.equal(verify.ok, true, verify.message)

    const snapshotDb = new DatabaseSync(snapshotPath, { readOnly: true })
    try {
      const countRow = snapshotDb.prepare('SELECT COUNT(*) AS cnt FROM auth_sessions').get() as { cnt: number }
      assert.equal(countRow.cnt, 0, '数据库快照副本中不得保留任何 auth_sessions 记录')
    }
    finally {
      snapshotDb.close()
    }
  })

  it('游客、只读角色、单实例运维与 PAT 均无法列出、创建、下载、导入、删除或恢复面板数据库快照', async () => {
    assert.ok(dbBackupId)

    for (const [label, token] of [
      ['游客', guestToken],
      ['只读角色', readonlyToken],
      ['单实例运维', scopedOpsToken],
      ['管理员 PAT', adminPat],
    ] as const) {
      const listRes = await app.inject({ method: 'GET', url: '/app/system/db/backup', headers: { token } })
      assert.equal(JSON.parse(listRes.body).error !== '', true, `${label} 不得列出面板数据库快照`)

      const createRes = await app.inject({ method: 'POST', url: '/app/system/db/backup', headers: { token } })
      assert.equal(JSON.parse(createRes.body).error !== '', true, `${label} 不得创建面板数据库快照`)

      const dlRes = await app.inject({
        method: 'POST',
        url: '/app/instance/backup/download',
        headers: { token },
        payload: { backupId: dbBackupId },
      })
      assert.equal(dlRes.statusCode, 403, `${label} 下载 panel-db 必须返回 403`)

      const delRes = await app.inject({
        method: 'POST',
        url: '/app/instance/backup/delete',
        headers: { token },
        payload: { backupId: dbBackupId },
      })
      assert.equal(JSON.parse(delRes.body).code, 'AUTH_FORBIDDEN', `${label} 删除 panel-db 必须被拒绝`)

      const restoreSystemRes = await app.inject({
        method: 'POST',
        url: '/app/system/db/backup/restore',
        headers: { token },
        payload: { backupId: dbBackupId, confirmText: '恢复面板数据' },
      })
      assert.equal(JSON.parse(restoreSystemRes.body).error !== '', true, `${label} 不得恢复面板数据库快照`)

      const importRes = await app.inject({
        method: 'POST',
        url: '/app/system/db/backup/import?fileName=test.sqlite',
        headers: { token, 'content-type': 'application/octet-stream' },
        payload: Buffer.from('not-sqlite'),
      })
      assert.equal(importRes.statusCode, 403, `${label} 导入面板快照必须返回 403`)
    }

    // 管理员用会话登录可正常列出与下载面板数据库快照
    const adminList = await app.inject({ method: 'GET', url: '/app/system/db/backup', headers: { token: adminToken } })
    assert.equal(JSON.parse(adminList.body).data.length, 1)

    const adminDl = await app.inject({
      method: 'POST',
      url: '/app/instance/backup/download',
      headers: { token: adminToken },
      payload: { backupId: dbBackupId },
    })
    assert.equal(adminDl.statusCode, 200)

    // 即使管理员也不得通过实例存档恢复接口恢复 panel-db
    const wrongRestore = await app.inject({
      method: 'POST',
      url: '/app/instance/backup/restore',
      headers: { token: adminToken },
      payload: { backupId: dbBackupId },
    })
    assert.equal(JSON.parse(wrongRestore.body).code, 'AUTH_FORBIDDEN')
  })

  it('游客与纯只读角色无法下载实例存档包，且无法凭 404 枚举不存在的 backupId', async () => {
    for (const [label, token] of [['游客', guestToken], ['只读角色', readonlyToken]] as const) {
      const existingRes = await app.inject({
        method: 'POST',
        url: '/app/instance/backup/download',
        headers: { token },
        payload: { backupId: instanceABackupId },
      })
      assert.equal(existingRes.statusCode, 403, `${label} 不得下载实例存档包`)

      const missingRes = await app.inject({
        method: 'POST',
        url: '/app/instance/backup/download',
        headers: { token },
        payload: { backupId: 'non-existent-backup-id' },
      })
      assert.equal(missingRes.statusCode, 403, `${label} 查询不存在 backupId 也必须先返 403 防枚举`)
    }

    // 拥有 backup:download 且被授权实例 A 的副管理可下载 A，不可下载 B
    const opsA = await app.inject({
      method: 'POST',
      url: '/app/instance/backup/download',
      headers: { token: scopedOpsToken },
      payload: { backupId: instanceABackupId },
    })
    assert.equal(opsA.statusCode, 200)

    const opsB = await app.inject({
      method: 'POST',
      url: '/app/instance/backup/download',
      headers: { token: scopedOpsToken },
      payload: { backupId: instanceBBackupId },
    })
    assert.equal(opsB.statusCode, 403)
  })

  it('db_snapshot 计划任务仅对持有 settings:write 的非 PAT 会话可见与可操作', async () => {
    const createDenied = await app.inject({
      method: 'POST',
      url: '/app/schedule/create',
      headers: { token: scopedOpsToken },
      payload: {
        instanceId: DB_BACKUP_INSTANCE_ID,
        kind: 'db_snapshot',
        scheduleType: 'daily',
        scheduleValue: '04:00',
      },
    })
    assert.equal(JSON.parse(createDenied.body).code, 'AUTH_FORBIDDEN')

    const createByAdmin = await app.inject({
      method: 'POST',
      url: '/app/schedule/create',
      headers: { token: adminToken },
      payload: {
        instanceId: DB_BACKUP_INSTANCE_ID,
        kind: 'db_snapshot',
        scheduleType: 'daily',
        scheduleValue: '04:00',
      },
    })
    const createdBody = JSON.parse(createByAdmin.body) as { data?: { taskId?: string } }
    assert.ok(createdBody.data?.taskId)
    dbScheduleTaskId = createdBody.data.taskId

    for (const token of [guestToken, readonlyToken, scopedOpsToken, adminPat]) {
      const listRes = await app.inject({ method: 'POST', url: '/app/schedule/list', headers: { token }, payload: {} })
      const items = (JSON.parse(listRes.body).data ?? []) as Array<{ id: string, instanceId: string }>
      assert.equal(items.some(item => item.instanceId === DB_BACKUP_INSTANCE_ID), false)
    }

    const delDenied = await app.inject({
      method: 'POST',
      url: '/app/schedule/delete',
      headers: { token: scopedOpsToken },
      payload: { taskId: dbScheduleTaskId },
    })
    assert.equal(JSON.parse(delDenied.body).code, 'AUTH_FORBIDDEN')

    const adminList = await app.inject({ method: 'POST', url: '/app/schedule/list', headers: { token: adminToken }, payload: {} })
    const adminItems = (JSON.parse(adminList.body).data ?? []) as Array<{ id: string }>
    assert.equal(adminItems.some(item => item.id === dbScheduleTaskId), true)
  })

  it('插件能力层备份接口强制过滤并拒绝面板数据库快照', async () => {
    const listAll = await listBackupsSummary()
    assert.equal(listAll.some(item => item.instanceId === DB_BACKUP_INSTANCE_ID || item.kind === 'database'), false)
    assert.deepEqual(await listBackupsSummary(DB_BACKUP_INSTANCE_ID), [])

    const opened = await openBackupReadStream(dbBackupId)
    assert.equal(opened.ok, false)

    const deleted = await deleteBackupById(dbBackupId)
    assert.equal(deleted.ok, false)
  })

  it('一次性平滑迁移仅为已有 backup:create 的非游客自定义角色补齐 backup:download', async () => {
    const { drizzleDb } = ensureDb()
    const now = nowIso()
    const customOpsRoleId = randomUUID()
    const customReadRoleId = randomUUID()
    const customOpsUserId = randomUUID()
    const customReadUserId = randomUUID()

    await drizzleDb.insert(roles).values([
      { id: customOpsRoleId, key: null, name: '自定义运维', description: '', kind: 'user', isBuiltin: 0, createdAt: now, updatedAt: now },
      { id: customReadRoleId, key: null, name: '自定义只读', description: '', kind: 'user', isBuiltin: 0, createdAt: now, updatedAt: now },
    ])
    await drizzleDb.insert(rolePermissions).values([
      { roleId: customOpsRoleId, permission: 'backup:read', createdAt: now },
      { roleId: customOpsRoleId, permission: 'backup:create', createdAt: now },
      { roleId: customReadRoleId, permission: 'backup:read', createdAt: now },
    ])
    await drizzleDb.insert(users).values([
      { id: customOpsUserId, account: `mig-ops-${randomUUID().slice(0, 6)}`, passwordHash: hashPassword(TEST_PASSWORD), email: '', avatar: '', status: 1, mustChangePassword: 0, createdAt: now, updatedAt: now },
      { id: customReadUserId, account: `mig-ro-${randomUUID().slice(0, 6)}`, passwordHash: hashPassword(TEST_PASSWORD), email: '', avatar: '', status: 1, mustChangePassword: 0, createdAt: now, updatedAt: now },
    ])
    await drizzleDb.insert(userRoles).values([
      { userId: customOpsUserId, roleId: customOpsRoleId, createdAt: now },
      { userId: customReadUserId, roleId: customReadRoleId, createdAt: now },
    ])
    await drizzleDb.delete(systemSettings).where(eq(systemSettings.key, 'migration.backup_download_backfilled'))

    const updated = await backfillBackupDownloadPermission()
    assert.equal(updated, 1)

    const opsPerms = (await drizzleDb.select().from(userPermissions).where(eq(userPermissions.userId, customOpsUserId))).map(r => r.permission)
    const readPerms = (await drizzleDb.select().from(userPermissions).where(eq(userPermissions.userId, customReadUserId))).map(r => r.permission)
    assert.equal(opsPerms.includes('backup:download'), true)
    assert.equal(readPerms.includes('backup:download'), false)
  })

  it('启动初始化自动清理历史遗留的 token_hash IS NULL 明文会话行', async () => {
    const legacyDbPath = path.join(tempRoot, 'legacy-plaintext.sqlite')
    await initDatabase(legacyDbPath, migrationsFolder)
    const { sqliteDb } = ensureDb()
    const userRow = sqliteDb.prepare('SELECT id FROM users LIMIT 1').get() as { id: string }
    const legacyPlainToken = `legacy_plain_${randomUUID()}`
    const now = nowIso()
    sqliteDb.prepare(`
      INSERT INTO auth_sessions (token, token_hash, refresh_token_hash, user_id, created_at, last_seen_at)
      VALUES (?, NULL, NULL, ?, ?, ?)
    `).run(legacyPlainToken, userRow.id, now, now)
    closeDatabase()

    await initDatabase(legacyDbPath, migrationsFolder)
    assert.equal(await findUserByToken(legacyPlainToken), undefined)
    const remain = ensureDb().sqliteDb.prepare('SELECT COUNT(*) AS cnt FROM auth_sessions WHERE token_hash IS NULL').get() as { cnt: number }
    assert.equal(remain.cnt, 0)

    // 切回主测试库以免影响后续钩子
    await initDatabase(dbFilePath, migrationsFolder)
  })
})
