import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { PluginManifest, PluginSignatureV2 } from '../../../shared/contracts/plugin'
import { canonicalizePluginManifest } from '../../../shared/contracts/plugin'

/** 签发与验签均排除的顶层元数据/运行期动态产物（避免旧插件目录内动态文件导致误报篡改） */
const IGNORED_TOP_LEVEL_NAMES = new Set([
  'plugin.signature.json',
  'config.json',
  'state.json',
  'summary.json',
  'plugin.log',
  'archive',
])

/** 代码与可执行扩展名：v2 已签名目录中禁止出现任何未在 files 清单内登记的此类文件 */
const CODE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.sh',
  '.ps1',
  '.bat',
  '.cmd',
  '.exe',
  '.node',
  '.dll',
  '.so',
  '.dylib',
])

export function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex')
}

export function computeManifestSha256(manifest: PluginManifest): string {
  return sha256Hex(Buffer.from(canonicalizePluginManifest(manifest), 'utf8'))
}

function toPosixRelative(pluginDir: string, fullPath: string): string {
  return path.relative(pluginDir, fullPath).split(path.sep).join('/')
}

/**
 * 校验相对路径是否严格指向插件目录内的普通文件（拒绝符号链接与目录穿越）。
 */
export function verifySafeRegularFile(
  pluginDir: string,
  relativePath: string,
): { ok: true, fullPath: string } | { ok: false, message: string } {
  if (!relativePath || path.isAbsolute(relativePath) || /^[A-Za-z]:[\\/]/.test(relativePath)) {
    return { ok: false, message: `文件路径必须是插件目录内的相对路径：${relativePath}` }
  }
  const normalized = path.normalize(relativePath)
  if (normalized.startsWith('..') || normalized.includes(`..${path.sep}`)) {
    return { ok: false, message: `文件路径存在目录穿越：${relativePath}` }
  }
  const fullPath = path.join(pluginDir, normalized)
  let lstat: fs.Stats
  try {
    lstat = fs.lstatSync(fullPath)
  }
  catch {
    return { ok: false, message: `文件不存在：${relativePath}` }
  }
  if (lstat.isSymbolicLink()) {
    return { ok: false, message: `拒绝加载符号链接文件：${relativePath}` }
  }
  if (!lstat.isFile()) {
    return { ok: false, message: `目标不是普通文件：${relativePath}` }
  }
  try {
    const realRoot = fs.realpathSync(pluginDir)
    const realTarget = fs.realpathSync(fullPath)
    if (!realTarget.startsWith(realRoot + path.sep)) {
      return { ok: false, message: `文件真实路径超出插件目录：${relativePath}` }
    }
  }
  catch {
    return { ok: false, message: `无法解析文件真实路径：${relativePath}` }
  }
  return { ok: true, fullPath }
}

/**
 * 递归收集插件目录内全部受控文件的 SHA-256 哈希映射（POSIX 相对路径 → sha256 hex）。
 * 遇到任何符号链接立刻拒绝。
 */
export function collectPluginDirectoryFiles(
  pluginDir: string,
): { ok: true, files: Record<string, string> } | { ok: false, message: string } {
  const entries: Array<[string, string]> = []

  const walk = (dir: string, depth: number): { ok: true } | { ok: false, message: string } => {
    let dirEntries: fs.Dirent[]
    try {
      dirEntries = fs.readdirSync(dir, { withFileTypes: true })
    }
    catch (error) {
      return { ok: false, message: `无法读取插件目录：${error instanceof Error ? error.message : String(error)}` }
    }
    for (const entry of dirEntries) {
      if (depth === 0 && IGNORED_TOP_LEVEL_NAMES.has(entry.name)) {
        continue
      }
      const fullPath = path.join(dir, entry.name)
      const rel = toPosixRelative(pluginDir, fullPath)
      let lstat: fs.Stats
      try {
        lstat = fs.lstatSync(fullPath)
      }
      catch (error) {
        return { ok: false, message: `无法访问文件 ${rel}：${error instanceof Error ? error.message : String(error)}` }
      }
      if (lstat.isSymbolicLink()) {
        return { ok: false, message: `拒绝处理插件目录中的符号链接：${rel}` }
      }
      if (lstat.isDirectory()) {
        const sub = walk(fullPath, depth + 1)
        if (!sub.ok) return sub
        continue
      }
      if (!lstat.isFile()) {
        continue
      }
      const content = fs.readFileSync(fullPath)
      entries.push([rel, sha256Hex(content)])
    }
    return { ok: true }
  }

  const walked = walk(pluginDir, 0)
  if (!walked.ok) {
    return walked
  }
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return { ok: true, files: Object.fromEntries(entries) }
}

