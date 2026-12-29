import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Readable } from 'node:stream'
import { Readable as NodeReadable } from 'node:stream'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { createGunzip } from 'node:zlib'
import tar from 'tar-stream'
import yauzl from 'yauzl'
import type { TunnelAssetStatus } from '../../../../shared/contracts/tunnel'
import { loadServerConfig } from '../../shared/config'
import {
  getCurrentPlatformArchKey,
  getManagedDaemonProfile,
  type ManagedDaemonPlatformAsset,
  type ManagedDaemonProfile,
} from './profiles'

const MAX_ASSET_ARCHIVE_BYTES = 128 * 1024 * 1024
const MAX_TAR_GUNZIP_BYTES = 256 * 1024 * 1024
const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000
const INSTALLED_META_FILE = '.installed-meta.json'

interface AssetDownloadRuntimeState {
  downloading: boolean
  progressPercent: number
  downloadedBytes: number
  totalBytes: number | null
  speedBytesPerSec: number | null
  sourceLabel: string | null
  error: string | null
}

const downloadStates = new Map<string, AssetDownloadRuntimeState>()
const activeDownloads = new Map<string, Promise<{ ok: boolean, message: string }>>()

function getOrCreateDownloadState(profileId: string): AssetDownloadRuntimeState {
  let state = downloadStates.get(profileId)
  if (!state) {
    state = {
      downloading: false,
      progressPercent: 0,
      downloadedBytes: 0,
      totalBytes: null,
      speedBytesPerSec: null,
      sourceLabel: null,
      error: null,
    }
    downloadStates.set(profileId, state)
  }
  return state
}

/** 推断平台资产压缩包格式（显式配置优先，否则按文件名后缀） */
export function resolvePlatformArchiveFormat(platformAsset: Pick<ManagedDaemonPlatformAsset, 'archiveFileName' | 'archiveFormat'>): 'zip' | 'tar.gz' {
  if (platformAsset.archiveFormat) {
    return platformAsset.archiveFormat
  }
  const lower = platformAsset.archiveFileName.toLowerCase()
  return lower.endsWith('.tar.gz') || lower.endsWith('.tgz') ? 'tar.gz' : 'zip'
}

/** 资产统一落在持久化目录（Docker 模式落在 /app/data/runtime/network-tools，桌面端受 MANAGED_DATA_SUBDIRS 保护） */
export function resolveNetworkToolsRoot(): string {
  const config = loadServerConfig()
  if (config.dataRoot) {
    return path.join(config.dataRoot, 'runtime', 'network-tools')
  }
  if (config.runtimeMode === 'docker') {
    // Docker 仅持久挂载 /app/data（dbPath 所在目录），避免落到容器临时层或无法解析宿主机路径
    return path.join(path.dirname(config.dbPath), 'runtime', 'network-tools')
  }
  return path.join(config.nativeRuntimeDir, 'network-tools')
}

export function resolveManagedAssetDir(profileId: string, version: string, platformArch = getCurrentPlatformArchKey()): string {
  return path.join(resolveNetworkToolsRoot(), profileId, version, platformArch)
}

export function resolveManagedAssetPaths(profileId: string, platformArch = getCurrentPlatformArchKey()): {
  profile: ManagedDaemonProfile
  platformAsset: ManagedDaemonPlatformAsset
  assetDir: string
  corePath: string
  cliPath: string
} | null {
  const profile = getManagedDaemonProfile(profileId)
  if (!profile || profile.status !== 'active') {
    return null
  }
  const platformAsset = profile.platforms[platformArch]
  if (!platformAsset) {
    return null
  }
  const assetDir = resolveManagedAssetDir(profile.id, profile.version, platformArch)
  return {
    profile,
    platformAsset,
    assetDir,
    corePath: path.join(assetDir, platformAsset.coreBinary),
    cliPath: path.join(assetDir, platformAsset.cliBinary),
  }
}

export async function sha256FileHex(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk as Buffer)
  }
  return hash.digest('hex')
}

export function sha256BufferHex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

