import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { app } from 'electron'
import type {
  DesktopExistingDataRootCandidate,
  DesktopPreferencesPatch,
  DesktopPreferencesSnapshot,
  DriveSpaceInfo,
} from '@shared/contracts/desktop-ipc'
import {
  isSameWindowsPath,
  joinWindowsPath,
  normalizeWindowsDirectoryPath,
  validateDesktopAsciiDirectoryPath,
  validateDesktopDataPathAgainstInstallDir,
} from '@shared/desktop-path'
import { inspectExistingDataRoot } from './data-root-migration'
import type { DesktopConfig, DesktopNetworkConfig, RemoteWorkspaceEntry, TrustedCertificateRecord } from './types'

const execFileAsync = promisify(execFile)

export function isPortableRuntime(
  execPath = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.BSP_DESKTOP_PORTABLE === '1') {
    return true
  }
  try {
    return fs.existsSync(path.join(path.dirname(execPath), '.portable'))
  }
  catch {
    return false
  }
}

export function resolveDesktopAppRoot(
  options: {
    execPath?: string
    env?: NodeJS.ProcessEnv
    appDataDir?: string
  } = {},
): string {
  const env = options.env ?? process.env
  const explicit = env.BSP_DESKTOP_APP_ROOT?.trim()
  if (explicit) {
    return path.resolve(explicit)
  }
  const execPath = options.execPath ?? process.execPath
  if (isPortableRuntime(execPath, env)) {
    return path.join(path.dirname(execPath), 'portable-data')
  }
  const baseAppData = options.appDataDir
    ?? (() => {
      try {
        return app.getPath('appData')
      }
      catch {
        return env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
      }
    })()
  return path.join(baseAppData, 'BubbleSharkPanel')
}

export function validateAsciiDirectoryPath(rawPath: string): string | undefined {
  return validateDesktopAsciiDirectoryPath(rawPath)
}

function normalizeStoredDirectoryPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return normalizeWindowsDirectoryPath(trimmed)
  }
  return path.resolve(trimmed)
}

function joinDirectoryPath(base: string, segment: string): string {
  if (/^[A-Za-z]:[\\/]/.test(base.trim())) {
    return joinWindowsPath(base, segment)
  }
  return path.join(base, segment)
}

function isSameDirectoryPath(a: string, b: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(a.trim()) && /^[A-Za-z]:[\\/]/.test(b.trim())) {
    return isSameWindowsPath(a, b)
  }
  return path.resolve(a) === path.resolve(b)
}

export function pickRecommendedDrive(drives: DriveSpaceInfo[]): DriveSpaceInfo | null {
  if (drives.length === 0) {
    return null
  }
  const nonSystem = drives.filter(d => !d.isSystemDrive)
  const pool = nonSystem.length > 0 ? nonSystem : drives
  const sorted = [...pool].sort((a, b) => b.freeGb - a.freeGb)
  return sorted[0] ?? null
}

export function detectLocalDrivesViaStatfs(
  systemDriveLetter: string,
  statfs: typeof fs.statfsSync = fs.statfsSync,
): DriveSpaceInfo[] {
  const normalizedSys = systemDriveLetter.replace(':', '').trim().toUpperCase() || 'C'
  const list: DriveSpaceInfo[] = []
  for (let code = 67; code <= 90; code += 1) {
    const letter = String.fromCharCode(code)
    const rootPath = `${letter}:\\`
    try {
      const stats = statfs(rootPath)
      const freeBytes = Number(stats.bavail) * Number(stats.bsize)
      const totalBytes = Number(stats.blocks) * Number(stats.bsize)
      if (!Number.isFinite(freeBytes) || !Number.isFinite(totalBytes) || totalBytes <= 0) {
        continue
      }
      list.push({
        letter,
        rootPath,
        freeGb: Math.round((freeBytes / (1024 ** 3)) * 10) / 10,
        totalGb: Math.round((totalBytes / (1024 ** 3)) * 10) / 10,
        isSystemDrive: letter === normalizedSys,
      })
    }
    catch {
      // 盘符不存在或不可访问，跳过
    }
  }
  return list
}

