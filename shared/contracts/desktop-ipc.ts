export interface DesktopBootstrapSession {
  account: string
  token: string
  refreshToken: string
  avatar: string
  email: string
  mustChangePassword: boolean
}

export interface DesktopRunningInstanceInfo {
  instanceId: string
  instanceName: string
  shards: string[]
  runningShardCount: number
}

export type DesktopBackendToMainMessage
  = | {
    type: 'ready'
    host: string
    port: number
    lanAccessEnabled: boolean
    dataRoot: string
    session: DesktopBootstrapSession
  }
  | {
    type: 'runtime-activity'
    runningInstanceCount: number
    runningInstances: DesktopRunningInstanceInfo[]
  }
  | {
    type: 'shutdown-complete'
  }
  | {
    type: 'fatal-error'
    message: string
  }

export type DesktopMainToBackendMessage
  = | {
    type: 'shutdown'
    timeoutMs?: number
  }
  | {
    type: 'stop-instance'
    instanceId: string
  }
  | {
    type: 'update-proxy'
    httpProxy: string
    httpsProxy: string
    noProxy?: string
  }
  | {
    type: 'update-instances-root'
    instancesRoot: string
  }

export interface DriveSpaceInfo {
  letter: string
  rootPath: string
  freeGb: number
  totalGb: number
  isSystemDrive: boolean
}

export interface LocalKleiSaveCandidate {
  id: string
  clusterDirName: string
  clusterPath: string
  clusterName: string | null
  sourceLabel: string
  hasMaster: boolean
  hasCaves: boolean
  hasTokenFile: boolean
  modCount: number
  sizeBytes: number
  updatedAt: string | null
}

export type ReleaseNoteSectionKey = 'added' | 'fixed' | 'improved'

export interface ReleaseNoteItem {
  text: string
  scope?: string | null
}

export interface ReleaseNoteVersionEntry {
  version: string
  date: string | null
  summary: string
  added: ReleaseNoteItem[]
  fixed: ReleaseNoteItem[]
  improved: ReleaseNoteItem[]
  releaseUrl?: string | null
  source: 'git' | 'changelog' | 'github' | 'fallback'
}

export interface DesktopReleaseNotesBundle {
  generatedAt: string
  currentVersion: string
  versions: ReleaseNoteVersionEntry[]
}

export type DesktopReleaseNotesOpenReason = 'auto' | 'manual'

export interface DesktopReleaseNotesState {
  currentVersion: string
  lastSeenVersion: string | null
  hasUnread: boolean
  currentEntry: ReleaseNoteVersionEntry | null
  versions: ReleaseNoteVersionEntry[]
  availableUpdate: ReleaseNoteVersionEntry | null
  releaseUrl: string
}

export type DesktopUpdateStage
  = | 'idle'
    | 'checking'
    | 'available'
    | 'up-to-date'
    | 'downloading'
    | 'downloaded'
    | 'installing'
    | 'error'

export interface DesktopUpdateStatus {
  supported: boolean
  isPortable: boolean
  stage: DesktopUpdateStage
  checking: boolean
  downloading: boolean
  updateAvailable: boolean
  downloaded: boolean
  currentVersion: string
  latestVersion: string | null
  releaseUrl: string | null
  progressPercent: number | null
  transferredBytes: number | null
  totalBytes: number | null
  bytesPerSecond: number | null
  downloadedFile: string | null
  error: string | null
  releaseNotes?: ReleaseNoteVersionEntry | null
}

export interface DesktopUpdateInstallResult {
  ok: boolean
  cancelled?: boolean
  error?: string
}

export interface DesktopPreferencesSnapshot {
  dataRoot: string
  defaultWorldRoot: string
  lastActiveInstanceId: string | null
  minimizeToTray: boolean
  followSystemProxy: boolean
}

export interface DesktopPreferencesPatch {
  defaultWorldRoot?: string
  lastActiveInstanceId?: string | null
  minimizeToTray?: boolean
  followSystemProxy?: boolean
}

export interface DesktopDataRootInspectResult {
  ok: boolean
  normalizedPath?: string
  exists: boolean
  isEmpty: boolean
  hasDatabase: boolean
  instanceCount: number
  instanceNames: string[]
  backupCount: number
  updatedAt: string | null
  error?: string
}

