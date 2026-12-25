import { readBrandEnv } from '../../../shared/brand-env'
import { Readable } from 'node:stream'
import type { PluginCapability, PluginImportResult, PluginManifest } from '../../../shared/contracts/plugin'
import { PLUGIN_ID_PATTERN } from '../../../shared/contracts/plugin'
import type { ZipExtractLimits } from '../infra/backup/zip-extract'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  cleanStaleSaveImportUploads,
  readUploadMeta,
  receiveUploadToTempFile,
  removeUploadDirectory,
  resolveUploadDirectory,
  resolveUploadExtractRoot,
  unpackSaveImportArchive,
  writeUploadMeta,
} from '../modules/backup/upload-service'
import { loadServerConfig } from '../shared/config'
import { assertSafeTargetUrl } from '../shared/security/url-guard'
import { clearBundledPluginDismissed, markBundledPluginDismissed } from './bundled-plugins'
import { loadPluginDirectory, summarizePluginCapabilities } from './manifest'
import { findPluginDirectoryById, resolveLicenseGap, resolvePluginDataDir, resolvePluginLogPath, resolvePluginsRoot } from './registry'

/**
 * 插件包导入。
 *
 * 这一段的核心纪律是**校验先于落盘**：解压到临时目录 → 走一遍与宿主启动时
 * 完全相同的装载校验（清单、入口、接口版本、签名）→ 全部通过后才改名进插件目录。
 * 这样做的收益很具体：签名不对、清单损坏、接口版本不兼容的包**永远不会**污染插件目录，
 * 也就不会在插件列表里留下一个只能人工去删的 `invalid` 条目。
 *
 * 复用的是存档导入那套已经验证过的地基（`modules/backup/upload-service.ts`）：
 * 流式落盘 + 超限即断、按文件头魔数识别格式（不信任 Content-Type）、
 * 解压时的 zip-slip 与 zip bomb 防护、过期临时目录清理。插件包比存档包小得多
 * （几十 KB 量级），所以只把体积上限收紧，其余防护原样继承。
 *
 * 刻意**不做**的事：
 * - 不联网、不下载：包从哪来是面板之外的事，这里只接受用户已经拿到的文件；
 * - 不导入许可（`license.json`）：许可与插件包是两道独立校验，
 *   「有包没许可」和「有许可没包」都是合法中间态，合并校验会把它们都卡死；
 * - 不自动启用：导入只负责把文件放对位置，是否运行由管理员决定（与 `setPluginEnabled` 一致）。
 */

/** 插件包体积上限：64 MB。插件是脚本与清单，几十 KB 量级，给足余量但不沿用存档的 2 GB */
const PLUGIN_PACKAGE_LIMIT_BYTES = 64 * 1024 * 1024

/** 定位插件目录时的递归深度上限：防构造极深的嵌套目录把扫描拖住 */
const MAX_DIRECTORY_DEPTH = 4

/** UUID 形态的 uploadId：服务端自己签发，固定格式天然防路径穿越 */
const UPLOAD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 一次导入最多占用临时目录的时间：确认导入要在此之前完成，之后目录会被清理 */
const IMPORT_UPLOAD_STALE_MS = 60 * 60 * 1000

export type ImportUploadResult
  = | { ok: true, uploadId: string, analysis: PluginPackageAnalysis }
    | { ok: false, message: string }

/** 一次性上传 + 解压 + 校验的结果：给用户看「这个包里到底是什么」 */
export interface PluginPackageAnalysis {
  pluginId: string
  name: string
  version: string
  apiVersion: number
  signed: boolean
  publisher: string | null
  capabilities: PluginCapability[]
  hasDangerousCapabilities: boolean
  /** 命名空间与商店卡片一致：装机后会缺哪个授权，这里就报哪个 */
  requiredLicenseGap: string | null
  existingInstalled?: boolean
  existingVersion?: string | null
  description?: string | null
}

