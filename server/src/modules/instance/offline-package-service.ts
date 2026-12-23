import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'
import yauzl from 'yauzl'
import { z } from 'zod'
import type { OfflinePackageInspectResult } from '../../../../shared/contracts/instance'
import { ArchiveEntries, type ArchiveExtractLimits } from '../../infra/backup/archive-entries'
import { validateSteamcmdAppUpdateResult } from '../../infra/container/steamcmd-app-update-result'
import { listDstServerBinaryCandidates, resolveDefaultDstBinaryPlatform } from '../../infra/game-adapter/dst/cluster-config'
import { DST_APP_ID } from '../../infra/game-adapter/dst/constants'
import { diagnoseDstInstallReadiness } from '../../infra/game-adapter/dst/install-readiness'
import { parseKeyValuesRoot, readKeyValues } from '../../shared/steam-update/app-info'

export const OFFLINE_PACKAGE_LIMITS: ArchiveExtractLimits = {
  maxEntries: 100_000,
  maxTotalUncompressedBytes: 16 * 1024 * 1024 * 1024,
  maxDepth: 32,
}

export const OFFLINE_PACKAGE_DISK_HEADROOM_BYTES = 512 * 1024 * 1024

const OFFLINE_MANIFEST_FILE = 'offline-manifest.json'
const OFFLINE_SMALL_FILE_MAX_BYTES = 64 * 1024
const DST_SERVER_PREFIX = 'dst-server/'
const STEAMCMD_RUNTIME_PREFIX = 'steamcmd/runtime/'
const STAGING_PREFIX = '.bsp-offline-staging-'
const OLD_BACKUP_PREFIX = '.bsp-offline-old-'
const PROGRESS_INTERVAL_MS = 250
const PROGRESS_INTERVAL_BYTES = 16 * 1024 * 1024
const REDIST_DIRS = new Set(['dxredist', 'vcredist', '_commonredist'])

const offlineManifestSchema = z.object({
  schemaVersion: z.literal(1),
  packedAt: z.string().trim().min(1).optional(),
  appId: z.string().trim().min(1),
  buildId: z.string().trim().min(1).optional(),
  gameVersion: z.string().trim().min(1).optional(),
  binaryPath: z.string().trim().min(1),
  includesSteamcmd: z.boolean().optional(),
  includesRedist: z.boolean().optional(),
  fileCount: z.number().int().nonnegative().optional(),
  uncompressedSize: z.number().int().nonnegative().optional(),
})

export interface OfflinePackageDiskSpaceCheckResult {
  ok: boolean
  availableBytes?: number
  requiredBytes?: number
  error?: string
}

export type OfflinePackageInspectOutcome
  = | { ok: true, info: OfflinePackageInspectResult, dstServerBytes?: number }
    | { ok: false, error: string }

export interface InstallDstFromOfflinePackageInput {
  packagePath: string
  installPath: string
  appId?: string
  steamcmdRoot?: string
  signal?: AbortSignal
  onProgress?: (extractedBytes: number, totalBytes: number, currentEntry: string) => void
  onLogLine?: (line: string) => void
  platform?: NodeJS.Platform
}

export interface InstallDstFromOfflinePackageResult {
  ok: boolean
  error?: string
  info?: OfflinePackageInspectResult
  steamcmdInstalled?: boolean
}

function isWindowsDriveAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value)
}

function isAbsolutePathAnyPlatform(value: string): boolean {
  return path.isAbsolute(value) || isWindowsDriveAbsolutePath(value)
}

function isExistingRegularFile(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isFile()
  }
  catch {
    return false
  }
}

function isPathInsideDirectory(candidatePath: string, containerDir: string): boolean {
  const normCandidate = path.resolve(candidatePath)
  const normContainer = path.resolve(containerDir)
  const a = process.platform === 'win32' || isWindowsDriveAbsolutePath(normCandidate)
    ? path.win32.normalize(normCandidate).toLowerCase()
    : normCandidate
  const b = process.platform === 'win32' || isWindowsDriveAbsolutePath(normContainer)
    ? path.win32.normalize(normContainer).toLowerCase()
    : normContainer
  const sep = (process.platform === 'win32' || isWindowsDriveAbsolutePath(normContainer)) ? '\\' : path.sep
  const prefix = b.endsWith(sep) ? b : `${b}${sep}`
  return a === b || a.startsWith(prefix)
}

