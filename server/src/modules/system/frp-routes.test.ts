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
import { addUserInstanceGrants, createApiTokenRecord, createSession } from '../../shared/db/index'
import { gameInstances, roles, userPermissions, userRoles, users } from '../../shared/db/schema/index'
import { registerFrpRoutes } from './frp-routes'
import { registerTunnelRoutes } from './tunnel-routes'
import { ensureBundledPluginsInstalled } from '../../plugins/bundled-plugins'
import { createPluginRuntime, type PluginRuntime } from '../../plugins/host'
import { setPluginEnabled } from '../../plugins/registry'

const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle')
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-frp-routes-'))
const dbPath = path.join(tempDir, 'panel.sqlite')
const prevPluginsRoot = process.env.BSP_PLUGINS_ROOT
const prevDataRoot = process.env.BSP_DATA_ROOT

let app = Fastify({ logger: false })
let adminToken = ''
let guestToken = ''
let readOnlyTunnelToken = ''
let patToken = ''
const ownedInstanceId = 'frp-inst-owned'
const hiddenInstanceId = 'frp-inst-hidden'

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
      name: 'FRP 测试服',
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
    name: 'frp-test-pat',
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
    account: 'limited-frp',
    passwordHash: 'unused',
    email: 'limited-frp@example.com',
    avatar: '',
    status: 1,
    mustChangePassword: 0,
    createdAt: now,
    updatedAt: now,
  })
  const guestRole = (await drizzleDb.select().from(roles).where(eq(roles.key, 'guest')))[0]!
  await drizzleDb.insert(userRoles).values({ userId: limitedUserId, roleId: guestRole.id, createdAt: now })
  await drizzleDb.insert(userPermissions).values({ userId: limitedUserId, permission: 'tunnel:read', createdAt: now })
  readOnlyTunnelToken = `sess-limited-${randomUUID()}`
  await createSession(readOnlyTunnelToken, limitedUserId)

  app = Fastify({ logger: false })
  registerTunnelRoutes(app, () => null)
  registerFrpRoutes(app, () => null)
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