/** 导入体积上限（测试与小内存部署可用环境变量收紧，与存档导入同一套习惯） */
export function resolvePluginPackageLimitBytes(): number {
  const parsed = Number(readBrandEnv('BSP_PLUGIN_IMPORT_MAX_BYTES'))
  return Number.isFinite(parsed) && parsed > 0 ? parsed : PLUGIN_PACKAGE_LIMIT_BYTES
}

/**
 * 第一步：接收上传、解压到临时目录，并立刻做一次装载校验。
 *
 * 为什么要把「校验结论」和「确认导入」拆成两次请求，而不是一次做完：
 * 用户需要在**写盘之前**看到「这是谁签的、装完还缺哪项授权」，才谈得上确认；
 * 而如果上传后就把临时目录丢掉，用户点确认时还得再传一遍同一个文件。
 * 所以这里保留临时目录，把 `uploadId` 交给前端，确认时凭它继续。
 *
 * 上传文件名不参与任何磁盘命名——插件目录名一律取自清单里的 `id`，
 * 用户把包命名为「远程备份.zip」还是 `remote-backup-v1.2.0.zip` 都不影响结果。
 */
/** 插件包导入专用临时根目录（与存档导入物理隔离，防止 TTL 清理误删存档上传） */
export function resolvePluginImportUploadRoot(): string {
  const configured = readBrandEnv('BSP_PLUGIN_IMPORT_ROOT')?.trim()
  if (configured) {
    return path.resolve(configured)
  }
  const { dataRoot } = loadServerConfig()
  if (dataRoot) {
    return path.join(dataRoot, 'panel', 'tmp', 'plugin-import')
  }
  return path.resolve(path.join(os.tmpdir(), 'bsp-plugin-import'))
}

export async function receivePluginPackage(
  payload: Readable,
  options?: { ownerId?: string, allowExisting?: boolean },
): Promise<ImportUploadResult> {
  const importRoot = resolvePluginImportUploadRoot()
  // 仅清理插件导入自身的过期临时目录，绝不触碰存档导入目录
  cleanStaleSaveImportUploads(IMPORT_UPLOAD_STALE_MS, importRoot)

  const received = await receiveUploadToTempFile(payload, resolvePluginPackageLimitBytes(), importRoot)
  if (!received.ok || !received.uploadId || !received.filePath) {
    return { ok: false, message: received.error ?? '插件包上传失败。' }
  }

  const uploadId = received.uploadId
  if (options?.ownerId) {
    writeUploadMeta(resolveUploadDirectory(uploadId, importRoot), 'plugin-package', { ownerId: options.ownerId })
  }
  const extractRoot = path.join(path.dirname(received.filePath), 'extract')

  try {
    await unpackSaveImportArchive(received.filePath, extractRoot, pluginExtractLimits())
  }
  catch (error) {
    removeUploadDirectory(uploadId, importRoot)
    return {
      ok: false,
      message: `插件包无法解压：${error instanceof Error ? error.message : String(error)}。插件包应当是 .zip 或 .tar.gz 文件。`,
    }
  }

  const analyzed = analyzeExtractedPackage(uploadId, importRoot, { allowExisting: options?.allowExisting === true })
  if (!analyzed.ok) {
    removeUploadDirectory(uploadId, importRoot)
    return { ok: false, message: analyzed.message }
  }
  return { ok: true, uploadId, analysis: summarizeForUser(analyzed) }
}

/**
 * 通过直链下载压缩包并复用同一套校验流水线。
 * 每跳重定向（最多 5 跳）均执行 SSRF 防护校验，禁止访问回环/私网/云元数据地址。
 */
