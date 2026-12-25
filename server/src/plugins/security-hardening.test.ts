import assert from 'node:assert/strict'
import { generateKeyPairSync, sign as signWithKey } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  canonicalizePluginManifest,
  canonicalizePluginSignaturePayloadV2,
  type PluginCapability,
  type PluginManifest,
} from '../../../shared/contracts/plugin'
import { closeDatabase, createBackupRecord, createGameInstance, initDatabase } from '../shared/db/index'
import { clearLicenseCache } from '../shared/license/index'
import { readPluginAudit } from './audit-store'
import { startCapabilityServer } from './capability-server'
import { buildPluginChildEnv, createPluginRuntime } from './host'
import { collectPluginDirectoryFiles, computeManifestSha256 } from './integrity'
import { loadPluginDirectory } from './manifest'

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-plugin-hardening-'))
const pluginsRoot = path.join(workDir, 'plugins')
const pluginDataRoot = path.join(workDir, 'plugin-data')
const pluginLogsRoot = path.join(workDir, 'plugin-logs')
const auditRoot = path.join(workDir, 'plugin-audit')
const backupsRoot = path.join(workDir, 'backups')
const dbFilePath = path.join(workDir, 'bubblesharkpanel.sqlite')
const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../drizzle')

process.env.DB_PATH = dbFilePath
process.env.BSP_PLUGINS_ROOT = pluginsRoot
process.env.BSP_PLUGIN_DATA_ROOT = pluginDataRoot
process.env.BSP_PLUGIN_LOGS_ROOT = pluginLogsRoot
process.env.BSP_PLUGIN_AUDIT_ROOT = auditRoot
process.env.BSP_BACKUPS_ROOT = backupsRoot

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
process.env.BSP_PLUGIN_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' }).toString()

function writePlugin(dirName: string, manifest: PluginManifest, code = 'console.log("ok")\n') {
  const dir = path.join(pluginsRoot, dirName)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  fs.writeFileSync(path.join(dir, manifest.entry), code, 'utf8')
  return dir
}

function signV2(dir: string, manifest: PluginManifest) {
  const collected = collectPluginDirectoryFiles(dir)
  if (!collected.ok) throw new Error(collected.message)
  const unsigned = {
    version: 2 as const,
    pluginId: manifest.id,
    publisher: 'bsp-official',
    signedAt: new Date().toISOString(),
    manifestSha256: computeManifestSha256(manifest),
    files: collected.files,
  }
  const signature = signWithKey(null, Buffer.from(canonicalizePluginSignaturePayloadV2(unsigned), 'utf8'), privateKey).toString('base64')
  fs.writeFileSync(path.join(dir, 'plugin.signature.json'), `${JSON.stringify({ ...unsigned, signature }, null, 2)}\n`, 'utf8')
}

before(async () => {
  fs.mkdirSync(backupsRoot, { recursive: true })
  await initDatabase(dbFilePath, migrationsFolder, {
    adminUsername: 'superadmin',
    adminPassword: '123456',
    seedDevelopmentUsers: false,
  })
  await createGameInstance({
    id: 'inst-sec-1',
    nodeId: 'local-node',
    name: '安全测试实例',
    gameCode: '343050',
    status: 'stopped',
  })
  const backupFile = path.join(backupsRoot, 'sec-test.tar.gz')
  fs.writeFileSync(backupFile, 'stream-backup-payload', 'utf8')
  await createBackupRecord({
    id: 'bak-sec-1',
    instanceId: 'inst-sec-1',
    filePath: backupFile,
    sizeBytes: fs.statSync(backupFile).size,
    kind: 'manual',
    status: 'completed',
    note: '',
    createdBy: 'test',
  })
  const escapedFile = path.join(workDir, 'outside.tar.gz')
  fs.writeFileSync(escapedFile, 'secret-outside', 'utf8')
  await createBackupRecord({
    id: 'bak-sec-escape',
    instanceId: 'inst-sec-1',
    filePath: escapedFile,
    sizeBytes: fs.statSync(escapedFile).size,
    kind: 'manual',
    status: 'completed',
    note: '',
    createdBy: 'test',
  })
})

after(() => {
  closeDatabase()
  fs.rmSync(workDir, { recursive: true, force: true })
})