/** 校验资产目录中所有白名单核心文件存在、非软链且 SHA-256 严格一致 */
export async function verifyInstalledAsset(profileId: string, platformArch = getCurrentPlatformArchKey()): Promise<{
  ready: boolean
  sha256Verified: boolean
  error: string | null
}> {
  const resolved = resolveManagedAssetPaths(profileId, platformArch)
  if (!resolved) {
    return { ready: false, sha256Verified: false, error: `当前平台（${platformArch}）暂不支持 ${profileId}` }
  }
  const hasMeta = fs.existsSync(path.join(resolved.assetDir, INSTALLED_META_FILE))
  for (const [fileName, expectedSha] of Object.entries(resolved.platformAsset.allowedFiles)) {
    const filePath = path.join(resolved.assetDir, fileName)
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(filePath)
    }
    catch {
      if (process.platform === 'win32' && hasMeta) {
        return {
          ready: false,
          sha256Verified: false,
          error: `检测到核心程序 ${fileName} 已缺失，可能被 Windows Defender 或安全软件误报隔离。请将目录 ${resolved.assetDir} 加入杀毒软件白名单后重新下载或导入离线包。`,
        }
      }
      return { ready: false, sha256Verified: false, error: null }
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { ready: false, sha256Verified: false, error: `资产文件异常：${fileName}` }
    }
    const actualSha = await sha256FileHex(filePath)
    if (actualSha !== expectedSha) {
      return { ready: false, sha256Verified: false, error: `资产文件 ${fileName} SHA-256 校验失败，请重新下载或导入` }
    }
  }
  return { ready: true, sha256Verified: true, error: null }
}

export async function getManagedAssetStatus(profileId: string): Promise<TunnelAssetStatus> {
  const platformArch = getCurrentPlatformArchKey()
  const profile = getManagedDaemonProfile(profileId)
  const dl = getOrCreateDownloadState(profileId)
  if (!profile) {
    return {
      profileId,
      version: '-',
      platformArch,
      ready: false,
      sha256Verified: false,
      downloading: false,
      progressPercent: 0,
      downloadedBytes: 0,
      totalBytes: null,
      speedBytesPerSec: null,
      sourceLabel: null,
      error: `未知的联机引擎：${profileId}`,
    }
  }
  const platformAsset = profile.platforms[platformArch]
  const verified = await verifyInstalledAsset(profileId, platformArch)
  const resolved = resolveManagedAssetPaths(profileId, platformArch)
  return {
    profileId,
    version: profile.version,
    platformArch,
    ready: verified.ready,
    sha256Verified: verified.sha256Verified,
    downloading: dl.downloading,
    progressPercent: verified.ready && !dl.downloading ? 100 : dl.progressPercent,
    downloadedBytes: dl.downloadedBytes,
    totalBytes: dl.totalBytes,
    speedBytesPerSec: dl.speedBytesPerSec,
    sourceLabel: dl.sourceLabel,
    error: dl.error ?? verified.error,
    ...(resolved ? { assetDir: resolved.assetDir } : {}),
    ...(platformAsset
      ? {
          archiveFormat: resolvePlatformArchiveFormat(platformAsset),
          archiveFileName: platformAsset.archiveFileName,
        }
      : {}),
  }
}

function writeInstalledMeta(stageDir: string, platformAsset: ManagedDaemonPlatformAsset): void {
  fs.writeFileSync(
    path.join(stageDir, INSTALLED_META_FILE),
    `${JSON.stringify({
      archiveFileName: platformAsset.archiveFileName,
      coreBinary: platformAsset.coreBinary,
      installedAt: new Date().toISOString(),
    }, null, 2)}\n`,
    'utf8',
  )
}

