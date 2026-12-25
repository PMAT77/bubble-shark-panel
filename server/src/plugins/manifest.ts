import type { PluginCapability, PluginKind, PluginManifest } from '../../../shared/contracts/plugin'
import fs from 'node:fs'
import path from 'node:path'
import { verify as verifySignature } from 'node:crypto'
import {
  canonicalizePluginSignaturePayloadV2,
  checkPluginApiCompatibility,
  isDangerousPluginCapability,
  OFFICIAL_ONLY_PLUGIN_CAPABILITIES,
  OFFICIAL_PLUGIN_PUBLISHERS,
  PLUGIN_HOST_API_VERSION,
  pluginKindSchema,
  pluginManifestSchema,
  pluginSignatureSchema,
} from '../../../shared/contracts/plugin'
import { loadPluginPublicKeys } from '../shared/license/verify'
import { verifyOfficialBundledPluginIntegrity } from './bundled-plugins'
import { scanDisallowedNativeBinaries, verifyPluginDirectoryIntegrity, verifySafeRegularFile } from './integrity'

/**
 * 单个插件目录的装载与校验。
 *
 * 目录约定：
 * ```text
 * <插件根>/<目录名>/
 *   plugin.json            清单（必需）
 *   plugin.signature.json  签名（commercial 类型必需；version 2 覆盖清单与全部代码文件哈希）
 *   <entry>                入口可执行文件，清单里声明（禁止软链与路径逃逸）
 * ```
 *
 * 校验顺序：清单存在与合法 → 入口存在且非软链/不越界 → API 版本兼容 → 签名与全文件完整性。
 */

export type PluginLoadResult
  = | { ok: true, manifest: PluginManifest, signed: boolean, publisher: string | null, officialTrusted: boolean }
    | { ok: false, message: string }

const MANIFEST_FILE = 'plugin.json'
const SIGNATURE_FILE = 'plugin.signature.json'

/** 入口路径必须是插件目录内的相对路径：拒绝绝对路径与 `..` 逃逸 */
function isSafeRelativeEntry(entry: string): boolean {
  if (path.isAbsolute(entry) || /^[A-Za-z]:[\\/]/.test(entry)) {
    return false
  }
  const normalized = path.normalize(entry)
  return !normalized.startsWith('..') && !normalized.includes(`..${path.sep}`)
}

/**
 * 校验插件签名（强制 v2 全文件哈希校验，拒绝仅签清单的旧 v1 签名）。
 */
function verifyPluginSignature(
  pluginDir: string,
  manifest: PluginManifest,
): { ok: true, publisher: string } | { ok: false, message: string } {
  const signaturePath = path.join(pluginDir, SIGNATURE_FILE)
  if (!fs.existsSync(signaturePath)) {
    return {
      ok: false,
      message: `商业插件缺少 ${SIGNATURE_FILE}：该文件由发布方随插件提供，缺失或丢失时应重新获取插件包。`,
    }
  }
  const sigFileCheck = verifySafeRegularFile(pluginDir, SIGNATURE_FILE)
  if (!sigFileCheck.ok) {
    return { ok: false, message: `${SIGNATURE_FILE} 校验失败：${sigFileCheck.message}` }
  }

  let parsedRaw: unknown
  try {
    parsedRaw = JSON.parse(fs.readFileSync(signaturePath, 'utf8'))
  }
  catch {
    return { ok: false, message: `${SIGNATURE_FILE} 不是合法的 JSON。` }
  }

  const parsed = pluginSignatureSchema.safeParse(parsedRaw)
  if (!parsed.success) {
    return { ok: false, message: `${SIGNATURE_FILE} 格式不正确：缺少插件标识、发布方或签名。` }
  }
  const signature = parsed.data
  if (signature.pluginId !== manifest.id) {
    return {
      ok: false,
      message: `签名中的插件标识（${signature.pluginId}）与清单（${manifest.id}）不一致。`,
    }
  }
  if (signature.version !== 2) {
    return {
      ok: false,
      message: '插件签名格式已过旧（未覆盖代码文件校验），请使用新版签名工具重新签发。',
    }
  }

  const publicKeys = loadPluginPublicKeys()
  if (publicKeys.length === 0) {
    return {
      ok: false,
      message: '此构建未内置插件签名公钥（BSP_PLUGIN_PUBLIC_KEY 或 BSP_LICENSE_PUBLIC_KEY）：无法校验商业插件签名。',
    }
  }

  let signatureValid = false
  try {
    const signedBytes = Buffer.from(
      canonicalizePluginSignaturePayloadV2({
        version: 2,
        pluginId: signature.pluginId,
        publisher: signature.publisher,
        signedAt: signature.signedAt,
        manifestSha256: signature.manifestSha256,
        files: signature.files,
      }),
      'utf8',
    )
    const signatureBytes = Buffer.from(signature.signature, 'base64')
    signatureValid = publicKeys.some((key) => {
      try {
        return verifySignature(null, signedBytes, key, signatureBytes)
      }
      catch {
        return false
      }
    })
  }
  catch {
    signatureValid = false
  }
  if (!signatureValid) {
    return {
      ok: false,
      message: '插件签名校验失败：清单或文件签名不符，或不是本项目的插件包。请向提供方重新获取。',
    }
  }

  const integrity = verifyPluginDirectoryIntegrity(pluginDir, manifest, signature)
  if (!integrity.ok) {
    return { ok: false, message: `插件签名校验失败：${integrity.message}` }
  }
  return { ok: true, publisher: signature.publisher }
}