export async function detectLocalDrives(): Promise<DriveSpaceInfo[]> {
  const systemDriveLetter = (process.env.SystemDrive || 'C:').replace(':', '').toUpperCase()
  if (process.platform !== 'win32') {
    return [{
      letter: systemDriveLetter,
      rootPath: `${systemDriveLetter}:\\`,
      freeGb: 100,
      totalGb: 256,
      isSystemDrive: true,
    }]
  }

  try {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Select-Object DeviceID,FreeSpace,Size | ConvertTo-Json -Compress",
    ], { timeout: 6_000 })

    const trimmed = stdout.trim()
    if (trimmed) {
      const parsed = JSON.parse(trimmed) as
        | { DeviceID?: string, FreeSpace?: number, Size?: number }
        | Array<{ DeviceID?: string, FreeSpace?: number, Size?: number }>
      const rows = Array.isArray(parsed) ? parsed : [parsed]
      const list: DriveSpaceInfo[] = []
      for (const row of rows) {
        const id = typeof row.DeviceID === 'string' ? row.DeviceID.trim() : ''
        if (!/^[A-Za-z]:$/.test(id)) {
          continue
        }
        const letter = id[0]!.toUpperCase()
        const freeBytes = typeof row.FreeSpace === 'number' && Number.isFinite(row.FreeSpace) ? row.FreeSpace : 0
        const totalBytes = typeof row.Size === 'number' && Number.isFinite(row.Size) ? row.Size : 0
        list.push({
          letter,
          rootPath: `${letter}:\\`,
          freeGb: Math.round((freeBytes / (1024 ** 3)) * 10) / 10,
          totalGb: Math.round((totalBytes / (1024 ** 3)) * 10) / 10,
          isSystemDrive: letter === systemDriveLetter,
        })
      }
      if (list.length > 0) {
        return list
      }
    }
  }
  catch {
    // PowerShell 不可用或超时，回落 Node 原生 statfsSync 探测
  }

  const statfsFallback = detectLocalDrivesViaStatfs(systemDriveLetter)
  if (statfsFallback.length > 0) {
    return statfsFallback
  }
  return [{
    letter: systemDriveLetter,
    rootPath: `${systemDriveLetter}:\\`,
    freeGb: 0,
    totalGb: 0,
    isSystemDrive: true,
  }]
}

export function buildDefaultDataRoot(drives: DriveSpaceInfo[], appRoot: string, portable: boolean): { path: string, freeGb: number } {
  if (portable && !validateAsciiDirectoryPath(path.join(appRoot, 'game-data'))) {
    const portableRoot = path.join(appRoot, 'game-data')
    const letter = portableRoot[0]?.toUpperCase() ?? 'C'
    const matched = drives.find(d => d.letter === letter)
    return { path: portableRoot, freeGb: matched?.freeGb ?? 0 }
  }
  const picked = pickRecommendedDrive(drives)
  if (picked) {
    return {
      path: `${picked.letter}:\\BubbleSharkData`,
      freeGb: picked.freeGb,
    }
  }
  const sysLetter = (process.env.SystemDrive || 'C:').replace(':', '').toUpperCase()
  return {
    path: `${sysLetter}:\\BubbleSharkData`,
    freeGb: 0,
  }
}

export function validateRemoteWorkspaceUrl(rawUrl: string): { ok: true, normalizedUrl: string } | { ok: false, error: string } {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return { ok: false, error: '请输入服务器面板地址' }
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: '仅支持 http:// 或 https:// 地址' }
    }
    if (!parsed.hostname) {
      return { ok: false, error: '服务器地址缺少主机名或 IP' }
    }
    return { ok: true, normalizedUrl: parsed.toString().replace(/\/+$/, '') }
  }
  catch {
    return { ok: false, error: '服务器地址格式不正确，请输入完整 URL（如 https://nas.local:8888）' }
  }
}

export function readDesktopNetworkConfig(dataRoot: string): DesktopNetworkConfig {
  const networkFile = path.join(dataRoot, 'panel', 'desktop-network.json')
  try {
    if (!fs.existsSync(networkFile)) {
      return { lanAccessEnabled: false, port: 0, host: '127.0.0.1' }
    }
    const raw = JSON.parse(fs.readFileSync(networkFile, 'utf8')) as {
      lanAccessEnabled?: unknown
      port?: unknown
    }
    const lanAccessEnabled = raw.lanAccessEnabled === true
    const portNum = typeof raw.port === 'number' && Number.isInteger(raw.port) && raw.port >= 1024 && raw.port <= 65535
      ? raw.port
      : 8888
    if (!lanAccessEnabled) {
      return { lanAccessEnabled: false, port: 0, host: '127.0.0.1' }
    }
    return { lanAccessEnabled: true, port: portNum, host: '0.0.0.0' }
  }
  catch {
    return { lanAccessEnabled: false, port: 0, host: '127.0.0.1' }
  }
}