function commitStagedAssetDir(stageDir: string, targetDir: string, backupDir: string): void {
  fs.mkdirSync(path.dirname(targetDir), { recursive: true })
  let backedUp = false
  if (fs.existsSync(targetDir)) {
    fs.renameSync(targetDir, backupDir)
    backedUp = true
  }
  try {
    fs.renameSync(stageDir, targetDir)
  }
  catch (err) {
    if (backedUp && !fs.existsSync(targetDir) && fs.existsSync(backupDir)) {
      fs.renameSync(backupDir, targetDir)
    }
    throw err
  }
  if (backedUp) {
    fs.rmSync(backupDir, { recursive: true, force: true })
  }
}

function isUnsafeArchiveEntryName(name: string): boolean {
  if (!name || name.includes('\0') || name.includes('..')) {
    return true
  }
  const normalized = name.replace(/\\/g, '/')
  return normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)
}

/** 从已校验压缩包中仅提取白名单文件名并逐文件强校验 SHA-256 */
export async function extractVerifiedZipArchive(
  zipPath: string,
  targetDir: string,
  platformAsset: ManagedDaemonPlatformAsset,
  options: { requireArchiveSha256?: boolean } = {},
): Promise<{ ok: true } | { ok: false, message: string }> {
  if (options.requireArchiveSha256 !== false) {
    const actualArchiveSha = await sha256FileHex(zipPath)
    if (actualArchiveSha !== platformAsset.archiveSha256) {
      return {
        ok: false,
        message: `压缩包 SHA-256 校验失败（预期 ${platformAsset.archiveSha256.slice(0, 12)}…，实际 ${actualArchiveSha.slice(0, 12)}…），已拒绝导入`,
      }
    }
  }

  const stageDir = `${targetDir}.stage-${process.pid}-${Date.now()}`
  const backupDir = `${targetDir}.bak-${process.pid}-${Date.now()}`
  fs.mkdirSync(stageDir, { recursive: true })
  const extractedNames = new Set<string>()

  try {
    const zip = await yauzl.openPromise(zipPath, { lazyEntries: true, autoClose: false, strictFileNames: false })
    try {
      await new Promise<void>((resolve, reject) => {
        const readNext = () => zip.readEntry()
        zip.on('entry', async (entry: yauzl.Entry) => {
          try {
            if (entry.fileName.endsWith('/')) {
              readNext()
              return
            }
            const type = (entry.externalFileAttributes >>> 16) & 0xF000
            if (type && type !== 0x8000) {
              throw new Error(`压缩包不允许包含符号链接或特殊文件：${entry.fileName}`)
            }
            if (isUnsafeArchiveEntryName(entry.fileName)) {
              throw new Error(`压缩包包含非法路径：${entry.fileName}`)
            }
            const baseName = path.posix.basename(entry.fileName.replace(/\\/g, '/'))
            const expectedSha = platformAsset.allowedFiles[baseName]
            if (!expectedSha) {
              readNext()
              return
            }
            const destPath = path.join(stageDir, baseName)
            const readStream = await zip.openReadStreamPromise(entry)
            const hash = createHash('sha256')
            const chunks: Buffer[] = []
            for await (const raw of readStream) {
              const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
              hash.update(buf)
              chunks.push(buf)
            }
            const fileSha = hash.digest('hex')
            if (fileSha !== expectedSha) {
              throw new Error(`文件 ${baseName} SHA-256 与官方清单不符（实际 ${fileSha.slice(0, 12)}…）`)
            }
            fs.writeFileSync(destPath, Buffer.concat(chunks))
            if (process.platform !== 'win32' && !baseName.endsWith('.dll') && !baseName.endsWith('.sys')) {
              fs.chmodSync(destPath, 0o755)
            }
            extractedNames.add(baseName)
            readNext()
          }
          catch (err) {
            reject(err)
          }
        })
        zip.once('end', () => resolve())
        zip.once('error', reject)
        readNext()
      })
    }
    finally {
      await new Promise<void>((resolve) => {
        zip.once('close', () => resolve())
        zip.once('error', () => resolve())
        try {
          zip.close()
        }
        catch {
          resolve()
        }
      })
    }

    const missing = Object.keys(platformAsset.allowedFiles).filter(name => !extractedNames.has(name))
    if (missing.length > 0) {
      throw new Error(`压缩包缺少必要核心文件：${missing.join('、')}`)
    }

    writeInstalledMeta(stageDir, platformAsset)
    commitStagedAssetDir(stageDir, targetDir, backupDir)
    return { ok: true }
  }
  catch (error) {
    fs.rmSync(stageDir, { recursive: true, force: true })
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/** 从已校验 .tar.gz 压缩包中仅提取白名单文件名（防符号链接/特殊文件/路径穿越/解压炸弹） */
export async function extractVerifiedTarGzArchive(
  archivePath: string,
  targetDir: string,
  platformAsset: ManagedDaemonPlatformAsset,
  options: { requireArchiveSha256?: boolean } = {},
): Promise<{ ok: true } | { ok: false, message: string }> {
  if (options.requireArchiveSha256 !== false) {
    const actualArchiveSha = await sha256FileHex(archivePath)
    if (actualArchiveSha !== platformAsset.archiveSha256) {
      return {
        ok: false,
        message: `压缩包 SHA-256 校验失败（预期 ${platformAsset.archiveSha256.slice(0, 12)}…，实际 ${actualArchiveSha.slice(0, 12)}…），已拒绝导入`,
      }
    }
  }

  const stageDir = `${targetDir}.stage-${process.pid}-${Date.now()}`
  const backupDir = `${targetDir}.bak-${process.pid}-${Date.now()}`
  fs.mkdirSync(stageDir, { recursive: true })
  const extractedNames = new Set<string>()

  try {
    const extract = tar.extract()
    const fileStream = fs.createReadStream(archivePath)
    const gunzip = createGunzip({ maxOutputLength: MAX_TAR_GUNZIP_BYTES })
    let abortedError: Error | null = null

    extract.on('entry', (header, stream, next) => {
      if (abortedError) {
        stream.once('error', () => {})
        stream.resume()
        next()
        return
      }
      const fail = (err: Error) => {
        if (!abortedError) abortedError = err
        stream.once('error', () => {})
        stream.resume()
        extract.destroy(err)
        next()
      }
      if (isUnsafeArchiveEntryName(header.name)) {
        fail(new Error(`压缩包包含非法路径：${header.name}`))
        return
      }
      if (header.type === 'directory') {
        stream.resume()
        next()
        return
      }
      if (header.type !== 'file') {
        fail(new Error(`压缩包不允许包含符号链接或特殊文件：${header.name}`))
        return
      }
      const baseName = path.posix.basename(header.name.replace(/\\/g, '/'))
      const expectedSha = platformAsset.allowedFiles[baseName]
      if (!expectedSha) {
        stream.resume()
        next()
        return
      }
      const hash = createHash('sha256')
      const chunks: Buffer[] = []
      let total = 0
      stream.on('data', (raw: Buffer) => {
        if (abortedError) return
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
        total += buf.length
        if (total > MAX_ASSET_ARCHIVE_BYTES) {
          fail(new Error(`文件 ${baseName} 超过体积上限`))
          return
        }
        hash.update(buf)
        chunks.push(buf)
      })
      stream.once('error', err => fail(err instanceof Error ? err : new Error(String(err))))
      stream.once('end', () => {
        if (abortedError) {
          next()
          return
        }
        try {
          const fileSha = hash.digest('hex')
          if (fileSha !== expectedSha) {
            throw new Error(`文件 ${baseName} SHA-256 与官方清单不符（实际 ${fileSha.slice(0, 12)}…）`)
          }
          const destPath = path.join(stageDir, baseName)
          fs.writeFileSync(destPath, Buffer.concat(chunks))
          if (process.platform !== 'win32' && !baseName.endsWith('.dll') && !baseName.endsWith('.sys')) {
            fs.chmodSync(destPath, 0o755)
          }
          extractedNames.add(baseName)
          next()
        }
        catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)))
        }
      })
      stream.resume()
    })

    await pipeline(fileStream, gunzip, extract)
    if (abortedError) {
      throw abortedError
    }

    const missing = Object.keys(platformAsset.allowedFiles).filter(name => !extractedNames.has(name))
    if (missing.length > 0) {
      throw new Error(`压缩包缺少必要核心文件：${missing.join('、')}`)
    }

    writeInstalledMeta(stageDir, platformAsset)
    commitStagedAssetDir(stageDir, targetDir, backupDir)
    return { ok: true }
  }
  catch (error) {
    fs.rmSync(stageDir, { recursive: true, force: true })
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/** 根据平台资产格式自动分发至 .zip 或 .tar.gz 安全校验解压器 */
export async function extractVerifiedArchive(
  archivePath: string,
  targetDir: string,
  platformAsset: ManagedDaemonPlatformAsset,
  options: { requireArchiveSha256?: boolean } = {},
): Promise<{ ok: true } | { ok: false, message: string }> {
  const format = resolvePlatformArchiveFormat(platformAsset)
  return format === 'tar.gz'
    ? extractVerifiedTarGzArchive(archivePath, targetDir, platformAsset, options)
    : extractVerifiedZipArchive(archivePath, targetDir, platformAsset, options)
}

function sourceLabelOfUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.hostname
  }
  catch {
    return '镜像源'
  }
}