/** 原生二进制与动态库后缀：出于跨平台（Docker/Linux/Windows）与安全策略一律禁用 */
const DISALLOWED_NATIVE_EXTENSIONS = new Set([
  '.node',
  '.dll',
  '.so',
  '.dylib',
  '.exe',
])
const VERSIONED_SO_PATTERN = /\.so\.\d+(?:\.\d+)*$/i

/**
 * 扫描插件目录中是否存在禁止的原生二进制扩展或动态链接库文件。
 * 遇到符号链接一并拒绝，防止借软链绕过检测。
 */
export function scanDisallowedNativeBinaries(
  pluginDir: string,
): { ok: true } | { ok: false, files: string[], message: string } {
  const disallowed: string[] = []
  const symlinks: string[] = []

  const walk = (dir: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    }
    catch {
      return
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      const rel = toPosixRelative(pluginDir, fullPath)
      let lstat: fs.Stats
      try {
        lstat = fs.lstatSync(fullPath)
      }
      catch {
        continue
      }
      if (lstat.isSymbolicLink()) {
        symlinks.push(rel)
        continue
      }
      if (lstat.isDirectory()) {
        walk(fullPath)
        continue
      }
      if (!lstat.isFile()) {
        continue
      }
      const lower = entry.name.toLowerCase()
      const ext = path.extname(lower)
      if (DISALLOWED_NATIVE_EXTENSIONS.has(ext) || VERSIONED_SO_PATTERN.test(lower)) {
        disallowed.push(rel)
      }
    }
  }

  walk(pluginDir)
  if (symlinks.length > 0) {
    return {
      ok: false,
      files: symlinks,
      message: `拒绝加载插件目录中的符号链接：${symlinks.slice(0, 5).join('、')}`,
    }
  }
  if (disallowed.length > 0) {
    return {
      ok: false,
      files: disallowed,
      message: `出于跨平台与安全策略，插件包禁止包含原生二进制或动态链接库文件（${disallowed.slice(0, 5).join('、')}），仅支持纯 ESM/JS 脚本。`,
    }
  }
  return { ok: true }
}

/**
 * 校验已通过 Ed25519 签名的插件目录完整性：
 * 1. 清单规范化哈希匹配；
 * 2. 入口文件非软链、路径不越界且必须包含在签名文件清单中；
 * 3. 清单中登记的每一个文件均存在、非软链且 SHA-256 严格一致；
 * 4. 目录中不允许出现未登记的额外代码/可执行文件。
 */
export function verifyPluginDirectoryIntegrity(
  pluginDir: string,
  manifest: PluginManifest,
  signature: PluginSignatureV2,
): { ok: true } | { ok: false, message: string } {
  const actualManifestHash = computeManifestSha256(manifest)
  if (actualManifestHash !== signature.manifestSha256) {
    return { ok: false, message: '插件清单哈希与签名不符：plugin.json 可能已被篡改。' }
  }

  const entryPosix = path.normalize(manifest.entry).split(path.sep).join('/')
  const entryCheck = verifySafeRegularFile(pluginDir, manifest.entry)
  if (!entryCheck.ok) {
    return { ok: false, message: `入口文件校验失败：${entryCheck.message}` }
  }
  if (!(entryPosix in signature.files)) {
    return { ok: false, message: `签名文件清单未覆盖入口文件：${entryPosix}` }
  }

  const current = collectPluginDirectoryFiles(pluginDir)
  if (!current.ok) {
    return current
  }

  for (const [relPath, expectedHash] of Object.entries(signature.files)) {
    const fileCheck = verifySafeRegularFile(pluginDir, relPath)
    if (!fileCheck.ok) {
      return { ok: false, message: `签名文件校验失败：${fileCheck.message}` }
    }
    const actualHash = current.files[relPath]
    if (!actualHash || actualHash !== expectedHash) {
      return { ok: false, message: `插件文件 ${relPath} 完整性校验失败：内容可能已被篡改。` }
    }
  }

  for (const relPath of Object.keys(current.files)) {
    if (relPath in signature.files) {
      continue
    }
    const ext = path.extname(relPath).toLowerCase()
    if (CODE_EXTENSIONS.has(ext)) {
      return { ok: false, message: `检测到未签名的额外代码/可执行文件：${relPath}` }
    }
  }

  return { ok: true }
}