/** 扫描各盘默认 BubbleSharkData 及卸载抢救目录中的已有有效面板数据库。 */
export function discoverExistingDataRoots(
  drives: DriveSpaceInfo[],
  options: {
    currentDataRoot?: string | null
    appInstallDir?: string | null
    isPortable?: boolean
    localAppDataDir?: string | null
    validatePath?: (rawPath: string) => string | undefined
  } = {},
): DesktopExistingDataRootCandidate[] {
  const candidates: Array<{ path: string, source: 'drive-default' | 'recovered' }> = []
  for (const drive of drives) {
    const letter = drive.letter.replace(':', '').trim().toUpperCase()
    if (!/^[A-Z]$/.test(letter)) continue
    candidates.push({ path: `${letter}:\\BubbleSharkData`, source: 'drive-default' })
  }
  const localAppData = options.localAppDataDir ?? process.env.LOCALAPPDATA ?? null
  if (localAppData?.trim()) {
    candidates.push({
      path: path.join(localAppData.trim(), 'BubbleSharkPanel-Recovered-Data'),
      source: 'recovered',
    })
  }

  const seen = new Set<string>()
  const currentNorm = options.currentDataRoot?.trim()
    ? normalizeStoredDirectoryPath(options.currentDataRoot).toLowerCase()
    : null
  const results: DesktopExistingDataRootCandidate[] = []

  for (const candidate of candidates) {
    const inspect = inspectExistingDataRoot(candidate.path, {
      appInstallDir: options.appInstallDir,
      isPortable: options.isPortable,
      validatePath: options.validatePath,
    })
    if (!inspect.ok || !inspect.hasDatabase || !inspect.normalizedPath) {
      continue
    }
    const key = inspect.normalizedPath.toLowerCase()
    if (seen.has(key) || (currentNorm && key === currentNorm)) {
      continue
    }
    seen.add(key)
    results.push({
      path: inspect.normalizedPath,
      source: candidate.source,
      instanceCount: inspect.instanceCount,
      instanceNames: inspect.instanceNames,
      backupCount: inspect.backupCount,
      updatedAt: inspect.updatedAt,
    })
  }

  results.sort((a, b) => {
    const tA = a.updatedAt ? Date.parse(a.updatedAt) : 0
    const tB = b.updatedAt ? Date.parse(b.updatedAt) : 0
    return tB - tA
  })
  return results
}

export class DesktopConfigStore {
  readonly appRoot: string
  readonly isPortable: boolean
  readonly appInstallDir: string
  private readonly configPath: string
  private config: DesktopConfig

  constructor(options: { appRoot?: string, isPortable?: boolean, appInstallDir?: string } = {}) {
    this.isPortable = options.isPortable ?? isPortableRuntime()
    this.appRoot = options.appRoot ?? resolveDesktopAppRoot()
    this.appInstallDir = options.appInstallDir ?? path.dirname(process.execPath)
    this.configPath = path.join(this.appRoot, 'desktop-config.json')
    this.config = this.loadOrCreate()
  }

  private defaultConfig(): DesktopConfig {
    const fallbackRoot = this.isPortable && !validateAsciiDirectoryPath(path.join(this.appRoot, 'game-data'))
      ? path.join(this.appRoot, 'game-data')
      : `${(process.env.SystemDrive || 'C:').replace(':', '').toUpperCase()}:\\BubbleSharkData`

    return {
      version: 1,
      dataRoot: fallbackRoot,
      followSystemProxy: true,
      minimizeToTray: true,
      autoLaunch: false,
      activeWorkspaceId: 'local',
      remoteWorkspaces: [],
      trustedCerts: {},
      windowBounds: {
        width: 1320,
        height: 840,
      },
    }
  }

