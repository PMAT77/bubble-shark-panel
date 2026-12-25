import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import { eq } from 'drizzle-orm'
import { closeDatabase, ensureDb, initDatabase, nowIso } from '../../shared/db/connection'
import { createSession, createApiTokenRecord, addUserInstanceGrants } from '../../shared/db/index'
import { gameInstances, roles, userPermissions, userRoles, users } from '../../shared/db/schema/index'
import { registerTunnelRoutes } from './tunnel-routes'

const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle')
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-tunnel-routes-'))
const dbPath = path.join(tempDir, 'panel.sqlite')
const prevPluginsRoot = process.env.BSP_PLUGINS_ROOT
const prevDataRoot = process.env.BSP_DATA_ROOT

let app = Fastify({ logger: false })
let adminToken = ''
let guestToken = ''
let noPermToken = ''
let patToken = ''
let ownedInstanceId = 'tunnel-inst-owned'
let hiddenInstanceId = 'tunnel-inst-hidden'

before(async () => {
  process.env.BSP_PLUGINS_ROOT = path.join(tempDir, 'plugins')
  process.env.BSP_DATA_ROOT = path.join(tempDir, 'data')
  fs.mkdirSync(process.env.BSP_PLUGINS_ROOT, { recursive: true })
  fs.mkdirSync(process.env.BSP_DATA_ROOT, { recursive: true })

  await initDatabase(dbPath, migrationsFolder, {
    seedDevelopmentUsers: true,
    guestAccount: { enabled: true, account: 'guest' },
  })
  const { drizzleDb } = ensureDb()
  const now = nowIso()

  await drizzleDb.insert(gameInstances).values([
    {
      id: ownedInstanceId,
      nodeId: 'local-node',
      name: '饥荒测试服',
      gameCode: 'dst',
      status: 'stopped',
      gamePort: 10999,
      updateAvailable: 0,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: hiddenInstanceId,
      nodeId: 'local-node',
      name: '未授权实例',
      gameCode: 'dst',
      status: 'stopped',
      gamePort: 11005,
      updateAvailable: 0,
      createdAt: now,
      updatedAt: now,
    },
  ])

  const admin = (await drizzleDb.select().from(users).where(eq(users.account, 'superadmin')))[0]!
  await addUserInstanceGrants(admin.id, [ownedInstanceId], null)
  adminToken = `sess-admin-${randomUUID()}`
  await createSession(adminToken, admin.id)

  const patCreated = await createApiTokenRecord({
    userId: admin.id,
    name: 'tunnel-test-pat',
    mcpProfile: 'safe-ops',
    scopes: ['tunnel:read', 'tunnel:manage'],
    instanceScope: 'all',
    instanceIds: [],
  })
  patToken = patCreated.rawToken

  const guest = (await drizzleDb.select().from(users).where(eq(users.account, 'guest')))[0]!
  guestToken = `sess-guest-${randomUUID()}`
  await createSession(guestToken, guest.id)

  const limitedUserId = randomUUID()
  await drizzleDb.insert(users).values({
    id: limitedUserId,
    account: 'limited-tunnel',
    passwordHash: 'unused',
    email: 'limited@example.com',
    avatar: '',
    status: 1,
    mustChangePassword: 0,
    createdAt: now,
    updatedAt: now,
  })
  const guestRole = (await drizzleDb.select().from(roles).where(eq(roles.key, 'guest')))[0]!
  await drizzleDb.insert(userRoles).values({ userId: limitedUserId, roleId: guestRole.id, createdAt: now })
  await drizzleDb.insert(userPermissions).values({ userId: limitedUserId, permission: 'tunnel:read', createdAt: now })
  noPermToken = `sess-limited-${randomUUID()}`
  await createSession(noPermToken, limitedUserId)

  app = Fastify({ logger: false })
  registerTunnelRoutes(app, () => null)
  await app.ready()
})

after(async () => {
  await app.close()
  closeDatabase()
  if (prevPluginsRoot === undefined) delete process.env.BSP_PLUGINS_ROOT
  else process.env.BSP_PLUGINS_ROOT = prevPluginsRoot
  if (prevDataRoot === undefined) delete process.env.BSP_DATA_ROOT
  else process.env.BSP_DATA_ROOT = prevDataRoot
  fs.rmSync(tempDir, { recursive: true, force: true })
})

describe('tunnel routes auth & contract', () => {
  it('未登录访问 /api/v1/tunnel/status 返回 401', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/tunnel/status' })
    assert.equal(res.statusCode, 401)
  })

  it('游客无 tunnel:read 访问 /api/v1/tunnel/status 返回 403', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/tunnel/status',
      headers: { authorization: `Bearer ${guestToken}` },
    })
    assert.equal(res.statusCode, 403)
  })

  it('管理员在未安装插件时查询 /status 优雅降级返回 pluginEnabled=false', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/tunnel/status',
      headers: { authorization: `Bearer ${adminToken}` },
    })
    assert.equal(res.statusCode, 200)
    const json = res.json() as { ok: boolean, data: { pluginEnabled: boolean, running: boolean, asset: { profileId: string } } }
    assert.equal(json.ok, true)
    assert.equal(json.data.pluginEnabled, false)
    assert.equal(json.data.running, false)
    assert.equal(json.data.asset.profileId, 'easytier')
  })

  it('写操作拒绝无 tunnel:manage 权限的会话及 PAT', async () => {
    const limitedRes = await app.inject({
      method: 'POST',
      url: '/api/v1/tunnel/host/start',
      headers: { authorization: `Bearer ${noPermToken}` },
      payload: {},
    })
    assert.equal(limitedRes.statusCode, 403)

    const patRes = await app.inject({
      method: 'POST',
      url: '/api/v1/tunnel/host/start',
      headers: { authorization: `Bearer ${patToken}` },
      payload: {},
    })
    assert.equal(patRes.statusCode, 403)
  })

  it('/instances/:instanceId 执行实例级授权隔离', async () => {
    const okRes = await app.inject({
      method: 'GET',
      url: `/api/v1/tunnel/instances/${ownedInstanceId}`,
      headers: { authorization: `Bearer ${adminToken}` },
    })
    assert.equal(okRes.statusCode, 200)
    const okJson = okRes.json() as { data: { instanceId: string, endpoints: Array<{ port: number }> } }
    assert.equal(okJson.data.instanceId, ownedInstanceId)
    assert.ok(okJson.data.endpoints.some(ep => ep.port === 10999))

    const deniedRes = await app.inject({
      method: 'GET',
      url: `/api/v1/tunnel/instances/${hiddenInstanceId}`,
      headers: { authorization: `Bearer ${adminToken}` },
    })
    assert.equal(deniedRes.statusCode, 403)
  })

  it('导入篡改压缩包被 SHA-256 拒绝（HTTP 400）', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tunnel/assets/import',
      headers: {
        authorization: `Bearer ${adminToken}`,
        'content-type': 'application/x-bsp-tunnel-asset',
      },
      payload: Buffer.from('tampered-zip-payload'),
    })
    assert.equal(res.statusCode, 400)
    const json = res.json() as { ok: boolean, error: string }
    assert.equal(json.ok, false)
    assert.match(json.error, /SHA-256/)
  })
})
