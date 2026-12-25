#!/usr/bin/env node
/**
 * 5 秒一键出单脚本（离线工具，私有环境执行）。
 *
 * 一次命令同时完成：
 *   1. 签发 `license.json` 与紧凑单行激活码 `activation-code.txt`（`bsp_lic_...`）；
 *   2. 将选中的商业插件复制到临时目录 → 写入 v2 全文件签名 → 打包成标准 `.zip`（不污染源码目录）；
 *   3. 生成可直接发给客户的「交付文案.txt」并在终端打印。
 *
 * 用法：
 *   pnpm exec tsx scripts/license/issue-order.ts \
 *     --customer "星河社区" \
 *     --plugins remote-backup,audit-log \
 *     --days 365 \
 *     [--fingerprint gsh-xxx] [--note "订单 2026-001"] [--no-pack] [--force]
 */
import { createPrivateKey, sign as signPayload } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { crc32, deflateRawSync } from 'node:zlib'
import {
  canonicalizeLicensePayload,
  encodeLicenseActivationCode,
  licenseCapabilitySchema,
  licenseFileSchema,
  licensePayloadSchema,
  type LicenseCapability,
} from '../../shared/contracts/license.ts'
import { signPluginDirectory } from '../plugins/sign-plugin.ts'

const PLUGIN_CAPABILITY_ALIAS: Record<string, { capability: LicenseCapability, dirName: string }> = {
  'remote-backup': { capability: 'remote-backup', dirName: 'remote-backup' },
  'pro-remote-backup': { capability: 'remote-backup', dirName: 'remote-backup' },
  'audit-log': { capability: 'audit-log', dirName: 'audit-log' },
  'pro-audit-log': { capability: 'audit-log', dirName: 'audit-log' },
  'multi-node': { capability: 'multi-node', dirName: 'multi-node' },
  'pro-multi-node': { capability: 'multi-node', dirName: 'multi-node' },
  'advanced-rbac': { capability: 'advanced-rbac', dirName: 'advanced-rbac' },
  'pro-advanced-rbac': { capability: 'advanced-rbac', dirName: 'advanced-rbac' },
}

const IGNORED_ENTRY_NAMES = new Set(['.git', '.DS_Store', 'node_modules', 'plugin-data', 'state.json', 'config.json'])

export interface IssueOrderOptions {
  customer: string
  plugins: string[]
  days?: number
  expires?: string
  fingerprint?: string
  note?: string
  licenseKeyPath?: string
  pluginKeyPath?: string
  pluginsSourceDir?: string
  outDir?: string
  publisher?: string
  pack?: boolean
  force?: boolean
}

export interface PackedPluginArtifact {
  pluginId: string
  pluginName: string
  version: string
  zipPath: string
}

export interface IssueOrderResult {
  outDir: string
  licensePath: string
  activationCodePath: string
  handoverTextPath: string
  activationCode: string
  handoverText: string
  capabilities: LicenseCapability[]
  expiresAt: string | null
  packages: PackedPluginArtifact[]
}

