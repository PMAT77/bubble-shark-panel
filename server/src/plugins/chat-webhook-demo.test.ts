import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { zipSync } from 'fflate'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import { PLUGIN_HOST_API_VERSION } from '../../../shared/contracts/plugin'
import { registerAuthModule } from '../modules/auth/index'
import { emitPanelEvent } from '../modules/notify/events'
import { registerPluginRoutes } from '../modules/system/plugin-routes'
import { closeDatabase, initDatabase } from '../shared/db/index'
import { createPluginRuntime, type PluginRuntime } from './host'
import {
  installPluginPackageAsync,
  receivePluginPackage,
  uninstallPluginPackage,
} from './import-service'
import { setPluginEnabled } from './registry'

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-chat-webhook-demo-'))
const pluginsRoot = path.join(workDir, 'plugins')
const pluginDataRoot = path.join(workDir, 'plugin-data')
const pluginLogsRoot = path.join(workDir, 'plugin-logs')
const pluginAuditRoot = path.join(workDir, 'plugin-audit')
const pluginImportRoot = path.join(workDir, 'plugin-import')
const dbFilePath = path.join(workDir, 'bubblesharkpanel.sqlite')
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const migrationsFolder = path.join(repoRoot, 'server/drizzle')
const exampleDir = path.join(repoRoot, 'examples/plugins/chat-webhook-demo')
const PLUGIN_ID = 'community-chat-webhook-demo'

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

let app: FastifyInstance
let runtime: PluginRuntime
let adminToken = ''
let webhookServer: http.Server
let webhookUrl = ''
const receivedWebhooks: Array<{ secret: string, body: Record<string, unknown> }> = []