/** 装载一个插件目录：只读操作，不启动任何进程，也不修改目录内容 */
export function loadPluginDirectory(
  pluginDir: string,
  options: { hostApiVersion?: number } = {},
): PluginLoadResult {
  const manifestPath = path.join(pluginDir, MANIFEST_FILE)
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, message: `目录下没有 ${MANIFEST_FILE}：解压时可能多套了一层目录。` }
  }
  const manifestFileCheck = verifySafeRegularFile(pluginDir, MANIFEST_FILE)
  if (!manifestFileCheck.ok) {
    return { ok: false, message: `${MANIFEST_FILE} 校验失败：${manifestFileCheck.message}` }
  }

  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  }
  catch (error) {
    return { ok: false, message: `${MANIFEST_FILE} 不是合法的 JSON：${error instanceof Error ? error.message : String(error)}` }
  }

  const parsed = pluginManifestSchema.safeParse(raw)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    const where = first?.path.join('.') || MANIFEST_FILE
    return { ok: false, message: `清单字段不合法（${where}）：${first?.message ?? '格式错误'}` }
  }
  const manifest = parsed.data

  if (!isSafeRelativeEntry(manifest.entry)) {
    return { ok: false, message: `入口路径必须是插件目录内的相对路径，当前为：${manifest.entry}` }
  }
  const entryCheck = verifySafeRegularFile(pluginDir, manifest.entry)
  if (!entryCheck.ok) {
    if (entryCheck.message.startsWith('文件不存在')) {
      return { ok: false, message: `清单声明的入口不存在：${manifest.entry}` }
    }
    return { ok: false, message: entryCheck.message }
  }

  // 所有类型（社区 + 商业）均禁止携带原生二进制或动态库扩展，保证四平台安全兼容
  const binaryCheck = scanDisallowedNativeBinaries(pluginDir)
  if (!binaryCheck.ok) {
    return { ok: false, message: binaryCheck.message }
  }

  const compatibility = checkPluginApiCompatibility(
    manifest.apiVersion,
    options.hostApiVersion ?? PLUGIN_HOST_API_VERSION,
  )
  if (!compatibility.ok) {
    return { ok: false, message: compatibility.message }
  }

  const checkOfficialTrust = (signed: boolean, publisher: string | null): { ok: true, officialTrusted: boolean } | { ok: false, message: string } => {
    const signedByOfficial = Boolean(signed && publisher && OFFICIAL_PLUGIN_PUBLISHERS.has(publisher))
    const matchedBundled = signedByOfficial ? false : verifyOfficialBundledPluginIntegrity(pluginDir, manifest.id)
    const officialTrusted = signedByOfficial || matchedBundled
    const requiresOfficial = manifest.capabilities.some(cap => (OFFICIAL_ONLY_PLUGIN_CAPABILITIES as readonly string[]).includes(cap))
    if (requiresOfficial && !officialTrusted) {
      return {
        ok: false,
        message: '仅官方签名或同源内置插件可申请受控原生守护进程托管能力（daemon:managed-binary）。',
      }
    }
    return { ok: true, officialTrusted }
  }

  if (manifest.kind === 'commercial') {
    const signature = verifyPluginSignature(pluginDir, manifest)
    if (!signature.ok) {
      return { ok: false, message: signature.message }
    }
    const trust = checkOfficialTrust(true, signature.publisher)
    if (!trust.ok) {
      return { ok: false, message: trust.message }
    }
    return { ok: true, manifest, signed: true, publisher: signature.publisher, officialTrusted: trust.officialTrusted }
  }

  // 社区插件允许未签名，但带签名时同样校验（签错了要报错，而不是当作没签名放过）
  const signaturePath = path.join(pluginDir, SIGNATURE_FILE)
  if (fs.existsSync(signaturePath)) {
    const signature = verifyPluginSignature(pluginDir, manifest)
    if (!signature.ok) {
      return { ok: false, message: `签名存在问题：${signature.message}` }
    }
    const trust = checkOfficialTrust(true, signature.publisher)
    if (!trust.ok) {
      return { ok: false, message: trust.message }
    }
    return { ok: true, manifest, signed: true, publisher: signature.publisher, officialTrusted: trust.officialTrusted }
  }
  const trust = checkOfficialTrust(false, null)
  if (!trust.ok) {
    return { ok: false, message: trust.message }
  }
  return { ok: true, manifest, signed: false, publisher: null, officialTrusted: trust.officialTrusted }
}

export interface PluginCapabilitySummary {
  capabilities: PluginCapability[]
  hasDangerousCapabilities: boolean
}

/** 汇总插件申请的能力，供界面提示「这个插件能干什么」 */
export function summarizePluginCapabilities(manifest: PluginManifest): PluginCapabilitySummary {
  const capabilities = [...manifest.capabilities]
  return {
    capabilities,
    hasDangerousCapabilities: capabilities.some(isDangerousPluginCapability),
  }
}

/** 清单里的类型字段是否合法（供扫描时快速过滤明显放错的目录） */
export function isSupportedPluginKind(value: unknown): value is PluginKind {
  return pluginKindSchema.safeParse(value).success
}