  private loadOrCreate(): DesktopConfig {
    const defaults = this.defaultConfig()
    try {
      if (!fs.existsSync(this.configPath)) {
        return defaults
      }
      const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as Partial<DesktopConfig>
      return {
        version: 1,
        dataRoot: typeof parsed.dataRoot === 'string' && !validateAsciiDirectoryPath(parsed.dataRoot)
          ? normalizeStoredDirectoryPath(parsed.dataRoot)
          : defaults.dataRoot,
        defaultWorldRoot: typeof parsed.defaultWorldRoot === 'string' && !validateAsciiDirectoryPath(parsed.defaultWorldRoot)
          ? normalizeStoredDirectoryPath(parsed.defaultWorldRoot)
          : undefined,
        lastActiveInstanceId: typeof parsed.lastActiveInstanceId === 'string' && parsed.lastActiveInstanceId.trim()
          ? parsed.lastActiveInstanceId.trim()
          : null,
        followSystemProxy: typeof parsed.followSystemProxy === 'boolean' ? parsed.followSystemProxy : defaults.followSystemProxy,
        minimizeToTray: typeof parsed.minimizeToTray === 'boolean' ? parsed.minimizeToTray : defaults.minimizeToTray,
        autoLaunch: typeof parsed.autoLaunch === 'boolean' ? parsed.autoLaunch : defaults.autoLaunch,
        activeWorkspaceId: typeof parsed.activeWorkspaceId === 'string' && parsed.activeWorkspaceId.trim()
          ? parsed.activeWorkspaceId.trim()
          : 'local',
        remoteWorkspaces: Array.isArray(parsed.remoteWorkspaces)
          ? parsed.remoteWorkspaces.filter(
              (item): item is RemoteWorkspaceEntry =>
                Boolean(item && typeof item.id === 'string' && typeof item.name === 'string' && typeof item.url === 'string'),
            )
          : [],
        trustedCerts: parsed.trustedCerts && typeof parsed.trustedCerts === 'object'
          ? parsed.trustedCerts
          : {},
        windowBounds: parsed.windowBounds && typeof parsed.windowBounds.width === 'number' && typeof parsed.windowBounds.height === 'number'
          ? parsed.windowBounds
          : defaults.windowBounds,
        lastSeenVersion: typeof parsed.lastSeenVersion === 'string' && parsed.lastSeenVersion.trim()
          ? parsed.lastSeenVersion.trim()
          : undefined,
        pendingReleaseNotesVersion: typeof parsed.pendingReleaseNotesVersion === 'string' && parsed.pendingReleaseNotesVersion.trim()
          ? parsed.pendingReleaseNotesVersion.trim()
          : null,
        dismissedReleaseNotesVersion: typeof parsed.dismissedReleaseNotesVersion === 'string' && parsed.dismissedReleaseNotesVersion.trim()
          ? parsed.dismissedReleaseNotesVersion.trim()
          : null,
      }
    }
    catch {
      return defaults
    }
  }

  private persist(): void {
    fs.mkdirSync(this.appRoot, { recursive: true })
    const tempFile = `${this.configPath}.tmp-${process.pid}`
    fs.writeFileSync(tempFile, `${JSON.stringify(this.config, null, 2)}\n`, 'utf8')
    fs.renameSync(tempFile, this.configPath)
  }

  get(): DesktopConfig {
    return structuredClone(this.config)
  }

  async ensureInitialDataRoot(options: {
    drives?: DriveSpaceInfo[]
    localAppDataDir?: string | null
    discoverCandidates?: (drives: DriveSpaceInfo[]) => DesktopExistingDataRootCandidate[]
  } = {}): Promise<string> {
    if (fs.existsSync(this.configPath)) {
      return this.config.dataRoot
    }
    const drives = options.drives ?? await detectLocalDrives()
    if (!this.isPortable) {
      const candidates = options.discoverCandidates
        ? options.discoverCandidates(drives)
        : discoverExistingDataRoots(drives, {
            appInstallDir: this.appInstallDir,
            isPortable: false,
            localAppDataDir: options.localAppDataDir,
          })
      if (candidates.length === 1 && candidates[0]) {
        this.config.dataRoot = normalizeStoredDirectoryPath(candidates[0].path)
        this.persist()
        return this.config.dataRoot
      }
    }
    const suggested = buildDefaultDataRoot(drives, this.appRoot, this.isPortable)
    this.config.dataRoot = suggested.path
    this.persist()
    return this.config.dataRoot
  }

  update(patch: Partial<DesktopConfig>): DesktopConfig {
    this.config = {
      ...this.config,
      ...patch,
    }
    this.persist()
    return this.get()
  }

  getReleaseNotesMeta(): {
    lastSeenVersion: string | null
    pendingReleaseNotesVersion: string | null
    dismissedReleaseNotesVersion: string | null
  } {
    return {
      lastSeenVersion: this.config.lastSeenVersion?.trim() || null,
      pendingReleaseNotesVersion: this.config.pendingReleaseNotesVersion?.trim() || null,
      dismissedReleaseNotesVersion: this.config.dismissedReleaseNotesVersion?.trim() || null,
    }
  }