/** 纯 Node.js 内置模块写入标准 ZIP（UTF-8 + DEFLATE + POSIX 路径，零外部依赖） */
function createZipFromDirectory(sourceDir: string, rootFolderName: string): Buffer {
  const entries: Array<{ name: string, data: Buffer }> = []

  const walk = (currentDir: string, relPrefix: string) => {
    const items = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const item of items) {
      if (item.isSymbolicLink()) {
        throw new Error(`插件目录包含符号链接，拒绝打包：${path.join(currentDir, item.name)}`)
      }
      const fullPath = path.join(currentDir, item.name)
      const relPath = relPrefix ? `${relPrefix}/${item.name}` : item.name
      if (item.isDirectory()) {
        walk(fullPath, relPath)
      }
      else if (item.isFile()) {
        entries.push({
          name: `${rootFolderName}/${relPath}`,
          data: fs.readFileSync(fullPath),
        })
      }
    }
  }
  walk(sourceDir, '')

  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const rawBuf = entry.data
    const compressedBuf = deflateRawSync(rawBuf, { level: 6 })
    const crc = crc32(rawBuf) >>> 0

    // Local file header (30 bytes + name)
    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034B50, 0)
    localHeader.writeUInt16LE(20, 4) // version needed
    localHeader.writeUInt16LE(0x0800, 6) // UTF-8 flag
    localHeader.writeUInt16LE(8, 8) // DEFLATE
    localHeader.writeUInt16LE(0, 10) // mod time
    localHeader.writeUInt16LE(0x5421, 12) // mod date (固定值保证输出稳定)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(compressedBuf.length, 18)
    localHeader.writeUInt32LE(rawBuf.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localParts.push(localHeader, nameBuf, compressedBuf)

    // Central directory header (46 bytes + name)
    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014B50, 0)
    centralHeader.writeUInt16LE(20, 4) // version made by
    centralHeader.writeUInt16LE(20, 6) // version needed
    centralHeader.writeUInt16LE(0x0800, 8) // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10) // DEFLATE
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(0x5421, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(compressedBuf.length, 20)
    centralHeader.writeUInt32LE(rawBuf.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30) // extra length
    centralHeader.writeUInt16LE(0, 32) // comment length
    centralHeader.writeUInt16LE(0, 34) // disk number
    centralHeader.writeUInt16LE(0, 36) // internal attrs
    centralHeader.writeUInt32LE(0, 38) // external attrs
    centralHeader.writeUInt32LE(offset, 42)

    centralParts.push(centralHeader, nameBuf)
    offset += localHeader.length + nameBuf.length + compressedBuf.length
  }

  const centralDirSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const endRecord = Buffer.alloc(22)
  endRecord.writeUInt32LE(0x06054B50, 0)
  endRecord.writeUInt16LE(0, 4)
  endRecord.writeUInt16LE(0, 6)
  endRecord.writeUInt16LE(entries.length, 8)
  endRecord.writeUInt16LE(entries.length, 10)
  endRecord.writeUInt32LE(centralDirSize, 12)
  endRecord.writeUInt32LE(offset, 16)
  endRecord.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, ...centralParts, endRecord])
}

function copyCleanPluginDir(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true })
  for (const item of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (IGNORED_ENTRY_NAMES.has(item.name) || item.name === 'plugin.signature.json' || item.name.endsWith('.log')) {
      continue
    }
    const srcPath = path.join(srcDir, item.name)
    const dstPath = path.join(dstDir, item.name)
    if (item.isDirectory()) {
      copyCleanPluginDir(srcPath, dstPath)
    }
    else if (item.isFile()) {
      fs.copyFileSync(srcPath, dstPath)
    }
  }
}