describe('社区示例插件 chat-webhook-demo 端到端测试', () => {
  before(async () => {
    fs.mkdirSync(pluginsRoot, { recursive: true })
    await initDatabase(dbFilePath, migrationsFolder, {
      adminUsername: 'admin',
      adminPassword: 'StrongPassword123!',
      seedDevelopmentUsers: false,
    })

    webhookServer = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk as Buffer))
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        try {
          receivedWebhooks.push({
            secret: String(req.headers['x-webhook-secret'] || ''),
            body: JSON.parse(text) as Record<string, unknown>,
          })
        }
        catch {
          // 忽略测试非 JSON
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
    })
    await new Promise<void>(resolve => webhookServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = webhookServer.address() as { port: number }
    webhookUrl = `http://127.0.0.1:${addr.port}/hook`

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
    await new Promise<void>(resolve => webhookServer.close(() => resolve()))
    closeDatabase()
    fs.rmSync(workDir, { recursive: true, force: true })
  })

  it('原包 zip 预检通过且可独立导入运行、转发事件、响应动作与扩展路由并干净卸载', async () => {
    const rawManifestText = fs.readFileSync(path.join(exampleDir, 'plugin.json'), 'utf8')
    const rawScriptText = fs.readFileSync(path.join(exampleDir, 'plugin.mjs'), 'utf8')

    // 1. 原包预检（不改任何字节）
    const originalZip = buildZipBuffer({
      'plugin.json': rawManifestText,
      'plugin.mjs': rawScriptText,
    })
    const originalInspect = await receivePluginPackage(Readable.from(originalZip), { ownerId: 'admin' })
    assert.equal(originalInspect.ok, true, originalInspect.ok ? '' : originalInspect.message)
    if (!originalInspect.ok) return
    assert.equal(originalInspect.analysis.pluginId, PLUGIN_ID)
    assert.equal(originalInspect.analysis.apiVersion, 2)
    assert.equal(originalInspect.analysis.hasDangerousCapabilities, true)

    // 2. 内存副本仅放开本机 127.0.0.1 以命中测试 mock Webhook（不修改示例脚本）
    const testManifest = JSON.parse(rawManifestText) as Record<string, unknown>
    testManifest.network = { allowedHosts: ['127.0.0.1'], allowLocal: true }
    const testZip = buildZipBuffer({
      'plugin.json': JSON.stringify(testManifest),
      'plugin.mjs': rawScriptText,
    })
    const inspect = await receivePluginPackage(Readable.from(testZip), { ownerId: 'admin', allowExisting: true })
    assert.equal(inspect.ok, true)
    if (!inspect.ok) return
    const installed = await installPluginPackageAsync(inspect.uploadId, { ownerId: 'admin', overwriteExisting: true })
    assert.equal(installed.ok, true)

    // 3. 写入配置并启用插件
    const cfgRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/plugins/${PLUGIN_ID}/config`,
      headers: { token: adminToken },
      payload: {
        values: {
          webhookUrl,
          webhookSecret: 'demo-hook-secret',
          triggerKeyword: '!help',
          forwardCrashAlerts: true,
          forwardPlayerEvents: false,
        },
      },
    })
    assert.equal(cfgRes.statusCode, 200)

    assert.equal(setPluginEnabled({ pluginId: PLUGIN_ID, enabled: true, acknowledgeDangerous: true }).ok, true)
    runtime.sync()

    const callbackReady = await waitFor(async () => {
      const r = await app.inject({
        method: 'GET',
        url: `/api/v1/plugins/${PLUGIN_ID}/ext/stats`,
        headers: { token: adminToken },
      })
      return r.statusCode === 200
    })
    assert.equal(callbackReady, true, '示例插件扩展路由 /ext/stats 应当就绪')

    // 4. 触发聊天（含 !help）与崩服事件
    emitPanelEvent({
      type: 'player_chat',
      subjectId: 'inst-demo-1',
      subjectName: 'DemoWorld',
      message: 'Alice: !help',
      severity: 'info',
      at: new Date().toISOString(),
    })
    emitPanelEvent({
      type: 'instance_exited_unexpectedly',
      subjectId: 'inst-demo-1',
      subjectName: 'DemoWorld',
      message: '进程异常退出',
      severity: 'critical',
      at: new Date().toISOString(),
    })

    const receivedBoth = await waitFor(() => receivedWebhooks.length >= 2)
    assert.equal(receivedBoth, true, `应当收到至少 2 条 Webhook，实际 ${receivedWebhooks.length}`)
    assert.equal(receivedWebhooks[0]?.secret, 'demo-hook-secret')
    assert.ok(receivedWebhooks.some(item => item.body.type === 'player_chat'))
    assert.ok(receivedWebhooks.some(item => item.body.type === 'instance_exited_unexpectedly'))

    // 5. 校验 /ext/stats 统计
    const statsReady = await waitFor(async () => {
      const r = await app.inject({
        method: 'GET',
        url: `/api/v1/plugins/${PLUGIN_ID}/ext/stats`,
        headers: { token: adminToken },
      })
      if (r.statusCode !== 200) return false
      const body = JSON.parse(r.body) as { stats: { eventsReceived: number, webhookSent: number } }
      return body.stats.eventsReceived >= 2 && body.stats.webhookSent >= 2
    })
    assert.equal(statsReady, true)

    // 6. 触发 test-webhook 动作
    const testAction = await app.inject({
      method: 'POST',
      url: `/api/v1/plugins/${PLUGIN_ID}/actions/test-webhook`,
      headers: { token: adminToken },
      payload: {},
    })
    assert.equal(testAction.statusCode, 200)
    assert.equal((JSON.parse(testAction.body) as { ok: boolean }).ok, true)
    assert.ok(receivedWebhooks.some(item => item.body.type === 'test'))

    // 7. 触发 reset-stats 动作并确认清零
    const resetAction = await app.inject({
      method: 'POST',
      url: `/api/v1/plugins/${PLUGIN_ID}/actions/reset-stats`,
      headers: { token: adminToken },
      payload: {},
    })
    assert.equal(resetAction.statusCode, 200)
    const afterReset = await app.inject({
      method: 'GET',
      url: `/api/v1/plugins/${PLUGIN_ID}/ext/stats`,
      headers: { token: adminToken },
    })
    const afterBody = JSON.parse(afterReset.body) as { stats: { eventsReceived: number, webhookSent: number } }
    assert.equal(afterBody.stats.eventsReceived, 0)
    assert.equal(afterBody.stats.webhookSent, 0)

    // 8. 彻底卸载
    const removed = await uninstallPluginPackage(PLUGIN_ID, {
      purgeData: true,
      stopPlugin: id => runtime.stopAsync(id),
    })
    assert.equal(removed.ok, true)
  })
})