function normalizeAndValidateZipEntryName(raw: string, directory: boolean): string {
  if (raw.includes('\\') || raw.includes('\0') || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    throw new Error(`离线安装包内出现非法路径条目: ${raw}`)
  }
  const name = raw.replace(/^\.\//, '').replace(/\/$/, '')
  const parts = name.split('/')
  if (!name || parts.some(part => !part || part === '.' || part === '..')) {
    throw new Error(`离线安装包内出现非法路径条目: ${raw}`)
  }
  if (parts.length > (OFFLINE_PACKAGE_LIMITS.maxDepth ?? 32)) {
    throw new Error('离线安装包目录深度超过上限')
  }
  return directory ? `${name}/` : name
}

function assertSafeZipEntryAttributes(entry: yauzl.Entry, directory: boolean): void {
  if (entry.generalPurposeBitFlag & 1) {
    throw new Error('不支持加密的离线安装包')
  }
  const type = (entry.externalFileAttributes >>> 16) & 0xf000
  if (type && type !== (directory ? 0x4000 : 0x8000)) {
    throw new Error('离线安装包不允许包含符号链接或特殊文件')
  }
}

function validateManifestBinaryPath(rawBinaryPath: string, platform: NodeJS.Platform): string {
  const normalized = rawBinaryPath.trim().replace(/\\/g, '/')
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.includes('\0')) {
    throw new Error('离线安装包清单中的服务端可执行路径无效')
  }
  const parts = normalized.split('/')
  if (parts.some(part => !part || part === '.' || part === '..')) {
    throw new Error('离线安装包清单中的服务端可执行路径无效')
  }
  const isExe = normalized.toLowerCase().endsWith('.exe')
  if (platform === 'win32' && !isExe) {
    throw new Error('离线安装包不适用于当前 Windows 平台（缺少 .exe 服务端程序）')
  }
  if (platform !== 'win32' && isExe) {
    throw new Error('离线安装包不适用于当前 Linux 平台')
  }
  return parts.join('/')
}

function assertSafeDstServerRelativePath(relativeName: string): void {
  const trimmed = relativeName.replace(/\/$/, '')
  if (!trimmed) {
    return
  }
  const firstSegment = trimmed.split('/')[0]?.toLowerCase() ?? ''
  if (firstSegment === 'klei-storage') {
    throw new Error('离线安装包不能包含实例存档目录 klei-storage')
  }
  if (firstSegment.startsWith(STAGING_PREFIX) || firstSegment.startsWith(OLD_BACKUP_PREFIX)) {
    throw new Error(`离线安装包包含保留的临时目录名: ${firstSegment}`)
  }
}

async function openZip(zipPath: string): Promise<yauzl.ZipFile> {
  try {
    return await yauzl.openPromise(zipPath, { lazyEntries: true, autoClose: false, strictFileNames: false })
  }
  catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`离线安装包无法打开或已损坏: ${detail}`, { cause: error })
  }
}

async function closeZip(zip: yauzl.ZipFile): Promise<void> {
  await new Promise<void>((resolve) => {
    const cleanup = () => { zip.off('close', onClose); zip.off('error', onError) }
    const onClose = () => { cleanup(); resolve() }
    const onError = () => { cleanup(); resolve() }
    zip.once('close', onClose).once('error', onError)
    try {
      zip.close()
    }
    catch {
      cleanup()
      resolve()
    }
  })
}

async function readNextZipEntry(zip: yauzl.ZipFile): Promise<yauzl.Entry | null> {
  return new Promise<yauzl.Entry | null>((resolve, reject) => {
    const cleanup = () => { zip.off('entry', onEntry); zip.off('end', onEnd); zip.off('error', onError) }
    const onEntry = (value: yauzl.Entry) => { cleanup(); resolve(value) }
    const onEnd = () => { cleanup(); resolve(null) }
    const onError = (error: Error) => { cleanup(); reject(error) }
    zip.once('entry', onEntry).once('end', onEnd).once('error', onError)
    zip.readEntry()
  })
}

