import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zipSync } from 'fflate'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import { PLUGIN_HOST_API_VERSION, checkPluginApiCompatibility } from '../../../shared/contracts/plugin'
import { emitPanelEvent } from '../modules/notify/events'
import { registerAuthModule } from '../modules/auth/index'
import { registerPluginRoutes } from '../modules/system/plugin-routes'
import { closeDatabase, initDatabase } from '../shared/db/index'
import { createPluginRuntime, type PluginRuntime } from './host'
import {
  installPluginPackageAsync,
  receivePluginPackage,
  receivePluginPackageFromUrl,
  uninstallPluginPackage,
} from './import-service'
import { loadPluginDirectory } from './manifest'
import { resolvePluginDataDir, resolvePluginLogPath, setPluginEnabled } from './registry'

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-plugin-v2-'))
const pluginsRoot = path.join(workDir, 'plugins')
const pluginDataRoot = path.join(workDir, 'plugin-data')
const pluginLogsRoot = path.join(workDir, 'plugin-logs')
const pluginAuditRoot = path.join(workDir, 'plugin-audit')
const pluginImportRoot = path.join(workDir, 'plugin-import')
const dbFilePath = path.join(workDir, 'bubblesharkpanel.sqlite')
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const migrationsFolder = path.join(repoRoot, 'server/drizzle')
const sdkUrl = pathToFileURL(path.join(repoRoot, 'packages/plugin-sdk/index.mjs')).href

process.env.DB_PATH = dbFilePath
process.env.BSP_PLUGINS_ROOT = pluginsRoot
process.env.BSP_PLUGIN_DATA_ROOT = pluginDataRoot
process.env.BSP_PLUGIN_LOGS_ROOT = pluginLogsRoot
process.env.BSP_PLUGIN_AUDIT_ROOT = pluginAuditRoot
process.env.BSP_PLUGIN_IMPORT_ROOT = pluginImportRoot

function buildZipBuffer(files: Record<string, string | Uint8Array>): Buffer {
  const entries: Record<string, Uint8Array> = {}
  for (const [name, content] of Object.entries(files)) {
    entries[name] = typeof content === 'string' ? new TextEncoder().encode(content) : content
  }
  return Buffer.from(zipSync(entries))
}

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return true
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return false
}

const V2_PLUGIN_SOURCE = `
import { definePlugin } from ${JSON.stringify(sdkUrl)}

definePlugin(async (ctx) => {
  const initialConfig = await ctx.config.get()
  await ctx.kv.set('initialEndpoint', String(initialConfig.endpoint || ''))
  ctx.log.info('BOOT_READY secret_leak_check=pds-g^SECRET_SHOULD_HIDE_12345')

  let lastConfig = initialConfig
  let receivedEvents = []

  ctx.config.onChange(async (nextConfig) => {
    lastConfig = nextConfig
    await ctx.kv.set('configUpdated', String(nextConfig.endpoint || ''))
  })

  ctx.events.subscribe(['player_chat'], async (event) => {
    receivedEvents.push(event)
    await ctx.kv.set('lastChat', event.message)
  })

  ctx.actions.handle('ping-test', async (payload, meta) => {
    return { ok: true, message: 'pong:' + String(lastConfig.endpoint || ''), operator: meta.operator.account, payload }
  })

  ctx.actions.handle('fetch-url', async (payload) => {
    const targetUrl = String(payload?.url || '')
    const res = await ctx.http.fetch(targetUrl, { method: 'GET' })
    return { ok: res.ok, status: res.status, body: res.body }
  })

  ctx.routes.handle('GET', '/status', async (req) => {
    return {
      ok: true,
      pluginId: ctx.env.pluginId,
      eventCount: receivedEvents.length,
      operator: req.operator.account,
      secretPresent: Boolean(lastConfig.apiSecret),
      endpoint: lastConfig.endpoint,
    }
  })
})
`

function buildV2Manifest(id: string, version = '1.0.0', extra: Record<string, unknown> = {}) {
  return {
    id,
    name: `V2 集成测试插件`,
    version,
    apiVersion: 2,
    kind: 'community',
    entry: 'plugin.mjs',
    capabilities: ['storage:kv', 'events:subscribe', 'network:outbound', 'http:route'],
    network: {
      allowedHosts: ['127.0.0.1'],
      allowLocal: false,
    },
    configSchema: {
      title: '测试配置',
      fields: [
        { key: 'endpoint', label: '接口地址', type: 'string', required: true, default: 'https://default.example' },
        { key: 'apiSecret', label: '密钥', type: 'secret', required: false },
      ],
    },
    actions: [
      { id: 'ping-test', label: '测试连接', variant: 'primary' },
      { id: 'fetch-url', label: '测试出网' },
    ],
    extApi: { enabled: true, description: '状态查询扩展接口' },
    ...extra,
  }
}