describe('plugin security hardening', () => {
  it('buildPluginChildEnv 只保留最小系统白名单并阻断宿主敏感环境变量', () => {
    const env = buildPluginChildEnv({
      manifestId: 'env-test',
      pluginDir: '/plugins/env-test',
      pluginDataDir: '/plugin-data/env-test',
      capabilityUrl: 'http://127.0.0.1:12345',
      token: 'tok-abc',
      hostApiVersion: 1,
      baseEnv: {
        PATH: '/usr/bin',
        HOME: '/home/bsp',
        ADMIN_PASSWORD: 'super-secret-password',
        BSP_PASSWORD_RECOVERY_TOKEN: 'recovery-secret',
        STEAMCMD_PASSWORD: 'steam-password',
        BSP_STEAM_WEBAPI_KEY: 'webapi-secret',
      },
      versions: { electron: '35.0.0' },
    })
    assert.equal(env.PATH, '/usr/bin')
    assert.equal(env.HOME, '/home/bsp')
    assert.equal(env.ADMIN_PASSWORD, undefined)
    assert.equal(env.BSP_PASSWORD_RECOVERY_TOKEN, undefined)
    assert.equal(env.STEAMCMD_PASSWORD, undefined)
    assert.equal(env.BSP_STEAM_WEBAPI_KEY, undefined)
    assert.equal(env.BSP_PLUGIN_DATA_DIR, '/plugin-data/env-test')
    assert.equal(env.ELECTRON_RUN_AS_NODE, '1')
  })

  it('低权限插件不能伪造高权限 pluginId，且审计记在真实发起插件名下', async () => {
    const granted = new Map<string, Set<PluginCapability>>([
      ['low-priv', new Set(['operations:read'])],
      ['high-priv', new Set(['instances:read', 'instances:lifecycle', 'backups:read'])],
    ])
    const cap = await startCapabilityServer({ grantedCapabilities: granted })
    try {
      const lowToken = cap.issuePluginToken('low-priv')
      const highToken = cap.issuePluginToken('high-priv')

      // 伪造高权限 pluginId 必须 403
      const spoof = await fetch(`${cap.baseUrl}/capabilities/instances`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-bsp-plugin-token': lowToken },
        body: JSON.stringify({ pluginId: 'high-priv' }),
      })
      assert.equal(spoof.status, 403)
      const spoofBody = await spoof.json() as { error?: string }
      assert.match(spoofBody.error ?? '', /身份不符/)

      const lowAudits = readPluginAudit({ pluginId: 'low-priv', limit: 10 })
      assert.ok(lowAudits.some(record => record.outcome === 'denied' && (record.message ?? '').includes('high-priv')))

      // 仅声明 operations:read 的插件也必须能查询自己的审计记录（修复错绑 instances:read）
      const selfAudit = await fetch(`${cap.baseUrl}/capabilities/audit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-bsp-plugin-token': lowToken },
        body: JSON.stringify({ limit: 5 }),
      })
      assert.equal(selfAudit.status, 200)

      // 高权限插件可通过流式接口读取合法备份，但不能读取目录外路径
      const streamOk = await fetch(`${cap.baseUrl}/capabilities/backups/bak-sec-1/stream`, {
        headers: { authorization: `Bearer ${highToken}` },
      })
      assert.equal(streamOk.status, 200)
      assert.equal(await streamOk.text(), 'stream-backup-payload')

      const streamEscape = await fetch(`${cap.baseUrl}/capabilities/backups/bak-sec-escape/stream`, {
        headers: { authorization: `Bearer ${highToken}` },
      })
      assert.equal(streamEscape.status, 400)

      // 吊销令牌后立刻 401
      cap.revokePluginToken('high-priv')
      const afterRevoke = await fetch(`${cap.baseUrl}/capabilities/instances`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-bsp-plugin-token': highToken },
        body: JSON.stringify({}),
      })
      assert.equal(afterRevoke.status, 401)
    }
    finally {
      await cap.close()
    }
  })

  it('拒绝旧版 v1 仅签清单的商业插件签名，强制要求 v2 全文件哈希', () => {
    const manifest: PluginManifest = {
      id: 'legacy-v1-commercial',
      name: '旧签名商业插件',
      version: '1.0.0',
      apiVersion: 1,
      kind: 'commercial',
      entry: 'plugin.mjs',
      capabilities: ['instances:read'],
    }
    const dir = writePlugin('legacy-v1-commercial', manifest)
    const sig = signWithKey(null, Buffer.from(canonicalizePluginManifest(manifest), 'utf8'), privateKey).toString('base64')
    fs.writeFileSync(path.join(dir, 'plugin.signature.json'), `${JSON.stringify({
      version: 1,
      pluginId: manifest.id,
      publisher: 'bsp-official',
      signedAt: new Date().toISOString(),
      signature: sig,
    }, null, 2)}\n`, 'utf8')
    const loaded = loadPluginDirectory(dir)
    assert.equal(loaded.ok, false)
    if (!loaded.ok) {
      assert.match(loaded.message, /签名格式已过旧/)
    }
  })

  it('sync() 启动商业插件前必须复核授权，缺失授权时绝不拉起子进程', async () => {
    const manifest: PluginManifest = {
      id: 'sync-license-gated',
      name: '未授权商业插件',
      version: '1.0.0',
      apiVersion: 1,
      kind: 'commercial',
      entry: 'plugin.mjs',
      capabilities: ['backups:read', 'backups:write'],
    }
    const markerFile = path.join(workDir, 'should-not-exist.txt')
    const dir = writePlugin(
      'sync-license-gated',
      manifest,
      `import fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(markerFile)}, 'ran')\n`,
    )
    signV2(dir, manifest)
    clearLicenseCache()
    process.env.BSP_LICENSE_FILE = path.join(workDir, 'missing-license.json')
    fs.writeFileSync(
      path.join(pluginsRoot, 'plugins.state.json'),
      JSON.stringify({ version: 1, enabled: ['sync-license-gated'] }),
      'utf8',
    )
    const logs: string[] = []
    const runtime = await createPluginRuntime({
      hostApiVersion: 1,
      onLog: ({ message }) => logs.push(message),
    })
    try {
      runtime.sync()
      await new Promise(resolve => setTimeout(resolve, 300))
      assert.equal(fs.existsSync(markerFile), false, '缺授权商业插件在 sync() 下不应运行')
      assert.ok(logs.some(line => line.includes('缺少有效授权')))
      assert.equal(runtime.listStatus().find(item => item.pluginId === 'sync-license-gated'), undefined)
    }
    finally {
      await runtime.shutdown()
    }
  })
})