async function readSmallZipEntryUtf8(zip: yauzl.ZipFile, entry: yauzl.Entry, maxBytes = OFFLINE_SMALL_FILE_MAX_BYTES): Promise<string> {
  if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0 || entry.uncompressedSize > maxBytes) {
    throw new Error(`离线安装包元数据文件超过大小上限: ${entry.fileName}`)
  }
  const stream = await zip.openReadStreamPromise(entry)
  const chunks: Buffer[] = []
  let total = 0
  let crc = 0
  for await (const rawChunk of stream) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
    total += chunk.length
    if (total > maxBytes || total > entry.uncompressedSize) {
      throw new Error(`离线安装包元数据文件超出大小上限: ${entry.fileName}`)
    }
    crc = zlib.crc32(chunk, crc)
    chunks.push(chunk)
  }
  if (total !== entry.uncompressedSize || (crc >>> 0) !== (entry.crc32 >>> 0)) {
    throw new Error(`离线安装包元数据文件校验失败: ${entry.fileName}`)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parseBuildIdFromAcf(acfText: string, expectedAppId: string): string | null {
  try {
    const root = parseKeyValuesRoot(acfText, 'AppState', true)
    if (readKeyValues(root, 'appid') !== expectedAppId) {
      return null
    }
    const buildId = readKeyValues(root, 'buildid')
    if (typeof buildId === 'string' && /^[1-9]\d*$/.test(buildId)) {
      return buildId
    }
    return null
  }
  catch {
    return null
  }
}

export function validateOfflinePackageFilePath(rawPath: string): { ok: true, resolvedPath: string, sizeBytes: number } | { ok: false, error: string } {
  const trimmed = rawPath.trim()
  if (!trimmed) {
    return { ok: false, error: '离线安装包路径不能为空' }
  }
  if (trimmed.includes('\0')) {
    return { ok: false, error: '离线安装包路径包含非法字符' }
  }
  if (!isAbsolutePathAnyPlatform(trimmed)) {
    return { ok: false, error: '离线安装包路径必须为绝对路径' }
  }
  const resolvedPath = path.resolve(trimmed)
  if (path.extname(resolvedPath).toLowerCase() !== '.zip') {
    return { ok: false, error: '离线安装包必须为 .zip 格式' }
  }
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(resolvedPath)
  }
  catch {
    return { ok: false, error: '离线安装包文件不存在或无法访问' }
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { ok: false, error: '离线安装包路径必须指向普通 .zip 文件（不支持目录或符号链接）' }
  }
  return { ok: true, resolvedPath, sizeBytes: stat.size }
}

/** 校验目标目录所在磁盘剩余空间是否满足离线包解压要求（含安全余量）。 */
export function checkOfflinePackageDiskSpace(
  targetDir: string,
  requiredUncompressedBytes: number,
  statfs: (target: string) => Pick<fs.StatsFs, 'bavail' | 'bsize'> = fs.statfsSync,
): OfflinePackageDiskSpaceCheckResult {
  const requiredBytes = Math.max(0, requiredUncompressedBytes) + OFFLINE_PACKAGE_DISK_HEADROOM_BYTES
  let cursor = path.resolve(targetDir)
  let existingDir: string | null = null
  while (true) {
    try {
      if (fs.existsSync(cursor)) {
        existingDir = cursor
        break
      }
    }
    catch {
      break
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) {
      break
    }
    cursor = parent
  }
  if (!existingDir) {
    return { ok: true }
  }
  try {
    const stats = statfs(existingDir)
    const availableBytes = Number(stats.bavail) * Number(stats.bsize)
    if (!Number.isFinite(availableBytes) || availableBytes < 0) {
      return { ok: true }
    }
    if (availableBytes < requiredBytes) {
      const reqGb = (requiredBytes / (1024 ** 3)).toFixed(1)
      const availGb = (availableBytes / (1024 ** 3)).toFixed(1)
      return {
        ok: false,
        availableBytes,
        requiredBytes,
        error: `目标磁盘可用空间不足（需要约 ${reqGb} GB，当前可用 ${availGb} GB）`,
      }
    }
    return { ok: true, availableBytes, requiredBytes }
  }
  catch {
    return { ok: true }
  }
}

