import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveRepoRoot } from '../shared/repo-root'
import { collectPluginDirectoryFiles } from './integrity'
import { resolvePluginsRoot } from './registry'

/**
 * 随面板附带的官方示例与功能插件清单。
 *
 * 打包阶段（`build-server.mjs` / `build-native-release.mjs` / Dockerfile / Desktop）会把下列文件
 * 一并复制到服务端产物旁的 `bundled-plugins/<dirName>/`；面板启动时自动同步到数据目录 `plugins/`。
 */
export interface BundledPluginSpec {
  id: string
  dirName: string
  files: readonly string[]
  /** 是否为官方同源受信任插件（运行时全文件 SHA-256 与随包源一致时授予官方特权） */
  officialTrusted?: boolean
}

export const BUNDLED_PLUGINS: readonly BundledPluginSpec[] = [
  {
    id: 'example-audit-reporter',
    dirName: 'audit-reporter',
    files: ['plugin.json', 'plugin.mjs', 'README.md'],
  },
  {
    id: 'official-easytier',
    dirName: 'official-easytier',
    files: ['plugin.json', 'plugin.mjs', 'README.md'],
    officialTrusted: true,
  },
  {
    id: 'official-frp',
    dirName: 'official-frp',
    files: ['plugin.json', 'plugin.mjs', 'README.md'],
    officialTrusted: true,
  },
]

/**
 * 校验目标插件目录是否与随包同源的官方受信任插件 100% 字节一致。
 * 防止攻击者修改数据目录中的官方插件代码以窃取 daemon:managed-binary 特权。
 */
export function verifyOfficialBundledPluginIntegrity(
  pluginDir: string,
  pluginId: string,
  sourceRootOverride?: string,
): boolean {
  const spec = BUNDLED_PLUGINS.find(item => item.id === pluginId && item.officialTrusted === true)
  if (!spec) {
    return false
  }
  const sourceDir = resolveBundledPluginSourceDir(spec.dirName, sourceRootOverride)
  if (!sourceDir) {
    return false
  }
  const expected = collectPluginDirectoryFiles(sourceDir)
  const actual = collectPluginDirectoryFiles(pluginDir)
  if (!expected.ok || !actual.ok) {
    return false
  }
  const expectedEntries = Object.entries(expected.files)
  const actualEntries = Object.entries(actual.files)
  if (expectedEntries.length !== actualEntries.length) {
    return false
  }
  for (const [relPath, expectedHash] of expectedEntries) {
    if (actual.files[relPath] !== expectedHash) {
      return false
    }
  }
  return true
}

const BUNDLED_STATE_FILE = '.bundled-seeded.json'

interface BundledSeedState {
  version: 1
  seeded: Record<string, string>
  dismissed: string[]
}

function readBundledState(pluginsRoot: string): BundledSeedState {
  const filePath = path.join(pluginsRoot, BUNDLED_STATE_FILE)
  try {
    if (!fs.existsSync(filePath)) {
      return { version: 1, seeded: {}, dismissed: [] }
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<BundledSeedState>
    return {
      version: 1,
      seeded: parsed.seeded && typeof parsed.seeded === 'object' ? { ...parsed.seeded } : {},
      dismissed: Array.isArray(parsed.dismissed)
        ? parsed.dismissed.filter((item): item is string => typeof item === 'string')
        : [],
    }
  }
  catch {
    return { version: 1, seeded: {}, dismissed: [] }
  }
}

function writeBundledState(pluginsRoot: string, state: BundledSeedState): void {
  fs.mkdirSync(pluginsRoot, { recursive: true })
  const normalized: BundledSeedState = {
    version: 1,
    seeded: state.seeded,
    dismissed: [...new Set(state.dismissed)].sort(),
  }
  fs.writeFileSync(
    path.join(pluginsRoot, BUNDLED_STATE_FILE),
    `${JSON.stringify(normalized, null, 2)}\n`,
    'utf8',
  )
}

function isBundledPluginId(pluginId: string): boolean {
  return BUNDLED_PLUGINS.some(spec => spec.id === pluginId)
}

/** 记录用户主动卸载了随包插件，避免下次重启又强行装回 */
export function markBundledPluginDismissed(pluginId: string, pluginsRoot: string = resolvePluginsRoot()): void {
  if (!isBundledPluginId(pluginId)) return
  try {
    const state = readBundledState(pluginsRoot)
    if (!state.dismissed.includes(pluginId)) {
      state.dismissed.push(pluginId)
    }
    delete state.seeded[pluginId]
    writeBundledState(pluginsRoot, state)
  }
  catch {
    // 记账失败不影响卸载主流程
  }
}

/** 用户手动重新导入随包插件后清除卸载标记 */
export function clearBundledPluginDismissed(pluginId: string, pluginsRoot: string = resolvePluginsRoot()): void {
  if (!isBundledPluginId(pluginId)) return
  try {
    const state = readBundledState(pluginsRoot)
    const next = state.dismissed.filter(item => item !== pluginId)
    if (next.length !== state.dismissed.length) {
      state.dismissed = next
      writeBundledState(pluginsRoot, state)
    }
  }
  catch {
    // 忽略非关键状态文件写入异常
  }
}

/** 依次探测随包插件源目录：打包同级目录 → dist-server/bundled-plugins → 仓库 examples/plugins */
export function resolveBundledPluginSourceDir(dirName: string, sourceRootOverride?: string): string | null {
  const candidates: string[] = []
  if (sourceRootOverride) {
    candidates.push(path.join(path.resolve(sourceRootOverride), dirName))
  }
  else {
    const moduleDir = path.dirname(fileURLToPath(import.meta.url))
    const repoRoot = resolveRepoRoot()
    candidates.push(
      path.resolve(moduleDir, 'bundled-plugins', dirName),
      path.join(repoRoot, 'dist-server', 'bundled-plugins', dirName),
      path.join(repoRoot, 'examples', 'plugins', dirName),
    )
  }
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'plugin.json'))) {
      return dir
    }
  }
  return null
}