let app: FastifyInstance
let runtime: PluginRuntime
let adminToken = ''
let localHttpServer: http.Server
let localHttpUrl = ''

describe('插件 v2 与 SDK 全链路测试', () => {
  before(async () => {
    fs.mkdirSync(pluginsRoot, { recursive: true })
    await initDatabase(dbFilePath, migrationsFolder, {
      adminUsername: 'admin',
      adminPassword: 'StrongPassword123!',
      seedDevelopmentUsers: false,
    })

    localHttpServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('local-ok')
    })
    await new Promise<void>(resolve => localHttpServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = localHttpServer.address() as { port: number }
    localHttpUrl = `http://127.0.0.1:${addr.port}/hello`

    runtime = await createPluginRuntime({
      hostApiVersion: PLUGIN_HOST_API_VERSION,
      restartBaseDelayMs: 50,
    })

    app = Fastify({ logger: false })
    registerAuthModule(app)
    registerPluginRoutes(app, () => runtime)
    await app.ready()

    const loginRes = await app.inject({
      method: 'POST',
      url: '/app/account/login',
      payload: { account: 'admin', password: 'StrongPassword123!' },
    })
    adminToken = (JSON.parse(loginRes.body) as { data: { token: string } }).data.token
  })

  after(async () => {
    await runtime.shutdown()
    await app.close()
    await new Promise<void>(resolve => localHttpServer.close(() => resolve()))
    closeDatabase()
    fs.rmSync(workDir, { recursive: true, force: true })
  })

  it('兼容 v1 与 v2 API 版本，拒绝过高版本', () => {
    assert.equal(checkPluginApiCompatibility(1, 2).ok, true)
    assert.equal(checkPluginApiCompatibility(2, 2).ok, true)
    assert.equal(checkPluginApiCompatibility(3, 2).ok, false)
  })

  it('拒绝原生二进制扩展（.node / .dll / .so / .so.1）装载与 zip 导入', async () => {
    for (const fileName of ['addon.node', 'helper.dll', 'libfoo.so', 'libbar.so.1']) {
      const dirName = `bad-native-${fileName.replace(/[^a-z0-9]/gi, '-')}`
      const pluginDir = path.join(pluginsRoot, dirName)
      fs.mkdirSync(pluginDir, { recursive: true })
      fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify(buildV2Manifest(dirName)), 'utf8')
      fs.writeFileSync(path.join(pluginDir, 'plugin.mjs'), 'export {}', 'utf8')
      fs.writeFileSync(path.join(pluginDir, fileName), Buffer.from([0x7F, 0x45, 0x4C, 0x46]))

      const loaded = loadPluginDirectory(pluginDir)
      assert.equal(loaded.ok, false, `${fileName} 应当被拒绝`)
      if (!loaded.ok) {
        assert.match(loaded.message, /原生二进制|动态链接库/)
      }
      fs.rmSync(pluginDir, { recursive: true, force: true })

      const zipBuf = buildZipBuffer({
        'plugin.json': JSON.stringify(buildV2Manifest('zip-bad-native')),
        'plugin.mjs': 'export {}',
        [fileName]: Buffer.from([0x01, 0x02]),
      })
      const inspected = await receivePluginPackage(Readable.from(zipBuf), { ownerId: 'admin' })
      assert.equal(inspected.ok, false, `zip 包内的 ${fileName} 应当被拒绝`)
    }
  })

  it('直链导入拒绝 SSRF 回环地址', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/plugins/import/url',
      headers: { token: adminToken },
      payload: { url: localHttpUrl },
    })
    assert.equal(res.statusCode, 400)
    const body = JSON.parse(res.body) as { ok: boolean, error: string }
    assert.equal(body.ok, false)
    assert.match(body.error, /禁止访问本机|内网/)

    const direct = await receivePluginPackageFromUrl('http://169.254.169.254/latest/meta-data/')
    assert.equal(direct.ok, false)
  })

  it('真实子进程运行 SDK v2：配置脱敏保值、KV、SSE、出网守卫、actions、ext 路由、日志脱敏、升级保数据与卸载', async () => {
    const pluginId = 'sdk-v2-demo'
    const zipV1 = buildZipBuffer({
      'plugin.json': JSON.stringify(buildV2Manifest(pluginId, '1.0.0')),
      'plugin.mjs': V2_PLUGIN_SOURCE,
    })

    // 上传并确认导入 v1.0.0
    const inspect1 = await receivePluginPackage(Readable.from(zipV1), { ownerId: 'admin' })
    assert.equal(inspect1.ok, true)
    if (!inspect1.ok) return
    const installed1 = await installPluginPackageAsync(inspect1.uploadId, { ownerId: 'admin' })
    assert.equal(installed1.ok, true)

    // 先保存配置（含 secret）再校验脱敏回显与留空保值
    const saveCfg1 = await app.inject({
      method: 'PUT',
      url: `/api/v1/plugins/${pluginId}/config`,
      headers: { token: adminToken },
      payload: { values: { endpoint: 'https://v1.example', apiSecret: 'top-secret-key-999' } },
    })
    assert.equal(saveCfg1.statusCode, 200)
    const savedBody1 = JSON.parse(saveCfg1.body) as { data: { values: Record<string, unknown>, secretConfiguredKeys: string[] } }
    assert.equal(savedBody1.data.values.apiSecret, '')
    assert.deepEqual(savedBody1.data.secretConfiguredKeys, ['apiSecret'])

    // 启用插件并等待回调与 BOOT_READY 日志就绪
    assert.equal(setPluginEnabled({ pluginId, enabled: true, acknowledgeDangerous: true }).ok, true)
    runtime.sync()

    const booted = await waitFor(async () => {
      const logPath = resolvePluginLogPath(pluginId)
      if (!fs.existsSync(logPath)) return false
      return fs.readFileSync(logPath, 'utf8').includes('BOOT_READY')
    })
    assert.equal(booted, true, '插件应当正常启动并打印 BOOT_READY')

    const callbackReady = await waitFor(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/plugins/${pluginId}/ext/status`,
        headers: { token: adminToken },
      })
      return res.statusCode === 200
    })
    assert.equal(callbackReady, true, 'L2 ext 路由应当就绪')

    // 未登录调用 ext 路由必须 401
    const unauthExt = await app.inject({ method: 'GET', url: `/api/v1/plugins/${pluginId}/ext/status` })
    assert.equal(unauthExt.statusCode, 401)

    // 更新 endpoint 且留空 apiSecret → 密钥仍保留，且运行中插件收到热更新
    const saveCfg2 = await app.inject({
      method: 'PUT',
      url: `/api/v1/plugins/${pluginId}/config`,
      headers: { token: adminToken },
      payload: { values: { endpoint: 'https://v2.example', apiSecret: '' } },
    })
    assert.equal(saveCfg2.statusCode, 200)
    assert.equal((JSON.parse(saveCfg2.body) as { data: { notified: boolean } }).data.notified, true)

    // 触发 action: ping-test 验证热更新与操作者透传
    const pingAction = await app.inject({
      method: 'POST',
      url: `/api/v1/plugins/${pluginId}/actions/ping-test`,
      headers: { token: adminToken },
      payload: { hello: 'world' },
    })
    assert.equal(pingAction.statusCode, 200)
    const pingData = JSON.parse(pingAction.body) as { ok: boolean, data: { message: string, operator: string } }
    assert.equal(pingData.ok, true)
    assert.equal(pingData.data.message, 'pong:https://v2.example')
    assert.equal(pingData.data.operator, 'admin')

    // 验证 secret 留空确实保留了原值
    const statusRes = await app.inject({
      method: 'GET',
      url: `/api/v1/plugins/${pluginId}/ext/status`,
      headers: { token: adminToken },
    })
    const statusBody = JSON.parse(statusRes.body) as { secretPresent: boolean, endpoint: string }
    assert.equal(statusBody.secretPresent, true)
    assert.equal(statusBody.endpoint, 'https://v2.example')

    // 验证 allowLocal: false 时 http/fetch 拒绝回环地址
    const blockedFetch = await app.inject({
      method: 'POST',
      url: `/api/v1/plugins/${pluginId}/actions/fetch-url`,
      headers: { token: adminToken },
      payload: { url: localHttpUrl },
    })
    assert.notEqual(blockedFetch.statusCode, 200)

    // 验证 SSE 订阅收到 player_chat 事件
    emitPanelEvent({
      type: 'player_chat',
      subjectId: 'inst-1',
      subjectName: 'TestWorld',
      message: 'Alice: hello plugin!',
      severity: 'info',
      at: new Date().toISOString(),
    })
    const eventReceived = await waitFor(async () => {
      const r = await app.inject({
        method: 'GET',
        url: `/api/v1/plugins/${pluginId}/ext/status`,
        headers: { token: adminToken },
      })
      return r.statusCode === 200 && (JSON.parse(r.body) as { eventCount: number }).eventCount >= 1
    })
    assert.equal(eventReceived, true, '插件应当通过 SSE 收到 player_chat 事件')

    // 日志接口必须脱敏 pds- 令牌
    const logsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/plugins/${pluginId}/logs?lines=50`,
      headers: { token: adminToken },
    })
    assert.equal(logsRes.statusCode, 200)
    assert.equal(logsRes.body.includes('pds-g^SECRET'), false)
    assert.equal(logsRes.body.includes('BOOT_READY'), true)

    // 覆盖升级至 1.1.0（同时开启 allowLocal 验出网白名单），验证保留 plugin-data/<id>
    const zipV2 = buildZipBuffer({
      'plugin.json': JSON.stringify(buildV2Manifest(pluginId, '1.1.0', {
        network: { allowedHosts: ['127.0.0.1'], allowLocal: true },
      })),
      'plugin.mjs': V2_PLUGIN_SOURCE,
    })
    const inspect2 = await receivePluginPackage(Readable.from(zipV2), { ownerId: 'admin', allowExisting: true })
    assert.equal(inspect2.ok, true)
    if (!inspect2.ok) return
    assert.equal(inspect2.analysis.existingInstalled, true)
    assert.equal(inspect2.analysis.existingVersion, '1.0.0')

    const upgraded = await installPluginPackageAsync(inspect2.uploadId, {
      ownerId: 'admin',
      overwriteExisting: true,
      stopPlugin: id => runtime.stopAsync(id),
    })
    assert.equal(upgraded.ok, true)
    const dataDir = resolvePluginDataDir(pluginId)
    assert.equal(fs.existsSync(path.join(dataDir, 'config.json')), true, '覆盖升级必须保留 config.json')
    assert.equal(fs.existsSync(path.join(dataDir, 'kv.json')), true, '覆盖升级必须保留 kv.json')

    // 重新启用并验证 allowLocal: true 且命中 allowedHosts 时可成功请求
    assert.equal(setPluginEnabled({ pluginId, enabled: true, acknowledgeDangerous: true }).ok, true)
    runtime.sync()
    const readyAfterUpgrade = await waitFor(async () => {
      const r = await app.inject({
        method: 'GET',
        url: `/api/v1/plugins/${pluginId}/ext/status`,
        headers: { token: adminToken },
      })
      return r.statusCode === 200
    })
    assert.equal(readyAfterUpgrade, true)

    const allowedFetch = await app.inject({
      method: 'POST',
      url: `/api/v1/plugins/${pluginId}/actions/fetch-url`,
      headers: { token: adminToken },
      payload: { url: localHttpUrl },
    })
    assert.equal(allowedFetch.statusCode, 200)
    assert.equal((JSON.parse(allowedFetch.body) as { data: { body: string } }).data.body, 'local-ok')

    // 卸载（默认保留数据）
    const removedKeep = await uninstallPluginPackage(pluginId, {
      purgeData: false,
      stopPlugin: id => runtime.stopAsync(id),
    })
    assert.equal(removedKeep.ok, true)
    assert.equal(fs.existsSync(path.join(pluginsRoot, pluginId)), false)
    assert.equal(fs.existsSync(path.join(dataDir, 'config.json')), true)

    // 再次导入后彻底卸载（purgeData: true）
    const inspect3 = await receivePluginPackage(Readable.from(zipV2), { ownerId: 'admin', allowExisting: true })
    assert.equal(inspect3.ok, true)
    if (!inspect3.ok) return
    await installPluginPackageAsync(inspect3.uploadId, { ownerId: 'admin' })
    const removedPurge = await uninstallPluginPackage(pluginId, {
      purgeData: true,
      stopPlugin: id => runtime.stopAsync(id),
    })
    assert.equal(removedPurge.ok, true)
    assert.equal(fs.existsSync(dataDir), false)
  })
})