/** 只读扫描离线安装包中心目录与元数据，校验安全边界、平台兼容性与必需结构。 */
export async function inspectOfflinePackage(
  rawPackagePath: string,
  options: { appId?: string, platform?: NodeJS.Platform } = {},
): Promise<OfflinePackageInspectOutcome> {
  const expectedAppId = (options.appId ?? DST_APP_ID).trim() || DST_APP_ID
  const platform = options.platform ?? resolveDefaultDstBinaryPlatform()
  const pathCheck = validateOfflinePackageFilePath(rawPackagePath)
  if (!pathCheck.ok) {
    return { ok: false, error: pathCheck.error }
  }

  let zip: yauzl.ZipFile | undefined
  try {
    zip = await openZip(pathCheck.resolvedPath)
    const seenEntries = new Set<string>()
    const entryKinds = new Map<string, boolean>()
    const dstServerFiles = new Set<string>()
    let totalEntries = 0
    let totalDeclaredBytes = 0
    let whiteListFileCount = 0
    let whiteListUncompressedBytes = 0
    let dstServerBytes = 0
    let hasDataFile = false
    let hasRedist = false
    let hasSteamcmdExe = false
    let manifestRaw: string | null = null
    let acfRaw: string | null = null
    let versionRaw: string | null = null
    const expectedAcfRelative = `${DST_SERVER_PREFIX}steamapps/appmanifest_${expectedAppId}.acf`
    const expectedVersionRelative = `${DST_SERVER_PREFIX}version.txt`
    const expectedSteamcmdExe = `${STEAMCMD_RUNTIME_PREFIX}steamcmd.exe`

    while (true) {
      const entry = await readNextZipEntry(zip)
      if (!entry) {
        break
      }
      const directory = entry.fileName.endsWith('/')
      assertSafeZipEntryAttributes(entry, directory)
      const normalizedWithSlash = normalizeAndValidateZipEntryName(entry.fileName, directory)
      const key = normalizedWithSlash.replace(/\/$/, '')
      if (seenEntries.has(key)) {
        throw new Error(`离线安装包条目重复: ${key}`)
      }
      totalEntries += 1
      if (totalEntries > OFFLINE_PACKAGE_LIMITS.maxEntries) {
        throw new Error(`离线安装包条目数超过上限（${OFFLINE_PACKAGE_LIMITS.maxEntries}）`)
      }
      if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0) {
        throw new Error(`离线安装包文件大小无效: ${key}`)
      }
      totalDeclaredBytes += entry.uncompressedSize
      if (totalDeclaredBytes > OFFLINE_PACKAGE_LIMITS.maxTotalUncompressedBytes) {
        throw new Error('离线安装包解压后总大小超过上限')
      }
      const parts = key.split('/')
      for (let i = 1; i < parts.length; i += 1) {
        const parent = parts.slice(0, i).join('/')
        if (entryKinds.get(parent) === false) {
          throw new Error(`离线安装包文件与目录冲突: ${parent}`)
        }
        entryKinds.set(parent, true)
      }
      if (entryKinds.has(key) && entryKinds.get(key) !== directory) {
        throw new Error(`离线安装包文件与目录冲突: ${key}`)
      }
      seenEntries.add(key)
      entryKinds.set(key, directory)

      if (key === OFFLINE_MANIFEST_FILE && !directory) {
        manifestRaw = await readSmallZipEntryUtf8(zip, entry)
        continue
      }
      if (key === 'dst-server' || key.startsWith(DST_SERVER_PREFIX)) {
        const relative = key === 'dst-server' ? '' : key.slice(DST_SERVER_PREFIX.length)
        assertSafeDstServerRelativePath(relative)
        if (!directory && relative) {
          dstServerFiles.add(relative)
          whiteListFileCount += 1
          whiteListUncompressedBytes += entry.uncompressedSize
          dstServerBytes += entry.uncompressedSize
          const lowerRel = relative.toLowerCase()
          if (lowerRel.startsWith('data/')) {
            hasDataFile = true
          }
          const topSeg = lowerRel.split('/')[0] ?? ''
          if (REDIST_DIRS.has(topSeg)) {
            hasRedist = true
          }
          if (key === expectedAcfRelative) {
            acfRaw = await readSmallZipEntryUtf8(zip, entry)
          }
          else if (key === expectedVersionRelative && entry.uncompressedSize <= OFFLINE_SMALL_FILE_MAX_BYTES) {
            versionRaw = await readSmallZipEntryUtf8(zip, entry)
          }
        }
        continue
      }
      if (key === 'steamcmd/runtime' || key.startsWith(STEAMCMD_RUNTIME_PREFIX)) {
        if (!directory) {
          whiteListFileCount += 1
          whiteListUncompressedBytes += entry.uncompressedSize
          if (key.toLowerCase() === expectedSteamcmdExe) {
            hasSteamcmdExe = true
          }
        }
      }
    }

    let schemaVersion: number | null = null
    let packedAt: string | null = null
    let buildId: string | null = null
    let gameVersion: string | null = null
    let binaryPath: string | null = null
    let hasManifest = false
    let manifestIncludesRedist: boolean | undefined

    if (manifestRaw !== null) {
      let json: unknown
      try {
        json = JSON.parse(manifestRaw)
      }
      catch {
        return { ok: false, error: '离线安装包清单 offline-manifest.json 不是有效 JSON' }
      }
      const parsed = offlineManifestSchema.safeParse(json)
      if (!parsed.success) {
        return { ok: false, error: '离线安装包清单 offline-manifest.json 格式无效' }
      }
      if (parsed.data.appId !== expectedAppId) {
        return { ok: false, error: `离线安装包游戏 AppID 不匹配（期望 ${expectedAppId}，包内为 ${parsed.data.appId}）` }
      }
      binaryPath = validateManifestBinaryPath(parsed.data.binaryPath, platform)
      if (!dstServerFiles.has(binaryPath)) {
        return { ok: false, error: `离线安装包缺少清单声明的服务端程序: dst-server/${binaryPath}` }
      }
      hasManifest = true
      schemaVersion = parsed.data.schemaVersion
      packedAt = parsed.data.packedAt ?? null
      buildId = parsed.data.buildId ?? null
      gameVersion = parsed.data.gameVersion ?? null
      manifestIncludesRedist = parsed.data.includesRedist
    }
    else {
      for (const candidate of listDstServerBinaryCandidates(platform)) {
        const relCandidate = `${candidate.binDir}/${candidate.executable}`
        if (dstServerFiles.has(relCandidate)) {
          binaryPath = relCandidate
          break
        }
      }
      if (!binaryPath) {
        const otherPlatform: NodeJS.Platform = platform === 'win32' ? 'linux' : 'win32'
        const hasOtherPlatformBinary = listDstServerBinaryCandidates(otherPlatform)
          .some(candidate => dstServerFiles.has(`${candidate.binDir}/${candidate.executable}`))
        if (hasOtherPlatformBinary) {
          return {
            ok: false,
            error: platform === 'win32'
              ? '离线安装包不适用于当前 Windows 平台'
              : '离线安装包不适用于当前 Linux 平台',
          }
        }
        return { ok: false, error: '不是有效的饥荒服务端离线包（缺少 dst-server 核心可执行文件）' }
      }
    }

    if (!hasDataFile) {
      return { ok: false, error: '离线安装包不完整（缺少 dst-server/data 资源目录）' }
    }
    if (!dstServerFiles.has(`steamapps/appmanifest_${expectedAppId}.acf`)) {
      return { ok: false, error: `离线安装包不完整（缺少 dst-server/steamapps/appmanifest_${expectedAppId}.acf）` }
    }
    if (!buildId && acfRaw) {
      buildId = parseBuildIdFromAcf(acfRaw, expectedAppId)
    }
    if (!gameVersion && versionRaw) {
      const cleaned = versionRaw.trim()
      if (cleaned) {
        gameVersion = cleaned
      }
    }

    return {
      ok: true,
      dstServerBytes,
      info: {
        packagePath: pathCheck.resolvedPath,
        fileName: path.basename(pathCheck.resolvedPath),
        archiveSizeBytes: pathCheck.sizeBytes,
        schemaVersion,
        appId: expectedAppId,
        buildId,
        gameVersion,
        binaryPath,
        packedAt,
        includesSteamcmd: hasSteamcmdExe,
        includesRedist: manifestIncludesRedist ?? hasRedist,
        fileCount: whiteListFileCount,
        uncompressedSizeBytes: whiteListUncompressedBytes,
        hasManifest,
      },
    }
  }
  catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '离线安装包预检失败' }
  }
  finally {
    if (zip) {
      await closeZip(zip)
    }
  }
}