export interface DesktopExistingDataRootCandidate {
  path: string
  source: 'drive-default' | 'recovered'
  instanceCount: number
  instanceNames: string[]
  backupCount: number
  updatedAt: string | null
}

export interface ChangeDesktopDataRootInput {
  nextDataRoot: string
  /** 是否同时将默认世界安装目录同步为 `<nextDataRoot>\\instances`；未传时仅在原世界目录跟随旧 dataRoot 时自动同步 */
  syncDefaultWorldRoot?: boolean
  /** migrate=空目录复制迁移（默认）；attach=无损关联并恢复已有面板数据目录 */
  mode?: 'migrate' | 'attach'
}

export interface ChangeDesktopDataRootResult {
  ok: boolean
  mode?: 'migrate' | 'attach'
  preferences?: DesktopPreferencesSnapshot
  previousDataRoot?: string
  cleanedPreviousRoot?: boolean
  reloaded?: boolean
  error?: string
}

export interface BspDesktopBridge {
  readonly version: string
  readonly isPortable: boolean
  consumeBootstrapSession: () => Promise<DesktopBootstrapSession | null>
  pickAsciiDirectory: (defaultPath?: string) => Promise<{ ok: boolean, path?: string, error?: string }>
  pickOfflinePackage: (defaultPath?: string) => Promise<{ ok: boolean, path?: string, error?: string }>
  suggestDefaultDataRoot: () => Promise<{ path: string, freeGb: number, drives: DriveSpaceInfo[] }>
  scanLocalKleiSaves: () => Promise<LocalKleiSaveCandidate[]>
  openPathInExplorer: (targetPath: string) => Promise<void>
  openExternalUrl: (url: string) => Promise<void>
  getSystemProxyStatus: () => Promise<{ enabled: boolean, detectedProxy: string | null, followSystem: boolean }>
  setFollowSystemProxy: (follow: boolean) => Promise<void>
  checkFirewallStatus: (installPaths: string[]) => Promise<{ allowed: boolean, missingPaths: string[] }>
  configureFirewallWithUac: (installPaths: string[]) => Promise<{ ok: boolean, cancelled?: boolean, error?: string }>
  checkGenericFirewall?: (target: { programs?: string[], ports?: Array<{ protocol: 'udp' | 'tcp', port: number, label?: string }> }) => Promise<{ allowed: boolean, missingPaths: string[], missingRules: string[] }>
  configureGenericFirewallWithUac?: (target: { programs?: string[], ports?: Array<{ protocol: 'udp' | 'tcp', port: number, label?: string }> }) => Promise<{ ok: boolean, cancelled?: boolean, error?: string }>
  restartBackend: () => Promise<{ ok: boolean, port?: number, error?: string }>
  getUpdateStatus: () => Promise<DesktopUpdateStatus>
  checkAppUpdate: () => Promise<DesktopUpdateStatus>
  downloadAppUpdate: () => Promise<DesktopUpdateStatus>
  cancelAppUpdateDownload: () => Promise<DesktopUpdateStatus>
  quitAndInstallUpdate: () => Promise<DesktopUpdateInstallResult>
  downloadAndInstallUpdate: () => Promise<void>
  onUpdateStatusChange: (listener: (status: DesktopUpdateStatus) => void) => () => void
  getDesktopPreferences: () => Promise<DesktopPreferencesSnapshot>
  updateDesktopPreferences: (patch: DesktopPreferencesPatch) => Promise<DesktopPreferencesSnapshot>
  inspectDataRoot: (targetPath: string) => Promise<DesktopDataRootInspectResult>
  discoverExistingDataRoots: () => Promise<DesktopExistingDataRootCandidate[]>
  changeDataRoot: (input: ChangeDesktopDataRootInput) => Promise<ChangeDesktopDataRootResult>
  getReleaseNotes: () => Promise<DesktopReleaseNotesState>
  markReleaseNotesSeen: (version?: string) => Promise<DesktopReleaseNotesState>
  onOpenReleaseNotes: (listener: (reason: DesktopReleaseNotesOpenReason) => void) => () => void
  onWindowResumed?: (listener: (payload: { hiddenDurationMs: number }) => void) => () => void
  onChristmasTrigger?: (listener: (payload: { source: 'shell' }) => void) => () => void
}