/** 启动后台下载任务（国内镜像池回退直连 + 强制 SHA-256 校验，绝不静默跳过校验） */
export async function startManagedAssetDownload(profileId: string): Promise<{ ok: boolean, message: string, alreadyRunning?: boolean }> {
  const existing = activeDownloads.get(profileId)
  if (existing) {
    return { ok: true, alreadyRunning: true, message: '正在下载联机引擎，请稍候' }
  }
  const resolved = resolveManagedAssetPaths(profileId)
  if (!resolved) {
    return { ok: false, message: `当前平台（${getCurrentPlatformArchKey()}）暂不支持下载 ${profileId}` }
  }
  const state = getOrCreateDownloadState(profileId)
  state.downloading = true
  state.progressPercent = 0
  state.downloadedBytes = 0
  state.totalBytes = null
  state.speedBytesPerSec = null
  state.sourceLabel = null
  state.error = null

  const task = (async (): Promise<{ ok: boolean, message: string }> => {
    const tmpDir = path.join(resolveNetworkToolsRoot(), '.tmp')
    fs.mkdirSync(tmpDir, { recursive: true })
    const partPath = path.join(tmpDir, `${resolved.platformAsset.archiveFileName}.part`)
    const finalZipPath = path.join(tmpDir, resolved.platformAsset.archiveFileName)
    let lastError = '下载失败'

    try {
      for (const url of resolved.platformAsset.downloadUrls) {
        state.sourceLabel = sourceLabelOfUrl(url)
        const controller = new AbortController()
        let idleTimer: NodeJS.Timeout | undefined
        const armTimer = () => {
          if (idleTimer) clearTimeout(idleTimer)
          idleTimer = setTimeout(() => controller.abort(new Error('下载超时（60 秒无数据）')), DOWNLOAD_IDLE_TIMEOUT_MS)
          idleTimer.unref?.()
        }

        try {
          armTimer()
          fs.rmSync(partPath, { force: true })
          const response = await fetch(url, { redirect: 'follow', signal: controller.signal })
          if (!response.ok || !response.body) {
            throw new Error(`HTTP ${response.status}`)
          }
          const lenHeader = Number.parseInt(response.headers.get('content-length') ?? '', 10)
          state.totalBytes = Number.isFinite(lenHeader) && lenHeader > 0 ? lenHeader : null
          let bytes = 0
          let windowBytes = 0
          let windowAt = Date.now()
          const readable = NodeReadable.fromWeb(response.body as WebReadableStream<Uint8Array>)
          readable.on('data', (chunk: Buffer) => {
            armTimer()
            bytes += chunk.length
            windowBytes += chunk.length
            if (bytes > MAX_ASSET_ARCHIVE_BYTES) {
              controller.abort(new Error('下载文件超过体积上限（128 MiB）'))
              return
            }
            const now = Date.now()
            if (now - windowAt >= 400) {
              state.speedBytesPerSec = Math.round((windowBytes * 1000) / Math.max(1, now - windowAt))
              windowBytes = 0
              windowAt = now
            }
            state.downloadedBytes = bytes
            if (state.totalBytes && state.totalBytes > 0) {
              state.progressPercent = Math.min(99, Math.round((bytes / state.totalBytes) * 100))
            }
          })
          await pipeline(readable, fs.createWriteStream(partPath), { signal: controller.signal })
          if (idleTimer) clearTimeout(idleTimer)

          const actualSha = await sha256FileHex(partPath)
          if (actualSha !== resolved.platformAsset.archiveSha256) {
            fs.rmSync(partPath, { force: true })
            throw new Error(`SHA-256 校验不匹配（预期 ${resolved.platformAsset.archiveSha256.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…）`)
          }

          fs.renameSync(partPath, finalZipPath)
          const extracted = await extractVerifiedArchive(finalZipPath, resolved.assetDir, resolved.platformAsset, {
            requireArchiveSha256: true,
          })
          fs.rmSync(finalZipPath, { force: true })
          if (!extracted.ok) {
            throw new Error(extracted.message)
          }

          state.progressPercent = 100
          state.error = null
          state.speedBytesPerSec = null
          return { ok: true, message: `已下载并校验 ${resolved.profile.label} ${resolved.profile.version}` }
        }
        catch (err) {
          if (idleTimer) clearTimeout(idleTimer)
          fs.rmSync(partPath, { force: true })
          fs.rmSync(finalZipPath, { force: true })
          lastError = `${state.sourceLabel}: ${err instanceof Error ? err.message : String(err)}`
        }
      }
      state.error = `全部镜像源下载失败（${lastError}），可改用本地离线包导入`
      return { ok: false, message: state.error }
    }
    finally {
      state.downloading = false
      state.speedBytesPerSec = null
      activeDownloads.delete(profileId)
    }
  })()

  activeDownloads.set(profileId, task)
  void task.catch(() => {})
  return { ok: true, message: '已开始后台下载联机引擎' }
}