function cleanupStaleOfflineTempDirs(installPath: string): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(installPath, { withFileTypes: true })
  }
  catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue
    }
    if (entry.name.startsWith(STAGING_PREFIX) || entry.name.startsWith(OLD_BACKUP_PREFIX)) {
      fs.rmSync(path.join(installPath, entry.name), { recursive: true, force: true })
    }
  }
}

function commitStagingIntoInstallPath(stagingDir: string, installPath: string, stamp: string): void {
  const oldBackupDir = path.join(installPath, `${OLD_BACKUP_PREFIX}${stamp}`)
  const movedToInstall: string[] = []
  const movedToBackup: string[] = []
  const topEntries = fs.readdirSync(stagingDir)
  try {
    for (const name of topEntries) {
      // 双保险：严禁触碰当前实例的存档与配置目录
      if (name.toLowerCase() === 'klei-storage') {
        continue
      }
      const source = path.join(stagingDir, name)
      const destination = path.join(installPath, name)
      if (fs.existsSync(destination)) {
        fs.mkdirSync(oldBackupDir, { recursive: true })
        fs.renameSync(destination, path.join(oldBackupDir, name))
        movedToBackup.push(name)
      }
      fs.renameSync(source, destination)
      movedToInstall.push(name)
    }
  }
  catch (error) {
    // 尽量回滚到提交前状态，避免半新半旧
    for (let i = movedToInstall.length - 1; i >= 0; i -= 1) {
      const name = movedToInstall[i]!
      try {
        fs.renameSync(path.join(installPath, name), path.join(stagingDir, name))
      }
      catch {
        // best-effort rollback
      }
    }
    for (let i = movedToBackup.length - 1; i >= 0; i -= 1) {
      const name = movedToBackup[i]!
      try {
        fs.renameSync(path.join(oldBackupDir, name), path.join(installPath, name))
      }
      catch {
        // best-effort rollback
      }
    }
    throw error
  }
  finally {
    fs.rmSync(oldBackupDir, { recursive: true, force: true })
  }
}

