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

export interface DesktopUpdateStatus {
  supported: boolean
  isPortable: boolean
  checking: boolean
  downloading: boolean
  updateAvailable: boolean
  downloaded: boolean
  currentVersion: string
  latestVersion: string | null
  releaseUrl: string | null
  progressPercent: number | null
  error: string | null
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

export interface BspDesktopBridge {
  readonly version: string
  readonly isPortable: boolean
  consumeBootstrapSession: () => Promise<DesktopBootstrapSession | null>
  pickAsciiDirectory: (defaultPath?: string) => Promise<{ ok: boolean, path?: string, error?: string }>
  suggestDefaultDataRoot: () => Promise<{ path: string, freeGb: number, drives: DriveSpaceInfo[] }>
  scanLocalKleiSaves: () => Promise<LocalKleiSaveCandidate[]>
  openPathInExplorer: (targetPath: string) => Promise<void>
  openExternalUrl: (url: string) => Promise<void>
  getSystemProxyStatus: () => Promise<{ enabled: boolean, detectedProxy: string | null, followSystem: boolean }>
  setFollowSystemProxy: (follow: boolean) => Promise<void>
  checkFirewallStatus: (installPaths: string[]) => Promise<{ allowed: boolean, missingPaths: string[] }>
  configureFirewallWithUac: (installPaths: string[]) => Promise<{ ok: boolean, cancelled?: boolean, error?: string }>
  restartBackend: () => Promise<{ ok: boolean, port?: number, error?: string }>
  checkAppUpdate: () => Promise<DesktopUpdateStatus>
  downloadAndInstallUpdate: () => Promise<void>
  getDesktopPreferences: () => Promise<DesktopPreferencesSnapshot>
  updateDesktopPreferences: (patch: DesktopPreferencesPatch) => Promise<DesktopPreferencesSnapshot>
}
