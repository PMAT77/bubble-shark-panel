import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { after, before, describe, it } from 'node:test'
import { decodeLicenseInput } from '../../shared/contracts/license'
import { receivePluginPackage } from '../../server/src/plugins/import-service'
import { inspectLicenseFile } from '../../server/src/shared/license/verify'
import { issueCommercialOrder } from './issue-order'

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-issue-order-test-'))
const sourcePluginsDir = path.join(workDir, 'commercial-src')
const remoteBackupSrc = path.join(sourcePluginsDir, 'remote-backup')
const outDir = path.join(workDir, 'order-out')
const noPackOutDir = path.join(workDir, 'order-no-pack')
const importTmpRoot = path.join(workDir, 'import-tmp')

const licenseKeys = generateKeyPairSync('ed25519')
const pluginKeys = generateKeyPairSync('ed25519')
const licenseKeyPath = path.join(workDir, 'license-private.bsp-key')
const pluginKeyPath = path.join(workDir, 'plugin-private.bsp-key')

const originalLicensePub = process.env.BSP_LICENSE_PUBLIC_KEY
const originalPluginPub = process.env.BSP_PLUGIN_PUBLIC_KEY
const originalImportRoot = process.env.BSP_PLUGIN_IMPORT_ROOT

before(() => {
  fs.mkdirSync(remoteBackupSrc, { recursive: true })
  fs.writeFileSync(path.join(remoteBackupSrc, 'plugin.json'), `${JSON.stringify({
    id: 'pro-remote-backup',
    name: '异地与云备份',
    version: '2.0.0',
    apiVersion: 2,
    kind: 'commercial',
    entry: 'plugin.mjs',
    capabilities: ['backups:read', 'backups:write', 'backups:delete', 'network:outbound', 'storage:kv'],
    commercial: { requiredLicense: 'remote-backup' },
  }, null, 2)}\n`, 'utf8')
  fs.writeFileSync(path.join(remoteBackupSrc, 'plugin.mjs'), 'console.log("ok")\n', 'utf8')

  fs.writeFileSync(licenseKeyPath, licenseKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { mode: 0o600 })
  fs.writeFileSync(pluginKeyPath, pluginKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { mode: 0o600 })

  process.env.BSP_LICENSE_PUBLIC_KEY = (licenseKeys.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64')
  process.env.BSP_PLUGIN_PUBLIC_KEY = (pluginKeys.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64')
  process.env.BSP_PLUGIN_IMPORT_ROOT = importTmpRoot
})

after(() => {
  if (originalLicensePub === undefined) delete process.env.BSP_LICENSE_PUBLIC_KEY
  else process.env.BSP_LICENSE_PUBLIC_KEY = originalLicensePub
  if (originalPluginPub === undefined) delete process.env.BSP_PLUGIN_PUBLIC_KEY
  else process.env.BSP_PLUGIN_PUBLIC_KEY = originalPluginPub
  if (originalImportRoot === undefined) delete process.env.BSP_PLUGIN_IMPORT_ROOT
  else process.env.BSP_PLUGIN_IMPORT_ROOT = originalImportRoot
  fs.rmSync(workDir, { recursive: true, force: true })
})

describe('issueCommercialOrder', () => {
  it('一键生成有效激活码与可通过真实上传预检的 v2 签名 zip，且不污染源码目录', async () => {
    const result = issueCommercialOrder({
      customer: '测试客户A',
      plugins: ['remote-backup'],
      days: 30,
      licenseKeyPath,
      pluginKeyPath,
      pluginsSourceDir: sourcePluginsDir,
      outDir,
      publisher: 'gsh-official',
    })

    // 原始源码目录不能留下签名文件
    assert.equal(fs.existsSync(path.join(remoteBackupSrc, 'plugin.signature.json')), false)

    // 激活码可解码并验签为 active
    const decoded = decodeLicenseInput(result.activationCode)
    assert.equal(decoded.ok, true)
    if (decoded.ok) {
      const inspected = inspectLicenseFile(decoded.file)
      assert.equal(inspected.state.status, 'active')
      assert.equal(inspected.state.customer, '测试客户A')
      assert.deepEqual(inspected.state.capabilities, ['remote-backup'])
    }

    // 产出的 zip 能直接通过 receivePluginPackage（真实解压 + v2 全文件验签）
    assert.equal(result.packages.length, 1)
    const zipBytes = fs.readFileSync(result.packages[0]!.zipPath)
    const received = await receivePluginPackage(Readable.from([zipBytes]), { ownerId: 'admin', allowExisting: true })
    assert.equal(received.ok, true, received.ok ? '' : received.message)
    if (received.ok) {
      assert.equal(received.analysis.pluginId, 'pro-remote-backup')
      assert.equal(received.analysis.signed, true)
      assert.equal(received.analysis.version, '2.0.0')
    }

    // 交付文案包含激活码与 zip 文件名
    assert.ok(result.handoverText.includes(result.activationCode))
    assert.ok(result.handoverText.includes('pro-remote-backup-v2.0.0.zip'))
  })

  it('pack: false 仅生成激活码与 license.json（适合续期），并兼容空格分隔（PowerShell 未加引号）', () => {
    const result = issueCommercialOrder({
      customer: '续期客户B',
      plugins: ['remote-backup audit-log'],
      licenseKeyPath,
      pluginKeyPath,
      pluginsSourceDir: sourcePluginsDir,
      outDir: noPackOutDir,
      pack: false,
    })
    assert.equal(result.packages.length, 0)
    assert.deepEqual(result.capabilities, ['remote-backup', 'audit-log'])
    assert.equal(fs.existsSync(result.licensePath), true)
    assert.equal(fs.existsSync(result.activationCodePath), true)
    assert.equal(fs.existsSync(result.handoverTextPath), true)
  })
})