function tryCommitSteamcmdRuntime(
  steamcmdTempDir: string,
  steamcmdRoot: string,
  onLogLine?: (line: string) => void,
): boolean {
  const stagedExe = path.join(steamcmdTempDir, 'steamcmd.exe')
  const runtimeDir = path.join(steamcmdRoot, 'runtime')
  const targetExe = path.join(runtimeDir, 'steamcmd.exe')
  if (!isExistingRegularFile(stagedExe)) {
    return false
  }
  if (isExistingRegularFile(targetExe)) {
    onLogLine?.('检测到本机已存在 SteamCMD，跳过覆盖全局目录')
    return false
  }
  try {
    fs.mkdirSync(path.join(steamcmdRoot, 'home'), { recursive: true })
    if (fs.existsSync(runtimeDir)) {
      const existing = fs.readdirSync(runtimeDir)
      if (existing.length > 0) {
        onLogLine?.('检测到全局 SteamCMD 目录非空，已跳过自动覆盖')
        return false
      }
      fs.rmdirSync(runtimeDir)
    }
    fs.renameSync(steamcmdTempDir, runtimeDir)
    onLogLine?.(`已从离线包初始化全局 SteamCMD：${targetExe}`)
    return true
  }
  catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    onLogLine?.(`[告警] 离线包内置 SteamCMD 落盘跳过：${msg}`)
    return false
  }
}

async function extractZipEntryToFile(input: {
  zip: yauzl.ZipFile
  entry: yauzl.Entry
  targetPath: string
  signal?: AbortSignal
  onChunk: (chunkLength: number) => void
}): Promise<void> {
  const { zip, entry, targetPath, signal, onChunk } = input
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o755 })
  let crc = 0
  let written = 0
  const check = new Transform({
    transform(rawChunk, _encoding, callback) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
      written += chunk.length
      if (written > entry.uncompressedSize) {
        callback(new Error(`离线安装包文件大小与声明不符: ${entry.fileName}`))
        return
      }
      crc = zlib.crc32(chunk, crc)
      onChunk(chunk.length)
      callback(null, chunk)
    },
  })
  const readStream = await zip.openReadStreamPromise(entry)
  await pipeline(readStream, check, fs.createWriteStream(targetPath, { flags: 'wx', mode: 0o644 }), { signal })
  if (written !== entry.uncompressedSize || (crc >>> 0) !== (entry.crc32 >>> 0)) {
    throw new Error(`离线安装包文件校验失败: ${entry.fileName}`)
  }
}

