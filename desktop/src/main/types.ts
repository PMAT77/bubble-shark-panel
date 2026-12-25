import type {
  DesktopBootstrapSession,
  DesktopRunningInstanceInfo,
  DesktopUpdateInstallResult,
  DesktopUpdateStatus,
} from '@shared/contracts/desktop-ipc'

export interface RemoteWorkspaceEntry {
  id: string
  name: string
  url: string
  createdAt: string
}

export interface TrustedCertificateRecord {
  fingerprint: string
  host: string
  trustedAt: string
}

export interface WindowBoundsConfig {
  x?: number
  y?: number
  width: number
  height: number
  maximized?: boolean
}

export interface DesktopConfig {
  version: number
  dataRoot: string
  defaultWorldRoot?: string
  lastActiveInstanceId?: string | null
  followSystemProxy: boolean
  minimizeToTray: boolean
  autoLaunch: boolean
  activeWorkspaceId: string
  remoteWorkspaces: RemoteWorkspaceEntry[]
  trustedCerts: Record<string, TrustedCertificateRecord>
  windowBounds?: WindowBoundsConfig
  lastSeenVersion?: string
  pendingReleaseNotesVersion?: string | null
  dismissedReleaseNotesVersion?: string | null
}

export interface DesktopNetworkConfig {
  lanAccessEnabled: boolean
  port: number
  host: string
}

export type BackendLifecyclePhase = 'starting' | 'ready' | 'restarting' | 'stopped' | 'error'

export interface BackendStateSnapshot {
  phase: BackendLifecyclePhase
  port: number | null
  host: string
  lanAccessEnabled: boolean
  dataRoot: string
  error: string | null
}

export interface ShellStateSnapshot {
  version: string
  isPortable: boolean
  activeWorkspaceId: string
  remoteWorkspaces: RemoteWorkspaceEntry[]
  backend: BackendStateSnapshot
  runningInstanceCount: number
  runningInstances: DesktopRunningInstanceInfo[]
  updateStatus: DesktopUpdateStatus
  hasUnreadReleaseNotes: boolean
  trayPromptPendingCert: PendingCertificatePrompt | null
}

export interface PendingCertificatePrompt {
  requestId: string
  workspaceId: string
  workspaceName: string
  url: string
  host: string
  issuerName: string
  fingerprint: string
}

export interface BspShellBridge {
  getState: () => Promise<ShellStateSnapshot>
  onStateChange: (callback: (state: ShellStateSnapshot) => void) => () => void
  selectWorkspace: (workspaceId: string) => Promise<void>
  addRemoteWorkspace: (input: { name: string, url: string }) => Promise<{ ok: boolean, workspace?: RemoteWorkspaceEntry, error?: string }>
  removeRemoteWorkspace: (workspaceId: string) => Promise<void>
  reloadActiveWorkspace: () => Promise<void>
  restartBackend: () => Promise<{ ok: boolean, port?: number, error?: string }>
  checkForUpdates: () => Promise<DesktopUpdateStatus>
  downloadUpdate: () => Promise<DesktopUpdateStatus>
  cancelUpdateDownload: () => Promise<DesktopUpdateStatus>
  quitAndInstallUpdate: () => Promise<DesktopUpdateInstallResult>
  installUpdate: () => Promise<void>
  openReleaseNotes: () => Promise<void>
  triggerChristmasEgg: () => Promise<void>
  setOverlayOpen: (open: boolean) => Promise<void>
  respondCertificatePrompt: (requestId: string, trust: boolean) => Promise<void>
  minimizeWindow: () => Promise<void>
  toggleMaximizeWindow: () => Promise<{ maximized: boolean }>
  closeWindow: () => Promise<void>
  isWindowMaximized: () => Promise<boolean>
}

export interface CachedBootstrapHolder {
  session: DesktopBootstrapSession | null
}
