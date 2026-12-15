import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { app } from 'electron'
import type { DesktopPreferencesPatch, DesktopPreferencesSnapshot, DriveSpaceInfo } from '@shared/contracts/desktop-ipc'
import type { DesktopConfig, DesktopNetworkConfig, RemoteWorkspaceEntry, TrustedCertificateRecord } from './types'

const execFileAsync = promisify(execFile)

const ASCII_SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/
const DANGEROUS_WINDOWS_TOP_DIRS = new Set([
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'users',
  'system volume information',
  '$recycle.bin',
])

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
  const trimmed = rawPath.trim()
  if (!trimmed) {
    return '目录路径不能为空'
  }
  if (/[\0`$;&|]/.test(trimmed)) {
    return '目录路径包含非法字符'
  }
  const normalized = path.win32.normalize(trimmed)
  if (!/^[A-Za-z]:[\\/]/.test(normalized)) {
    return '请选择带盘符的 Windows 本地目录（例如 D:\\BubbleSharkData）'
  }
  const root = path.win32.parse(normalized).root
  if (normalized === root) {
    return '不能直接将磁盘根目录设为数据目录，请建在子文件夹内（例如 D:\\BubbleSharkData）'
  }
  const segments = normalized.slice(3).split(/[\\/]+/).filter(Boolean)
  if (segments.length === 0) {
    return '不能直接使用磁盘根目录'
  }
  const firstLower = segments[0]!.toLowerCase()
  if (DANGEROUS_WINDOWS_TOP_DIRS.has(firstLower)) {
    return `请勿将游戏目录放在系统或用户目录 (${segments[0]}) 下，建议新建 D:\\BubbleSharkData 等纯英文目录`
  }
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || segment.endsWith('.') || !ASCII_SAFE_SEGMENT.test(segment)) {
      return '路径不能包含中文、空格或特殊字符，请仅使用英文字母、数字、点、下划线或短横线'
    }
  }
  return undefined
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
    if (!trimmed) {
      return []
    }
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
    return list
  }
  catch {
    return [{
      letter: systemDriveLetter,
      rootPath: `${systemDriveLetter}:\\`,
      freeGb: 0,
      totalGb: 0,
      isSystemDrive: true,
    }]
  }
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

export class DesktopConfigStore {
  readonly appRoot: string
  readonly isPortable: boolean
  private readonly configPath: string
  private config: DesktopConfig

  constructor(options: { appRoot?: string, isPortable?: boolean } = {}) {
    this.isPortable = options.isPortable ?? isPortableRuntime()
    this.appRoot = options.appRoot ?? resolveDesktopAppRoot()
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
          ? path.win32.normalize(parsed.dataRoot)
          : defaults.dataRoot,
        defaultWorldRoot: typeof parsed.defaultWorldRoot === 'string' && !validateAsciiDirectoryPath(parsed.defaultWorldRoot)
          ? path.win32.normalize(parsed.defaultWorldRoot)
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

  async ensureInitialDataRoot(): Promise<string> {
    if (fs.existsSync(this.configPath)) {
      return this.config.dataRoot
    }
    const drives = await detectLocalDrives()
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

  getDefaultWorldRoot(): string {
    return this.config.defaultWorldRoot || path.join(this.config.dataRoot, 'instances')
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

  updatePreferences(patch: DesktopPreferencesPatch): DesktopPreferencesSnapshot {
    if (patch.defaultWorldRoot !== undefined) {
      const invalid = validateAsciiDirectoryPath(patch.defaultWorldRoot)
      if (invalid) {
        throw new Error(invalid)
      }
      this.config.defaultWorldRoot = path.win32.normalize(patch.defaultWorldRoot.trim())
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