/**
 * 将本地离线包流式解压到目标实例同卷暂存目录，完成 CRC32 与完整性校验后原子提交。
 * - 全程仅写入目标 installPath（保护已有 klei-storage），绝不触碰其他世界实例；
 * - 若离线包包含 steamcmd/runtime/steamcmd.exe 且全局 steamcmd.exe 尚不存在，则非破坏性顺带落盘。
 */
export async function installDstFromOfflinePackage(
  input: InstallDstFromOfflinePackageInput,
): Promise<InstallDstFromOfflinePackageResult> {
  const appId = (input.appId ?? DST_APP_ID).trim() || DST_APP_ID
  const platform = input.platform ?? resolveDefaultDstBinaryPlatform()
  let stagingDir: string | null = null
  let steamcmdTempDir: string | null = null
  let zip: yauzl.ZipFile | undefined

  try {
    input.signal?.throwIfAborted()
    input.onLogLine?.('正在校验离线安装包...')
    const inspected = await inspectOfflinePackage(input.packagePath, { appId, platform })
    if (!inspected.ok) {
      return { ok: false, error: inspected.error }
    }
    const resolvedPackagePath = inspected.info.packagePath
    const resolvedInstallPath = path.resolve(input.installPath)
    if (isPathInsideDirectory(resolvedPackagePath, resolvedInstallPath)) {
      return { ok: false, error: '离线安装包不能位于目标实例安装目录内' }
    }

    const diskCheck = checkOfflinePackageDiskSpace(resolvedInstallPath, inspected.info.uncompressedSizeBytes)
    if (!diskCheck.ok) {
      return { ok: false, error: diskCheck.error }
    }

    fs.mkdirSync(resolvedInstallPath, { recursive: true })
    cleanupStaleOfflineTempDirs(resolvedInstallPath)

    const stamp = `${process.pid}-${Date.now()}`
    stagingDir = path.join(resolvedInstallPath, `${STAGING_PREFIX}${stamp}`)
    fs.mkdirSync(stagingDir, { recursive: true })

    const steamcmdRoot = input.steamcmdRoot?.trim()
    const shouldExtractSteamcmd = Boolean(
      inspected.info.includesSteamcmd
      && steamcmdRoot
      && !isExistingRegularFile(path.join(steamcmdRoot, 'runtime', 'steamcmd.exe')),
    )
    if (shouldExtractSteamcmd && steamcmdRoot) {
      try {
        fs.mkdirSync(steamcmdRoot, { recursive: true })
        steamcmdTempDir = path.join(steamcmdRoot, `runtime.offline-tmp.${stamp}`)
        fs.mkdirSync(steamcmdTempDir, { recursive: true })
      }
      catch (error) {
        steamcmdTempDir = null
        const msg = error instanceof Error ? error.message : String(error)
        input.onLogLine?.(`[告警] 无法创建 SteamCMD 暂存目录，跳过顺带初始化：${msg}`)
      }
    }

    const dstEntriesGuard = new ArchiveEntries(stagingDir, OFFLINE_PACKAGE_LIMITS)
    const steamcmdEntriesGuard = steamcmdTempDir ? new ArchiveEntries(steamcmdTempDir, OFFLINE_PACKAGE_LIMITS) : null

    input.onLogLine?.(
      `正在解压离线安装包（${inspected.info.fileName}`
      + `${inspected.info.gameVersion ? `，版本 ${inspected.info.gameVersion}` : ''}`
      + `${inspected.info.buildId ? `，Build ${inspected.info.buildId}` : ''}）...`,
    )

    zip = await openZip(resolvedPackagePath)
    const totalBytes = steamcmdTempDir
      ? inspected.info.uncompressedSizeBytes
      : (inspected.dstServerBytes ?? inspected.info.uncompressedSizeBytes)
    let extractedBytes = 0
    let lastReportAt = 0
    let lastReportBytes = 0
    const reportProgress = (entryName: string, force = false) => {
      const now = Date.now()
      if (!force && now - lastReportAt < PROGRESS_INTERVAL_MS && extractedBytes - lastReportBytes < PROGRESS_INTERVAL_BYTES) {
        return
      }
      lastReportAt = now
      lastReportBytes = extractedBytes
      input.onProgress?.(extractedBytes, totalBytes, entryName)
    }

    while (true) {
      input.signal?.throwIfAborted()
      const entry = await readNextZipEntry(zip)
      if (!entry) {
        break
      }
      const directory = entry.fileName.endsWith('/')
      assertSafeZipEntryAttributes(entry, directory)
      const normalized = normalizeAndValidateZipEntryName(entry.fileName, directory)
      const key = normalized.replace(/\/$/, '')

      if (key === 'dst-server' || key.startsWith(DST_SERVER_PREFIX)) {
        const relative = key === 'dst-server' ? '' : key.slice(DST_SERVER_PREFIX.length)
        assertSafeDstServerRelativePath(relative)
        if (!relative) {
          continue
        }
        const guardedPath = dstEntriesGuard.accept(directory ? `${relative}/` : relative, directory, entry.uncompressedSize)
        if (directory) {
          fs.mkdirSync(guardedPath, { recursive: true, mode: 0o755 })
          continue
        }
        await extractZipEntryToFile({
          zip,
          entry,
          targetPath: guardedPath,
          signal: input.signal,
          onChunk: (len) => {
            extractedBytes += len
            reportProgress(entry.fileName)
          },
        })
        continue
      }

      if (steamcmdTempDir && steamcmdEntriesGuard && (key === 'steamcmd/runtime' || key.startsWith(STEAMCMD_RUNTIME_PREFIX))) {
        const relative = key === 'steamcmd/runtime' ? '' : key.slice(STEAMCMD_RUNTIME_PREFIX.length)
        if (!relative) {
          continue
        }
        const guardedPath = steamcmdEntriesGuard.accept(directory ? `${relative}/` : relative, directory, entry.uncompressedSize)
        if (directory) {
          fs.mkdirSync(guardedPath, { recursive: true, mode: 0o755 })
          continue
        }
        await extractZipEntryToFile({
          zip,
          entry,
          targetPath: guardedPath,
          signal: input.signal,
          onChunk: (len) => {
            extractedBytes += len
            reportProgress(entry.fileName)
          },
        })
      }
    }

    await closeZip(zip)
    zip = undefined
    input.signal?.throwIfAborted()

    reportProgress('complete', true)
    if (extractedBytes < totalBytes) {
      input.onProgress?.(totalBytes, totalBytes, 'complete')
    }
    input.onLogLine?.('正在校验解压后的服务端文件完整性...')

    const readiness = diagnoseDstInstallReadiness(stagingDir, platform)
    if (!readiness.ready) {
      throw new Error(`离线安装包解压后校验失败：${readiness.message}`)
    }
    const manifestCheck = validateSteamcmdAppUpdateResult({ ok: true, output: '' }, stagingDir, appId, { platform })
    if (!manifestCheck.ok) {
      throw new Error(`离线安装包解压后校验失败：${manifestCheck.output.trim()}`)
    }

    commitStagingIntoInstallPath(stagingDir, resolvedInstallPath, stamp)
    input.onLogLine?.('离线包解压并提交完成')

    let steamcmdInstalled = false
    if (steamcmdTempDir && steamcmdRoot) {
      steamcmdInstalled = tryCommitSteamcmdRuntime(steamcmdTempDir, steamcmdRoot, input.onLogLine)
    }

    return {
      ok: true,
      info: inspected.info,
      steamcmdInstalled,
    }
  }
  catch (error) {
    if (input.signal?.aborted) {
      throw error
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : '离线安装包解压失败',
    }
  }
  finally {
    if (zip) {
      await closeZip(zip)
    }
    if (stagingDir) {
      fs.rmSync(stagingDir, { recursive: true, force: true })
    }
    if (steamcmdTempDir) {
      fs.rmSync(steamcmdTempDir, { recursive: true, force: true })
    }
  }
}