export async function receivePluginPackageFromUrl(
  rawUrl: string,
  options?: { ownerId?: string, allowExisting?: boolean },
): Promise<ImportUploadResult> {
  const MAX_REDIRECTS = 5
  const limitBytes = resolvePluginPackageLimitBytes()
  let currentUrl = rawUrl.trim()
  let response: Response | null = null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('下载插件包超时')), 60_000)
  timer.unref?.()

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      await assertSafeTargetUrl(currentUrl, {
        allowLocalAddress: false,
        localAddressMessage: '直链导入禁止访问本机或内网地址',
      })
      const res = await globalThis.fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
      })
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        await res.body?.cancel()
        if (!location) {
          return { ok: false, message: '插件直链返回重定向但缺少 Location 头' }
        }
        if (hop === MAX_REDIRECTS) {
          return { ok: false, message: '插件直链重定向次数过多（上限 5 次）' }
        }
        currentUrl = new URL(location, currentUrl).toString()
        continue
      }
      if (!res.ok) {
        await res.body?.cancel()
        return { ok: false, message: `下载插件包失败（HTTP ${res.status}）` }
      }
      const contentLength = Number(res.headers.get('content-length') ?? '0')
      if (Number.isFinite(contentLength) && contentLength > limitBytes) {
        await res.body?.cancel()
        return { ok: false, message: `插件包超过大小上限（最大 ${Math.round(limitBytes / 1024 / 1024)} MiB）` }
      }
      response = res
      break
    }

    if (!response || !response.body) {
      return { ok: false, message: '未能读取到插件包响应体' }
    }
    const readable = Readable.fromWeb(response.body as never)
    return await receivePluginPackage(readable, options)
  }
  catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '直链拉取插件包失败' }
  }
  finally {
    clearTimeout(timer)
  }
}

type ExtractedAnalysis
  = | {
      ok: true
      pluginDir: string
      manifest: PluginManifest
      signed: boolean
      publisher: string | null
      existingInstalled: boolean
      existingVersion: string | null
    }
    | { ok: false, message: string }

function analyzeExtractedPackage(
  uploadId: string,
  importRoot: string,
  options: { allowExisting?: boolean } = {},
): ExtractedAnalysis {
  const pluginDir = locatePluginDir(resolveExtractRoot(uploadId, importRoot))
  if (!pluginDir) {
    return {
      ok: false,
      message: '插件包里找不到 plugin.json：确认拿到的不是源码目录或文档包，或重新获取插件包。',
    }
  }

  const loaded = loadPluginDirectory(pluginDir)
  if (!loaded.ok) {
    return { ok: false, message: loaded.message }
  }

  const existingDir = path.join(resolvePluginsRoot(), loaded.manifest.id)
  const existingInstalled = fs.existsSync(existingDir)
  let existingVersion: string | null = null
  if (existingInstalled) {
    const existingLoaded = loadPluginDirectory(existingDir)
    if (existingLoaded.ok) {
      existingVersion = existingLoaded.manifest.version
    }
    if (!options.allowExisting) {
      return {
        ok: false,
        message: `插件目录里已经有「${loaded.manifest.name}」了：请先停用它，或删掉该目录后重试。`,
      }
    }
  }

  return {
    ok: true,
    pluginDir,
    manifest: loaded.manifest,
    signed: loaded.signed,
    publisher: loaded.publisher,
    existingInstalled,
    existingVersion,
  }
}

/** 把一次校验结果翻成给用户看的结论 */
function summarizeForUser(loaded: Extract<ExtractedAnalysis, { ok: true }>): PluginPackageAnalysis {
  const summary = summarizePluginCapabilities(loaded.manifest)
  return {
    pluginId: loaded.manifest.id,
    name: loaded.manifest.name,
    version: loaded.manifest.version,
    apiVersion: loaded.manifest.apiVersion,
    signed: loaded.signed,
    publisher: loaded.publisher,
    capabilities: summary.capabilities,
    hasDangerousCapabilities: summary.hasDangerousCapabilities,
    requiredLicenseGap: loaded.manifest.kind === 'commercial'
      ? resolveLicenseGap(loaded.manifest.capabilities, loaded.manifest.commercial?.requiredLicense)
      : null,
    existingInstalled: loaded.existingInstalled,
    existingVersion: loaded.existingVersion,
    description: loaded.manifest.description ?? null,
  }
}