describe('frp routes auth, isolation & dual-channel contract', () => {
  it('未登录访问 /api/v1/frp/status 返回 401，游客返回 403', async () => {
    const anon = await app.inject({ method: 'GET', url: '/api/v1/frp/status' })
    assert.equal(anon.statusCode, 401)

    const guest = await app.inject({
      method: 'GET',
      url: '/api/v1/frp/status',
      headers: { authorization: `Bearer ${guestToken}` },
    })
    assert.equal(guest.statusCode, 403)
  })

  it('管理员在未安装插件时查询 /api/v1/frp/status 优雅降级返回 profileId=frpc', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/frp/status',
      headers: { authorization: `Bearer ${adminToken}` },
    })
    assert.equal(res.statusCode, 200)
    const json = res.json() as {
      ok: boolean
      data: { providerId: string, pluginEnabled: boolean, running: boolean, asset: { profileId: string, version: string } }
    }
    assert.equal(json.ok, true)
    assert.equal(json.data.providerId, 'official-frp')
    assert.equal(json.data.pluginEnabled, false)
    assert.equal(json.data.running, false)
    assert.equal(json.data.asset.profileId, 'frpc')
    assert.equal(json.data.asset.version, 'v0.72.1')
  })

  it('写操作与辅助解析拒绝只读会话及 PAT 令牌', async () => {
    for (const url of ['/api/v1/frp/start', '/api/v1/frp/parse-toml', '/api/v1/frp/frps-wizard']) {
      const roRes = await app.inject({
        method: 'POST',
        url,
        headers: { authorization: `Bearer ${readOnlyTunnelToken}` },
        payload: url.endsWith('parse-toml') ? { rawToml: 'serverAddr = "1.2.3.4"' } : {},
      })
      assert.equal(roRes.statusCode, 403, url)

      const patRes = await app.inject({
        method: 'POST',
        url,
        headers: { authorization: `Bearer ${patToken}` },
        payload: url.endsWith('parse-toml') ? { rawToml: 'serverAddr = "1.2.3.4"' } : {},
      })
      assert.equal(patRes.statusCode, 403, `${url} PAT`)
    }
  })

  it('PUT /api/v1/frp/proxies 阻止映射未授权实例', async () => {
    const denied = await app.inject({
      method: 'PUT',
      url: '/api/v1/frp/proxies',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        proxies: [{
          instanceId: hiddenInstanceId,
          portId: 'dst:master:game',
          protocol: 'udp',
          localPort: 11005,
          remotePort: 11005,
          enabled: true,
        }],
      },
    })
    assert.equal(denied.statusCode, 403)
  })

  it('导入篡改 FRP 离线包被 SHA-256 拒绝（HTTP 400）', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/frp/assets/import',
      headers: {
        authorization: `Bearer ${adminToken}`,
        'content-type': 'application/x-bsp-tunnel-asset',
      },
      payload: Buffer.from('not-a-valid-frp-archive'),
    })
    assert.equal(res.statusCode, 400)
    const json = res.json() as { ok: boolean, error: string }
    assert.equal(json.ok, false)
    assert.match(json.error, /SHA-256/)
  })

  it('GET /api/v1/tunnel/instances/:instanceId 返回向后兼容的双通道聚合结构', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/tunnel/instances/${ownedInstanceId}`,
      headers: { authorization: `Bearer ${adminToken}` },
    })
    assert.equal(res.statusCode, 200)
    const json = res.json() as {
      ok: boolean
      data: {
        instanceId: string
        pluginEnabled: boolean
        anyPluginEnabled: boolean
        channels: { easytier: { enabled: boolean }, frp: { enabled: boolean, mapped: boolean } }
      }
    }
    assert.equal(json.ok, true)
    assert.equal(json.data.instanceId, ownedInstanceId)
    assert.equal(json.data.pluginEnabled, false)
    assert.equal(json.data.anyPluginEnabled, false)
    assert.equal(json.data.channels.easytier.enabled, false)
    assert.equal(json.data.channels.frp.enabled, false)
    assert.equal(json.data.channels.frp.mapped, false)
  })
})

describe('official-frp 真实插件进程集成闭环', () => {
  const isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-frp-integration-'))
  const isoPluginsRoot = path.join(isoDir, 'plugins')
  const isoDataRoot = path.join(isoDir, 'data')
  const isoPluginDataRoot = path.join(isoDir, 'plugin-data')
  const isoPluginLogsRoot = path.join(isoDir, 'plugin-logs')
  let savedPluginsRoot: string | undefined
  let savedDataRoot: string | undefined
  let savedPluginDataRoot: string | undefined
  let savedPluginLogsRoot: string | undefined
  let runtime: PluginRuntime | null = null
  let app2 = Fastify({ logger: false })
  let memberBToken = ''

  before(async () => {
    savedPluginsRoot = process.env.BSP_PLUGINS_ROOT
    savedDataRoot = process.env.BSP_DATA_ROOT
    savedPluginDataRoot = process.env.BSP_PLUGIN_DATA_ROOT
    savedPluginLogsRoot = process.env.BSP_PLUGIN_LOGS_ROOT
    process.env.BSP_PLUGINS_ROOT = isoPluginsRoot
    process.env.BSP_DATA_ROOT = isoDataRoot
    process.env.BSP_PLUGIN_DATA_ROOT = isoPluginDataRoot
    process.env.BSP_PLUGIN_LOGS_ROOT = isoPluginLogsRoot
    fs.mkdirSync(isoPluginsRoot, { recursive: true })
    fs.mkdirSync(isoDataRoot, { recursive: true })
    fs.mkdirSync(isoPluginDataRoot, { recursive: true })
    fs.mkdirSync(isoPluginLogsRoot, { recursive: true })

    ensureBundledPluginsInstalled({ pluginsRoot: isoPluginsRoot })
    const enabled = setPluginEnabled({
      pluginId: 'official-frp',
      enabled: true,
      acknowledgeDangerous: true,
    })
    assert.equal(enabled.ok, true)

    const { drizzleDb } = ensureDb()
    const now = nowIso()
    const memberBId = randomUUID()
    await drizzleDb.insert(users).values({
      id: memberBId,
      account: 'member-frp-b',
      passwordHash: 'unused',
      email: 'member-frp-b@example.com',
      avatar: '',
      status: 1,
      mustChangePassword: 0,
      createdAt: now,
      updatedAt: now,
    })
    const memberRoleId = randomUUID()
    await drizzleDb.insert(roles).values({
      id: memberRoleId,
      key: null,
      name: 'FRP 测试成员',
      description: '集成测试用普通成员角色',
      kind: 'user',
      isBuiltin: 0,
      createdAt: now,
      updatedAt: now,
    })
    await drizzleDb.insert(userRoles).values({ userId: memberBId, roleId: memberRoleId, createdAt: now })
    await drizzleDb.insert(userPermissions).values([
      { userId: memberBId, permission: 'tunnel:read', createdAt: now },
      { userId: memberBId, permission: 'tunnel:manage', createdAt: now },
    ])
    await addUserInstanceGrants(memberBId, [hiddenInstanceId], null)
    memberBToken = `sess-member-b-${randomUUID()}`
    await createSession(memberBToken, memberBId)

    runtime = await createPluginRuntime({ hostApiVersion: 1 })
    runtime.sync()

    app2 = Fastify({ logger: false })
    registerTunnelRoutes(app2, () => runtime)
    registerFrpRoutes(app2, () => runtime)
    await app2.ready()

    const deadline = Date.now() + 8_000
    let ready = false
    while (Date.now() < deadline) {
      const probe = await app2.inject({
        method: 'GET',
        url: '/api/v1/frp/status',
        headers: { authorization: `Bearer ${adminToken}` },
      })
      if (probe.statusCode === 200) {
        const body = probe.json() as { ok: boolean, data?: { checks?: unknown[] } }
        if (body.ok && Array.isArray(body.data?.checks) && body.data.checks.length === 5) {
          ready = true
          break
        }
      }
      await new Promise(resolve => setTimeout(resolve, 150))
    }
    assert.equal(ready, true, 'official-frp 插件进程应在 8s 内完成回环注册并响应 5 项体检')
  })

  after(async () => {
    await app2.close()
    if (runtime) {
      await runtime.shutdown()
      runtime = null
    }
    if (savedPluginsRoot === undefined) delete process.env.BSP_PLUGINS_ROOT
    else process.env.BSP_PLUGINS_ROOT = savedPluginsRoot
    if (savedDataRoot === undefined) delete process.env.BSP_DATA_ROOT
    else process.env.BSP_DATA_ROOT = savedDataRoot
    if (savedPluginDataRoot === undefined) delete process.env.BSP_PLUGIN_DATA_ROOT
    else process.env.BSP_PLUGIN_DATA_ROOT = savedPluginDataRoot
    if (savedPluginLogsRoot === undefined) delete process.env.BSP_PLUGIN_LOGS_ROOT
    else process.env.BSP_PLUGIN_LOGS_ROOT = savedPluginLogsRoot
    fs.rmSync(isoDir, { recursive: true, force: true })
  })

  it('parse-toml 仅提取白名单字段并忽略 plugin / webServer / includes / http 代理', async () => {
    const rawToml = [
      'includes = ["/etc/evil.toml"]',
      'serverAddr = "bgp.example.com"',
      'serverPort = 7001',
      'user = "home-nas"',
      '[auth]',
      'token = "parsed-token-123"',
      '[webServer]',
      'addr = "0.0.0.0"',
      'port = 7400',
      '[[proxies]]',
      'name = "dst-main"',
      'type = "udp"',
      'localIP = "192.168.1.9"',
      'localPort = 9527',
      'remotePort = 10999',
      '[[proxies]]',
      'name = "evil-http"',
      'type = "http"',
      'localPort = 80',
      '[[proxies]]',
      'name = "evil-plugin"',
      'type = "tcp"',
      'localPort = 22',
      '[proxies.plugin]',
      'type = "unix_domain_socket"',
    ].join('\n')

    const res = await app2.inject({
      method: 'POST',
      url: '/api/v1/frp/parse-toml',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { rawToml },
    })
    assert.equal(res.statusCode, 200)
    const json = res.json() as {
      ok: boolean
      data: {
        extracted: {
          serverAddr: string
          serverPort: number
          user: string
          authToken: string
          proxyHints: Array<{ name: string, type: string, remotePort: number }>
        }
        ignoredKeys: string[]
        warnings: string[]
      }
    }
    assert.equal(json.ok, true)
    assert.equal(json.data.extracted.serverAddr, 'bgp.example.com')
    assert.equal(json.data.extracted.serverPort, 7001)
    assert.equal(json.data.extracted.user, 'home-nas')
    assert.equal(json.data.extracted.authToken, 'parsed-token-123')
    assert.deepEqual(json.data.extracted.proxyHints, [{ name: 'dst-main', type: 'udp', remotePort: 10999 }])
    assert.equal(json.data.ignoredKeys.includes('includes'), true)
    assert.equal(json.data.ignoredKeys.includes('[webServer]'), true)
    assert.equal(json.data.ignoredKeys.includes('[proxies.plugin]'), true)
    assert.equal(json.data.ignoredKeys.includes('proxies.localIP'), true)
    assert.equal(json.data.ignoredKeys.includes('proxies.localPort'), true)
    assert.equal(json.data.warnings.some(item => item.includes('includes')), true)
    assert.equal(json.data.warnings.some(item => item.includes('webServer')), true)
    assert.equal(json.data.warnings.some(item => item.includes('http')), true)
    assert.equal(json.data.warnings.some(item => item.includes('plugin')), true)
  })

  it('frps-wizard 生成随机 authToken、frpsToml、dockerCommand 与 firewallPorts', async () => {
    const res = await app2.inject({
      method: 'POST',
      url: '/api/v1/frp/frps-wizard',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { serverAddr: '203.0.113.10', bindPort: 7000, protocol: 'tcp', tlsOnly: true },
    })
    assert.equal(res.statusCode, 200)
    const json = res.json() as {
      ok: boolean
      data: {
        generatedToken: string
        frpsToml: string
        dockerCommand: string
        firewallPorts: Array<{ protocol: string, port: number }>
      }
    }
    assert.equal(json.ok, true)
    assert.ok(json.data.generatedToken.length >= 24)
    assert.match(json.data.frpsToml, /bindPort = 7000/)
    assert.match(json.data.dockerCommand, /fatedier\/frps:v0\.72\.1/)
    assert.equal(json.data.firewallPorts.some(item => item.protocol === 'tcp' && item.port === 7000), true)
  })

  it('PUT /api/v1/frp/config 加密持久化 authToken 且接口绝不回显明文', async () => {
    const secretToken = 'super-secret-frp-auth-token-987654'
    const res = await app2.inject({
      method: 'PUT',
      url: '/api/v1/frp/config',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        serverAddr: '',
        serverPort: 7000,
        authToken: secretToken,
        protocol: 'tcp',
        tlsEnable: true,
        user: 'test-node',
      },
    })
    assert.equal(res.statusCode, 200)
    const rawText = res.body
    assert.equal(rawText.includes(secretToken), false)
    const json = res.json() as {
      ok: boolean
      data: { config: { tokenConfigured: boolean, serverPort: number, user: string } }
    }
    assert.equal(json.ok, true)
    assert.equal(json.data.config.tokenConfigured, true)
    assert.equal(json.data.config.serverPort, 7000)
    assert.equal(json.data.config.user, 'test-node')

    const kvPath = path.join(isoPluginDataRoot, 'official-frp', 'kv.json')
    const kvDisk = fs.readFileSync(kvPath, 'utf8')
    assert.equal(kvDisk.includes(secretToken), false)
    assert.match(kvDisk, /enc:v1:/)
  })

  it('PUT /api/v1/frp/proxies 严格按 scopedInstanceIds 隔离多成员映射且互不覆盖', async () => {
    const saveB = await app2.inject({
      method: 'PUT',
      url: '/api/v1/frp/proxies',
      headers: { authorization: `Bearer ${memberBToken}` },
      payload: {
        proxies: [{
          instanceId: hiddenInstanceId,
          portId: 'dst:master:game',
          protocol: 'udp',
          localPort: 11005,
          remotePort: 11005,
          enabled: true,
        }],
      },
    })
    assert.equal(saveB.statusCode, 200)

    const saveA = await app2.inject({
      method: 'PUT',
      url: '/api/v1/frp/proxies',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        proxies: [{
          instanceId: ownedInstanceId,
          portId: 'dst:master:game',
          protocol: 'udp',
          localPort: 10999,
          remotePort: 10999,
          enabled: true,
        }],
      },
    })
    assert.equal(saveA.statusCode, 200)

    const statusB = await app2.inject({
      method: 'GET',
      url: '/api/v1/frp/status',
      headers: { authorization: `Bearer ${memberBToken}` },
    })
    assert.equal(statusB.statusCode, 200)
    const bodyB = statusB.json() as { data: { proxies: Array<{ instanceId: string, remotePort: number }> } }
    assert.deepEqual(
      bodyB.data.proxies.map(item => ({ instanceId: item.instanceId, remotePort: item.remotePort })),
      [{ instanceId: hiddenInstanceId, remotePort: 11005 }],
    )

    const statusA = await app2.inject({
      method: 'GET',
      url: '/api/v1/frp/status',
      headers: { authorization: `Bearer ${adminToken}` },
    })
    assert.equal(statusA.statusCode, 200)
    const bodyA = statusA.json() as { data: { proxies: Array<{ instanceId: string, remotePort: number }> } }
    assert.deepEqual(
      bodyA.data.proxies.map(item => ({ instanceId: item.instanceId, remotePort: item.remotePort })),
      [{ instanceId: ownedInstanceId, remotePort: 10999 }],
    )
  })
})