  updateReleaseNotesMeta(patch: {
    lastSeenVersion?: string
    pendingReleaseNotesVersion?: string | null
    dismissedReleaseNotesVersion?: string | null
  }): void {
    if (patch.lastSeenVersion !== undefined) {
      this.config.lastSeenVersion = patch.lastSeenVersion.trim() || undefined
    }
    if (patch.pendingReleaseNotesVersion !== undefined) {
      this.config.pendingReleaseNotesVersion = patch.pendingReleaseNotesVersion?.trim() || null
    }
    if (patch.dismissedReleaseNotesVersion !== undefined) {
      this.config.dismissedReleaseNotesVersion = patch.dismissedReleaseNotesVersion?.trim() || null
    }
    this.persist()
  }

  isDefaultWorldRootFollowingDataRoot(): boolean {
    if (!this.config.defaultWorldRoot) {
      return true
    }
    return isSameDirectoryPath(this.config.defaultWorldRoot, joinDirectoryPath(this.config.dataRoot, 'instances'))
  }

  getDefaultWorldRoot(): string {
    return this.config.defaultWorldRoot || joinDirectoryPath(this.config.dataRoot, 'instances')
  }

  getPreferences(): DesktopPreferencesSnapshot {
    return {
      dataRoot: this.config.dataRoot,
      defaultWorldRoot: this.getDefaultWorldRoot(),
      lastActiveInstanceId: this.config.lastActiveInstanceId ?? null,
      minimizeToTray: this.config.minimizeToTray,
      followSystemProxy: this.config.followSystemProxy,
    }
  }

  setDataRoot(nextDataRoot: string, options: { syncDefaultWorldRoot?: boolean } = {}): DesktopPreferencesSnapshot {
    const invalid = validateAsciiDirectoryPath(nextDataRoot)
      ?? validateDesktopDataPathAgainstInstallDir(nextDataRoot, this.appInstallDir, { isPortable: this.isPortable })
    if (invalid) {
      throw new Error(invalid)
    }
    const wasFollowing = this.isDefaultWorldRootFollowingDataRoot()
    this.config.dataRoot = normalizeStoredDirectoryPath(nextDataRoot)
    const shouldSyncWorldRoot = options.syncDefaultWorldRoot ?? wasFollowing
    if (shouldSyncWorldRoot) {
      this.config.defaultWorldRoot = undefined
    }
    this.persist()
    return this.getPreferences()
  }

  updatePreferences(patch: DesktopPreferencesPatch): DesktopPreferencesSnapshot {
    if (patch.defaultWorldRoot !== undefined) {
      const invalid = validateAsciiDirectoryPath(patch.defaultWorldRoot)
        ?? validateDesktopDataPathAgainstInstallDir(patch.defaultWorldRoot, this.appInstallDir, { isPortable: this.isPortable })
      if (invalid) {
        throw new Error(invalid)
      }
      this.config.defaultWorldRoot = normalizeStoredDirectoryPath(patch.defaultWorldRoot)
    }
    if (patch.lastActiveInstanceId !== undefined) {
      const trimmed = typeof patch.lastActiveInstanceId === 'string' ? patch.lastActiveInstanceId.trim() : ''
      this.config.lastActiveInstanceId = trimmed || null
    }
    if (typeof patch.minimizeToTray === 'boolean') {
      this.config.minimizeToTray = patch.minimizeToTray
    }
    if (typeof patch.followSystemProxy === 'boolean') {
      this.config.followSystemProxy = patch.followSystemProxy
    }
    this.persist()
    return this.getPreferences()
  }

  addRemoteWorkspace(name: string, rawUrl: string): { ok: true, workspace: RemoteWorkspaceEntry } | { ok: false, error: string } {
    const trimmedName = name.trim()
    if (!trimmedName) {
      return { ok: false, error: '请输入服务器名称' }
    }
    const check = validateRemoteWorkspaceUrl(rawUrl)
    if (!check.ok) {
      return check
    }
    const id = `remote-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const workspace: RemoteWorkspaceEntry = {
      id,
      name: trimmedName.slice(0, 32),
      url: check.normalizedUrl,
      createdAt: new Date().toISOString(),
    }
    this.config.remoteWorkspaces.push(workspace)
    this.persist()
    return { ok: true, workspace }
  }

  removeRemoteWorkspace(workspaceId: string): void {
    this.config.remoteWorkspaces = this.config.remoteWorkspaces.filter(w => w.id !== workspaceId)
    delete this.config.trustedCerts[workspaceId]
    if (this.config.activeWorkspaceId === workspaceId) {
      this.config.activeWorkspaceId = 'local'
    }
    this.persist()
  }

  trustCertificate(workspaceId: string, record: TrustedCertificateRecord): void {
    this.config.trustedCerts[workspaceId] = record
    this.persist()
  }
}
