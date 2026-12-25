#!/usr/bin/env node
/**
 * 为插件目录签发 `plugin.signature.json`（v2 全文件哈希签名，离线工具，私有环境执行）。
 *
 * v2 签名覆盖：规范化 `plugin.json` SHA-256 + 插件目录内全部受控文件的 SHA-256 清单，
 * 防止「保留原清单、替换 plugin.mjs」绕过验签。
 *
 * 用法：
 *   pnpm exec tsx scripts/plugins/sign-plugin.ts --dir docs_local/commercial/plugins/remote-backup \
 *     --key ~/.bsp-license-keys/plugin-private.bsp-key \
 *     [--publisher bsp-official] [--force]
 */
import { createPrivateKey, sign as signPayload } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import {
  canonicalizePluginSignaturePayloadV2,
  pluginManifestSchema,
  pluginSignatureV2Schema,
} from '../../shared/contracts/plugin.ts'
import {
  collectPluginDirectoryFiles,
  computeManifestSha256,
} from '../../server/src/plugins/integrity.ts'

const SIGNATURE_FILE = 'plugin.signature.json'

export type SignPluginResult
  = | {
    ok: true
    outputPath: string
    pluginId: string
    pluginName: string
    kind: string
    capabilities: string[]
    publisher: string
    fileCount: number
  }
    | { ok: false, message: string }

export interface SignPluginOptions {
  pluginDir: string
  keyPath: string
  publisher?: string
  force?: boolean
}

/** 签发一个插件目录（v2 全文件哈希）；返回结构化结果，不打印、不退出 */
export function signPluginDirectory(options: SignPluginOptions): SignPluginResult {
  const pluginDir = path.resolve(options.pluginDir)
  const manifestPath = path.join(pluginDir, 'plugin.json')
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, message: `目录下没有 plugin.json：${pluginDir}` }
  }
  if (!fs.existsSync(options.keyPath)) {
    return { ok: false, message: `私钥不存在：${options.keyPath}。先在离线环境运行 generate-keypair.ts。` }
  }

  let manifestRaw: unknown
  try {
    manifestRaw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  }
  catch (error) {
    return { ok: false, message: `plugin.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}` }
  }

  const parsed = pluginManifestSchema.safeParse(manifestRaw)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    return {
      ok: false,
      message: `清单字段不合法（${first?.path.join('.') || 'plugin.json'}）：${first?.message ?? '格式错误'}`,
    }
  }
  const manifest = parsed.data

  const collected = collectPluginDirectoryFiles(pluginDir)
  if (!collected.ok) {
    return { ok: false, message: collected.message }
  }
  const manifestSha256 = computeManifestSha256(manifest)

  let privateKey
  try {
    privateKey = createPrivateKey(fs.readFileSync(options.keyPath, 'utf8'))
  }
  catch (error) {
    return { ok: false, message: `私钥无法解析：${error instanceof Error ? error.message : String(error)}` }
  }

  const publisher = options.publisher?.trim() || 'gsh-official'
  const signedAt = new Date().toISOString()
  const unsignedPayload = {
    version: 2 as const,
    pluginId: manifest.id,
    publisher,
    signedAt,
    manifestSha256,
    files: collected.files,
  }
  const signature = signPayload(
    null,
    Buffer.from(canonicalizePluginSignaturePayloadV2(unsignedPayload), 'utf8'),
    privateKey,
  ).toString('base64')

  const file = pluginSignatureV2Schema.parse({
    ...unsignedPayload,
    signature,
  })

  const outputPath = path.join(pluginDir, SIGNATURE_FILE)
  if (!options.force && fs.existsSync(outputPath)) {
    return { ok: false, message: `签名文件已存在：${outputPath}（加 --force 覆盖；覆盖后旧签名立即失效）` }
  }
  fs.writeFileSync(outputPath, `${JSON.stringify(file, null, 2)}\n`, 'utf8')

  return {
    ok: true,
    outputPath,
    pluginId: manifest.id,
    pluginName: manifest.name,
    kind: manifest.kind,
    capabilities: manifest.capabilities,
    publisher,
    fileCount: Object.keys(collected.files).length,
  }
}

interface CliArgs extends SignPluginOptions {}

function fail(message: string): never {
  console.error(`[sign-plugin] ${message}`)
  process.exit(1)
}

function parseArgs(argv: string[]): CliArgs {
  const values: Record<string, string> = {}
  let force = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--force') {
      force = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      console.log('用法：pnpm exec tsx scripts/plugins/sign-plugin.ts --dir <插件目录> --key <私钥> [--publisher 名称] [--force]')
      process.exit(0)
    }
    if (!arg.startsWith('--')) {
      fail(`无法识别的参数：${arg}`)
    }
    const key = arg.slice(2)
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) {
      fail(`参数 --${key} 缺少取值`)
    }
    values[key] = value
    index += 1
  }
  if (!values.dir || !values.key) {
    fail('必须提供 --dir 与 --key（--help 查看用法）')
  }
  return {
    pluginDir: path.resolve(values.dir),
    keyPath: path.resolve(values.key),
    publisher: values.publisher,
    force,
  }
}

/** 仅在作为脚本直接运行时执行 CLI（被测试 import 时不动） */
if (process.argv[1] && /sign-plugin\.(ts|js|mjs)$/.test(process.argv[1])) {
  const args = parseArgs(process.argv.slice(2))
  const result = signPluginDirectory(args)
  if (!result.ok) {
    fail(result.message)
  }
  console.log('[sign-plugin] 已签发（v2 全文件完整性签名）')
  console.log(`  插件：${result.pluginName}（${result.pluginId}）`)
  console.log(`  类型：${result.kind}`)
  console.log(`  能力：${result.capabilities.join('、') || '（无）'}`)
  console.log(`  发布方：${result.publisher}`)
  console.log(`  已覆盖文件数：${result.fileCount}`)
  console.log(`  文件：${result.outputPath}`)
  console.log('')
  if (result.kind !== 'commercial') {
    console.log('[sign-plugin] 注意：这是社区插件，签名可选（但带签名时同样会被校验）。')
  }
  console.log('[sign-plugin] 提醒：清单或任何代码文件改动后必须重新签发，否则面板会以「签名校验失败」拒绝装载。')
}