function resolveExtractRoot(uploadId: string, importRoot: string): string {
  return resolveUploadExtractRoot(uploadId, importRoot)
}

/**
 * 第三步：把校验通过的插件目录移入插件根目录。
 *
 * **校验在这里重跑一遍，而不是复用第一步的结论。** 这不只是防御性编程：
 * 两阶段提交之间隔着用户思考的时间，临时目录里的内容理论上可以被替换，
 * 而复用一份「之前校验过」的结果正好会把这个窗口漏掉。重跑成本极低
 * （读一个 JSON、验一次签名），换来的是一条干净的规则：
 * **真正被写进插件目录的内容，一定是刚刚校验过的那些字节。**
 *
 * 用 `rename` 而不是复制：两者同一卷时是原子操作，不会出现「复制到一半」的半个插件。
 * 临时目录位于系统临时目录，跨卷时 `fs.renameSync` 会抛 `EXDEV`，
 * 所以下面显式兜底成复制 + 删除，而不是把失败抛给用户。
 */
export type InstallPluginResult
  = | { ok: true, result: PluginImportResult }
    | { ok: false, message: string }

export function installPluginPackage(uploadId: string, options?: { ownerId?: string, overwriteExisting?: boolean }): InstallPluginResult {
  if (!UPLOAD_ID_PATTERN.test(uploadId)) {
    return { ok: false, message: '导入记录无效，请重新选择插件包。' }
  }
  const importRoot = resolvePluginImportUploadRoot()
  if (options?.ownerId) {
    const meta = readUploadMeta(resolveUploadDirectory(uploadId, importRoot))
    if (meta.ownerId && meta.ownerId !== options.ownerId) {
      return { ok: false, message: '该导入记录不属于当前账号，请重新上传插件包。' }
    }
  }

  const verified = analyzeExtractedPackage(uploadId, importRoot, { allowExisting: options?.overwriteExisting })
  if (!verified.ok) {
    removeUploadDirectory(uploadId, importRoot)
    return { ok: false, message: verified.message }
  }

  return finalizePluginInstall(verified, uploadId, importRoot, Boolean(options?.overwriteExisting))
}

/** 异步导入/覆盖升级：覆盖时先优雅停旧进程、备份旧目录再原子替换，失败回滚且绝不触碰 plugin-data/<id> */
export async function installPluginPackageAsync(
  uploadId: string,
  options?: {
    ownerId?: string
    overwriteExisting?: boolean
    stopPlugin?: (pluginId: string) => Promise<void>
  },
): Promise<InstallPluginResult> {
  if (!UPLOAD_ID_PATTERN.test(uploadId)) {
    return { ok: false, message: '导入记录无效，请重新选择插件包。' }
  }
  const importRoot = resolvePluginImportUploadRoot()
  if (options?.ownerId) {
    const meta = readUploadMeta(resolveUploadDirectory(uploadId, importRoot))
    if (meta.ownerId && meta.ownerId !== options.ownerId) {
      return { ok: false, message: '该导入记录不属于当前账号，请重新上传插件包。' }
    }
  }

  const verified = analyzeExtractedPackage(uploadId, importRoot, { allowExisting: options?.overwriteExisting })
  if (!verified.ok) {
    removeUploadDirectory(uploadId, importRoot)
    return { ok: false, message: verified.message }
  }

  if (verified.existingInstalled && options?.overwriteExisting && options.stopPlugin) {
    await options.stopPlugin(verified.manifest.id)
  }

  return finalizePluginInstall(verified, uploadId, importRoot, Boolean(options?.overwriteExisting))
}