function readManifestMeta(dir: string): { id: string, version: string } | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')) as { id?: unknown, version?: unknown }
    if (typeof raw.id === 'string' && raw.id.trim() && typeof raw.version === 'string' && raw.version.trim()) {
      return { id: raw.id.trim(), version: raw.version.trim() }
    }
    return null
  }
  catch {
    return null
  }
}

function findInstalledDirById(pluginsRoot: string, pluginId: string): string | null {
  if (!fs.existsSync(pluginsRoot)) return null
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(pluginsRoot, { withFileTypes: true })
  }
  catch {
    return null
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const fullPath = path.join(pluginsRoot, entry.name)
    const meta = readManifestMeta(fullPath)
    if (meta && meta.id === pluginId) {
      return fullPath
    }
  }
  return null
}

function copyControlledFiles(sourceDir: string, targetDir: string, files: readonly string[]): void {
  fs.mkdirSync(targetDir, { recursive: true })
  for (const fileName of files) {
    const src = path.join(sourceDir, fileName)
    if (!fs.existsSync(src)) continue
    const dest = path.join(targetDir, fileName)
    fs.copyFileSync(src, dest)
  }
}

export interface EnsureBundledPluginsOptions {
  pluginsRoot?: string
  sourceRootOverride?: string
  onLog?: (message: string) => void
}

export interface EnsureBundledPluginsResult {
  installed: string[]
  updated: string[]
  skipped: string[]
}

/**
 * 在面板启动时确保随包附带的示例插件就位（默认停用，尊重用户主动卸载，且不覆盖用户自定义版本）。
 */
export function ensureBundledPluginsInstalled(
  options: EnsureBundledPluginsOptions = {},
): EnsureBundledPluginsResult {
  const pluginsRoot = options.pluginsRoot ?? resolvePluginsRoot()
  const result: EnsureBundledPluginsResult = { installed: [], updated: [], skipped: [] }
  const state = readBundledState(pluginsRoot)
  let stateDirty = false

  for (const spec of BUNDLED_PLUGINS) {
    try {
      if (state.dismissed.includes(spec.id)) {
        result.skipped.push(spec.id)
        continue
      }

      const sourceDir = resolveBundledPluginSourceDir(spec.dirName, options.sourceRootOverride)
      if (!sourceDir) {
        result.skipped.push(spec.id)
        continue
      }
      const sourceMeta = readManifestMeta(sourceDir)
      if (!sourceMeta || sourceMeta.id !== spec.id) {
        result.skipped.push(spec.id)
        continue
      }

      const existingDir = findInstalledDirById(pluginsRoot, spec.id)
      const defaultTargetDir = path.join(pluginsRoot, spec.dirName)

      if (!existingDir) {
        // 避免覆盖一个同名但已损坏/非本插件的目录
        if (fs.existsSync(defaultTargetDir)) {
          result.skipped.push(spec.id)
          continue
        }
        copyControlledFiles(sourceDir, defaultTargetDir, spec.files)
        state.seeded[spec.id] = sourceMeta.version
        stateDirty = true
        result.installed.push(spec.id)
        options.onLog?.(`已初始化随面板附带插件「${spec.id}」（v${sourceMeta.version}，默认停用）`)
        continue
      }

      // 仅对曾由面板自动同步过的插件做随版本更新，避免覆盖用户手工魔改的插件
      const seededVersion = state.seeded[spec.id]
      if (!seededVersion) {
        result.skipped.push(spec.id)
        continue
      }
      const currentMeta = readManifestMeta(existingDir)
      const integrityMismatch = spec.officialTrusted === true
        && !verifyOfficialBundledPluginIntegrity(existingDir, spec.id, options.sourceRootOverride)
      if (!integrityMismatch && currentMeta && currentMeta.version === sourceMeta.version && seededVersion === sourceMeta.version) {
        result.skipped.push(spec.id)
        continue
      }

      copyControlledFiles(sourceDir, existingDir, spec.files)
      state.seeded[spec.id] = sourceMeta.version
      stateDirty = true
      result.updated.push(spec.id)
      options.onLog?.(`已更新随面板附带插件「${spec.id}」至 v${sourceMeta.version}`)
    }
    catch (error) {
      result.skipped.push(spec.id)
      options.onLog?.(`初始化随包插件「${spec.id}」失败（已跳过，不影响面板启动）：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (stateDirty) {
    try {
      writeBundledState(pluginsRoot, state)
    }
    catch (error) {
      options.onLog?.(`写入随包插件状态文件失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return result
}