function sanitizeFileSegment(raw: string): string {
  const cleaned = raw.trim().replace(/[<>:"/\\|?*\s]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  return cleaned || 'customer'
}

export function issueCommercialOrder(options: IssueOrderOptions): IssueOrderResult {
  const customer = options.customer.trim()
  if (!customer) {
    throw new Error('客户名称不能为空（--customer）')
  }
  if (options.plugins.length === 0) {
    throw new Error('请至少指定一个插件或授权能力（--plugins remote-backup,audit-log）')
  }
  if (options.days !== undefined && options.expires) {
    throw new Error('--days 与 --expires 只能指定一个')
  }

  const defaultKeysDir = path.join(os.homedir(), '.bsp-license-keys')
  const licenseKeyPath = path.resolve(options.licenseKeyPath ?? path.join(defaultKeysDir, 'license-private.bsp-key'))
  const candidatePluginKey = path.resolve(options.pluginKeyPath ?? path.join(defaultKeysDir, 'plugin-private.bsp-key'))
  const resolvedPluginKeyPath = fs.existsSync(candidatePluginKey) ? candidatePluginKey : licenseKeyPath
  const pluginsSourceDir = path.resolve(options.pluginsSourceDir ?? path.join(process.cwd(), 'docs_local', 'commercial', 'plugins'))
  const publisher = options.publisher?.trim() || 'gsh-official'
  const shouldPack = options.pack !== false

  if (!fs.existsSync(licenseKeyPath)) {
    throw new Error(`授权私钥不存在：${licenseKeyPath}。请先运行 generate-keypair.ts。`)
  }

  const capabilities: LicenseCapability[] = []
  const pluginDirNames: string[] = []
  for (const rawItem of options.plugins) {
    // 兼容 Windows PowerShell 未加引号时把 `a,b` 展开成 `"a b"` 的情况
    for (const token of rawItem.split(/[\s,]+/).map(s => s.trim()).filter(Boolean)) {
      const mapped = PLUGIN_CAPABILITY_ALIAS[token]
      if (!mapped) {
        const known = licenseCapabilitySchema.options.join('、')
        throw new Error(`无法识别的插件/能力「${token}」，可选值：${known}`)
      }
      if (!capabilities.includes(mapped.capability)) capabilities.push(mapped.capability)
      if (!pluginDirNames.includes(mapped.dirName)) pluginDirNames.push(mapped.dirName)
    }
  }

  const issuedAt = new Date()
  const expiresAtDate = options.expires
    ? new Date(options.expires)
    : options.days
      ? new Date(issuedAt.getTime() + options.days * 24 * 60 * 60 * 1000)
      : null
  if (expiresAtDate && Number.isNaN(expiresAtDate.getTime())) {
    throw new Error(`到期时间无法解析：${options.expires ?? ''}`)
  }
  if (expiresAtDate && expiresAtDate.getTime() <= issuedAt.getTime()) {
    throw new Error('到期时间必须晚于当前时间')
  }

  const dateStamp = `${issuedAt.getFullYear()}${String(issuedAt.getMonth() + 1).padStart(2, '0')}${String(issuedAt.getDate()).padStart(2, '0')}`
  const outDir = path.resolve(
    options.outDir ?? path.join(process.cwd(), 'docs_local', 'commercial', 'orders', `${dateStamp}-${sanitizeFileSegment(customer)}`),
  )
  if (!options.force && fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0) {
    throw new Error(`输出目录已存在且非空：${outDir}（加 --force 覆盖）`)
  }

  const payload = licensePayloadSchema.parse({
    version: 1,
    customer,
    capabilities,
    issuedAt: issuedAt.toISOString(),
    expiresAt: expiresAtDate ? expiresAtDate.toISOString() : null,
    fingerprint: options.fingerprint?.trim() || null,
    ...(options.note?.trim() ? { note: options.note.trim() } : {}),
  })

  const licensePrivateKey = createPrivateKey(fs.readFileSync(licenseKeyPath, 'utf8'))
  const signature = signPayload(null, Buffer.from(canonicalizeLicensePayload(payload), 'utf8'), licensePrivateKey).toString('base64')
  const file = licenseFileSchema.parse({ payload, signature })
  const activationCode = encodeLicenseActivationCode(file)

  fs.mkdirSync(outDir, { recursive: true })
  const licensePath = path.join(outDir, 'license.json')
  const activationCodePath = path.join(outDir, 'activation-code.txt')
  fs.writeFileSync(licensePath, `${JSON.stringify(file, null, 2)}\n`, 'utf8')
  fs.writeFileSync(activationCodePath, `${activationCode}\n`, 'utf8')

  const packages: PackedPluginArtifact[] = []
  if (shouldPack) {
    const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-issue-order-'))
    try {
      for (const dirName of pluginDirNames) {
        const srcDir = path.join(pluginsSourceDir, dirName)
        const manifestPath = path.join(srcDir, 'plugin.json')
        if (!fs.existsSync(manifestPath)) {
          throw new Error(`未找到商业插件源码目录：${srcDir}（可用 --plugins-source 指定路径或加 --no-pack 仅出激活码）`)
        }
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { id: string, name: string, version: string }
        const stageDir = path.join(tempBase, manifest.id)
        copyCleanPluginDir(srcDir, stageDir)

        const signed = signPluginDirectory({
          pluginDir: stageDir,
          keyPath: resolvedPluginKeyPath,
          publisher,
          force: true,
        })
        if (!signed.ok) {
          throw new Error(`签发插件「${manifest.id}」失败：${signed.message}`)
        }

        const zipBuffer = createZipFromDirectory(stageDir, manifest.id)
        const zipFileName = `${manifest.id}-v${manifest.version}.zip`
        const zipPath = path.join(outDir, zipFileName)
        fs.writeFileSync(zipPath, zipBuffer)
        packages.push({
          pluginId: manifest.id,
          pluginName: manifest.name,
          version: manifest.version,
          zipPath,
        })
      }
    }
    finally {
      fs.rmSync(tempBase, { recursive: true, force: true })
    }
  }

  const expiryText = payload.expiresAt ? payload.expiresAt.slice(0, 10) : '永久'
  const packageListText = packages.length > 0
    ? packages.map(pkg => `- ${path.basename(pkg.zipPath)}（${pkg.pluginName} v${pkg.version}）`).join('\n')
    : '（本次仅续期/签发授权码，无需重复导入插件包）'

  const handoverText = [
    `【BubbleSharkPanel 商业插件交付】`,
    `客户：${customer}`,
    `开通能力：${capabilities.join('、')}`,
    `有效期：${expiryText}`,
    payload.fingerprint ? `绑定设备指纹：${payload.fingerprint}` : '绑定设备：不绑定（可自由换机）',
    '',
    '1. 激活授权（3 秒完成）：',
    '打开面板「插件管理」→ 点击右上角「激活授权」→ 粘贴下方整串激活码并点击「验证并激活」：',
    activationCode,
    '',
    '2. 导入插件包：',
    '在「插件管理」点击右上角「导入插件包」，上传随消息附带的 .zip 文件，核对后启用即可：',
    packageListText,
    '',
    '说明：授权校验完全离线，不影响面板核心功能与已运行的游戏实例。',
  ].join('\n')

  const handoverTextPath = path.join(outDir, '给客户的交付文案.txt')
  fs.writeFileSync(handoverTextPath, `${handoverText}\n`, 'utf8')

  return {
    outDir,
    licensePath,
    activationCodePath,
    handoverTextPath,
    activationCode,
    handoverText,
    capabilities,
    expiresAt: payload.expiresAt,
    packages,
  }
}

function fail(message: string): never {
  console.error(`[issue-order] ${message}`)
  process.exit(1)
}

function parseCliArgs(argv: string[]): IssueOrderOptions {
  const values: Record<string, string> = {}
  let pack = true
  let force = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--no-pack') {
      pack = false
      continue
    }
    if (arg === '--force') {
      force = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      console.log('用法：pnpm exec tsx scripts/license/issue-order.ts --customer <客户> --plugins remote-backup,audit-log [--days N | --expires ISO] [--fingerprint gsh-xxx] [--note 备注] [--license-key 私钥] [--plugin-key 插件私钥] [--plugins-source 源码目录] [--out-dir 输出目录] [--no-pack] [--force]')
      process.exit(0)
    }
    if (!arg.startsWith('--')) {
      fail(`无法识别的参数：${arg}`)
    }
    const key = arg.slice(2)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) {
      fail(`参数 --${key} 缺少取值`)
    }
    values[key] = value
    i += 1
  }
  if (!values.customer || !values.plugins) {
    fail('必须提供 --customer 与 --plugins（--help 查看用法）')
  }
  const days = values.days === undefined ? undefined : Number.parseInt(values.days, 10)
  if (values.days !== undefined && (!Number.isInteger(days) || (days as number) <= 0)) {
    fail('--days 必须是正整数')
  }
  return {
    customer: values.customer,
    plugins: values.plugins.split(/[\s,]+/).map(s => s.trim()).filter(Boolean),
    days,
    expires: values.expires,
    fingerprint: values.fingerprint,
    note: values.note,
    licenseKeyPath: values['license-key'],
    pluginKeyPath: values['plugin-key'],
    pluginsSourceDir: values['plugins-source'],
    outDir: values['out-dir'],
    publisher: values.publisher,
    pack,
    force,
  }
}

if (process.argv[1] && /issue-order\.(ts|js|mjs)$/.test(process.argv[1])) {
  try {
    const result = issueCommercialOrder(parseCliArgs(process.argv.slice(2)))
    console.log(`[issue-order] 出单完成！交付目录：${result.outDir}`)
    console.log(`  - license.json：${result.licensePath}`)
    console.log(`  - 激活码文件：${result.activationCodePath}`)
    console.log(`  - 交付文案：${result.handoverTextPath}`)
    for (const pkg of result.packages) {
      console.log(`  - 插件包：${pkg.zipPath}`)
    }
    console.log('\n---------------- 直接复制下方内容发给客户 ----------------\n')
    console.log(result.handoverText)
    console.log('\n----------------------------------------------------------')
  }
  catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
}