function finalizePluginInstall(
  verified: Extract<ExtractedAnalysis, { ok: true }>,
  uploadId: string,
  importRoot: string,
  overwriteExisting: boolean,
): InstallPluginResult {
  const { manifest, pluginDir } = verified
  const pluginsRoot = resolvePluginsRoot()
  const targetDir = path.join(pluginsRoot, manifest.id)
  const backupDir = path.join(pluginsRoot, `.upgrade-bak-${manifest.id}-${Date.now()}`)
  let movedOldToBackup = false

  try {
    fs.mkdirSync(pluginsRoot, { recursive: true })
    if (verified.existingInstalled && overwriteExisting && fs.existsSync(targetDir)) {
      fs.renameSync(targetDir, backupDir)
      movedOldToBackup = true
    }
    moveDirectory(pluginDir, targetDir)
    if (movedOldToBackup) {
      fs.rmSync(backupDir, { recursive: true, force: true, maxRetries: 2 })
    }
    // 落位后默认停用，避免未经确认的新权限或代码自动执行
    clearEnabledFlag(pluginsRoot, manifest.id)
    clearBundledPluginDismissed(manifest.id, pluginsRoot)
  }
  catch (error) {
    if (movedOldToBackup && !fs.existsSync(targetDir) && fs.existsSync(backupDir)) {
      try {
        fs.renameSync(backupDir, targetDir)
      }
      catch {
        // 保留备份目录供排查
      }
    }
    return {
      ok: false,
      message: `写入插件目录失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  finally {
    removeUploadDirectory(uploadId, importRoot)
  }

  const analysis = summarizeForUser(verified)
  const permissions = ensureEntryReadable(path.join(targetDir, manifest.entry))

  const state = analysis.requiredLicenseGap ? 'missing_license' : 'disabled'
  const baseMessage = analysis.requiredLicenseGap
    ? `已导入，但还不能启用：${analysis.requiredLicenseGap}`
    : (verified.existingInstalled
        ? '已覆盖升级（配置与数据已保留）并默认停用；确认新版本权限后重新启用。'
        : '已导入并默认停用；确认无误后在「已安装」里启用它即可运行。')

  return {
    ok: true,
    result: {
      pluginId: manifest.id,
      name: manifest.name,
      version: manifest.version,
      apiVersion: manifest.apiVersion,
      signed: analysis.signed,
      publisher: analysis.publisher,
      capabilities: analysis.capabilities,
      hasDangerousCapabilities: analysis.hasDangerousCapabilities,
      state,
      message: permissions.ok
        ? baseMessage
        : `${baseMessage} 另外：入口文件的读权限设置失败（${permissions.message}），启用后若启动失败请检查文件权限。`,
      directory: targetDir,
    },
  }
}

/** 卸载已安装插件：先停进程、摘除启用记录、删除代码与日志；默认保留配置与数据（purgeData=true 时一并清除） */
export async function uninstallPluginPackage(
  pluginId: string,
  options?: { purgeData?: boolean, stopPlugin?: (pluginId: string) => Promise<void> },
): Promise<{ ok: true, pluginId: string, purgedData: boolean } | { ok: false, message: string }> {
  if (!PLUGIN_ID_PATTERN.test(pluginId)) {
    return { ok: false, message: '插件标识不合法' }
  }
  const found = findPluginDirectoryById(pluginId)
  if (!found) {
    return { ok: false, message: `未找到插件「${pluginId}」` }
  }
  const resolvedId = found.loaded.ok ? found.loaded.manifest.id : pluginId
  if (options?.stopPlugin) {
    await options.stopPlugin(resolvedId)
  }
  const pluginsRoot = resolvePluginsRoot()
  clearEnabledFlag(pluginsRoot, resolvedId)
  fs.rmSync(found.fullPath, { recursive: true, force: true, maxRetries: 2 })
  markBundledPluginDismissed(resolvedId, pluginsRoot)
  const logPath = resolvePluginLogPath(resolvedId)
  if (fs.existsSync(logPath)) {
    fs.rmSync(logPath, { force: true })
  }
  let purgedData = false
  if (options?.purgeData) {
    const dataDir = resolvePluginDataDir(resolvedId)
    if (fs.existsSync(dataDir)) {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 2 })
      purgedData = true
    }
  }
  return { ok: true, pluginId: resolvedId, purgedData }
}

/** 解压上限：条目数与总字节沿用存档那一套，额外把单包体积限得更小 */
function pluginExtractLimits(): ZipExtractLimits {
  return {
    maxEntries: 5_000,
    maxTotalUncompressedBytes: PLUGIN_PACKAGE_LIMIT_BYTES * 4,
  }
}

/**
 * 把插件从启用名单里摘掉。
 *
 * 为什么需要这一步：启用状态存在 `plugins.state.json` 里，它与插件目录是**两份数据**。
 * 管理员停用后手工删掉目录、过一阵再导入同一个插件时，那份状态文件里可能还留着它的
 * 启用记录——于是新导入的包一落盘就被宿主 `sync()` 拉起来，
 * 「导入后默认停用」这句承诺当场失效。用户对一份还没看过的代码失去一次确认机会，
 * 这不是小事，所以要显式清掉。
 *
 * 状态文件损坏或不可写时**不阻断导入**：插件已经落位是既成事实，
 * 这时报失败反而让用户以为没装上。状态不一致由列表页如实显示（显示为已启用）。
 */
function clearEnabledFlag(pluginsRoot: string, pluginId: string): void {
  const statePath = path.join(pluginsRoot, 'plugins.state.json')
  try {
    if (!fs.existsSync(statePath)) {
      return
    }
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { enabled?: unknown }
    if (!Array.isArray(parsed.enabled)) {
      return
    }
    const remaining = parsed.enabled.filter(item => item !== pluginId)
    if (remaining.length === parsed.enabled.length) {
      return
    }
    fs.writeFileSync(
      statePath,
      `${JSON.stringify({ version: 1, enabled: [...remaining].sort() }, null, 2)}\n`,
      'utf8',
    )
  }
  catch {
    // best-effort：状态文件的问题不该让一次成功的导入变成失败
  }
}

/**
 * 在解压结果里找到真正含 `plugin.json` 的那一层。
 *
 * 广度优先、深度受限：先看根，再逐层下钻。找不到就返回 null，由调用方给出
 * 「包里没有 plugin.json」的说明——而不是猜一个目录往下走。
 */
function locatePluginDir(root: string): string | null {
  let level: string[] = [root]
  for (let depth = 0; depth <= MAX_DIRECTORY_DEPTH; depth += 1) {
    const next: string[] = []
    for (const dir of level) {
      if (fs.existsSync(path.join(dir, 'plugin.json'))) {
        return dir
      }
      for (const entry of readSubdirectories(dir)) {
        next.push(entry)
      }
    }
    if (next.length === 0) {
      return null
    }
    level = next
  }
  return null
}

function readSubdirectories(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => path.join(dir, entry.name))
  }
  catch {
    return []
  }
}

/**
 * 确保入口文件可读。
 *
 * 宿主用 `spawn(process.execPath, [entry])` 启动插件，Node 只需要**读**权限即可执行；
 * 但解包会丢掉原来的权限位（tar/zip 都不保证保留），因此这里补上读位。
 * Windows 上权限模型不同且 `chmod` 基本是空操作，直接跳过。
 */
function ensureEntryReadable(entryPath: string): { ok: true } | { ok: false, message: string } {
  if (process.platform === 'win32') {
    return { ok: true }
  }
  try {
    const stat = fs.statSync(entryPath)
    if (!stat.isFile()) {
      return { ok: false, message: '入口不是一个文件' }
    }
    if ((stat.mode & 0o444) !== 0o444) {
      fs.chmodSync(entryPath, stat.mode | 0o444)
    }
    return { ok: true }
  }
  catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/** 目录移动：同卷用 rename（原子），跨卷退化为复制后删除 */
function moveDirectory(from: string, to: string): void {
  try {
    fs.renameSync(from, to)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
      throw error
    }
    fs.cpSync(from, to, { recursive: true })
    fs.rmSync(from, { recursive: true, force: true, maxRetries: 2 })
  }
}