/** 导入本地离线压缩包（强制校验压缩包或包内白名单核心文件 SHA-256） */
export async function importManagedAssetArchive(
  profileId: string,
  payload: Readable,
): Promise<{ ok: true, message: string, status: TunnelAssetStatus } | { ok: false, message: string }> {
  const resolved = resolveManagedAssetPaths(profileId)
  if (!resolved) {
    return { ok: false, message: `当前平台（${getCurrentPlatformArchKey()}）暂不支持导入 ${profileId}` }
  }
  const tmpDir = path.join(resolveNetworkToolsRoot(), '.tmp')
  fs.mkdirSync(tmpDir, { recursive: true })
  const format = resolvePlatformArchiveFormat(resolved.platformAsset)
  const ext = format === 'tar.gz' ? '.tar.gz' : '.zip'
  const tempArchivePath = path.join(tmpDir, `import-${profileId}-${process.pid}-${Date.now()}${ext}`)
  let total = 0

  try {
    const out = fs.createWriteStream(tempArchivePath)
    payload.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_ASSET_ARCHIVE_BYTES) {
        payload.destroy(new Error('离线包超过体积上限（128 MiB）'))
      }
    })
    await pipeline(payload, out)

    const extracted = await extractVerifiedArchive(tempArchivePath, resolved.assetDir, resolved.platformAsset, {
      requireArchiveSha256: true,
    })
    if (!extracted.ok) {
      return { ok: false, message: extracted.message }
    }

    const state = getOrCreateDownloadState(profileId)
    state.error = null
    state.progressPercent = 100
    state.downloading = false
    const status = await getManagedAssetStatus(profileId)
    return {
      ok: true,
      message: `已校验并导入 ${resolved.profile.label} ${resolved.profile.version}`,
      status,
    }
  }
  catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : '导入离线包失败' }
  }
  finally {
    fs.rmSync(tempArchivePath, { force: true })
  }
}
