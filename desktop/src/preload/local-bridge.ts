import { contextBridge, ipcRenderer } from 'electron'
import type {
  BspDesktopBridge,
  ChangeDesktopDataRootInput,
  DesktopPreferencesPatch,
  DesktopReleaseNotesOpenReason,
  DesktopUpdateStatus,
} from '@shared/contracts/desktop-ipc'

const meta = (ipcRenderer.sendSync('bsp-desktop:get-meta-sync') as { version: string, isPortable: boolean } | null)
  ?? { version: '1.4.0', isPortable: false }

const desktopBridge: BspDesktopBridge = {
  version: meta.version,
  isPortable: meta.isPortable,
  consumeBootstrapSession: () => ipcRenderer.invoke('bsp-desktop:consume-bootstrap-session'),
  pickAsciiDirectory: (defaultPath?: string) => ipcRenderer.invoke('bsp-desktop:pick-ascii-directory', defaultPath),
  pickOfflinePackage: (defaultPath?: string) => ipcRenderer.invoke('bsp-desktop:pick-offline-package', defaultPath),
  suggestDefaultDataRoot: () => ipcRenderer.invoke('bsp-desktop:suggest-default-data-root'),
  scanLocalKleiSaves: () => ipcRenderer.invoke('bsp-desktop:scan-local-klei-saves'),
  openPathInExplorer: (targetPath: string) => ipcRenderer.invoke('bsp-desktop:open-path', targetPath),
  openExternalUrl: (url: string) => ipcRenderer.invoke('bsp-desktop:open-external', url),
  getSystemProxyStatus: () => ipcRenderer.invoke('bsp-desktop:get-proxy-status'),
  setFollowSystemProxy: (follow: boolean) => ipcRenderer.invoke('bsp-desktop:set-follow-proxy', follow),
  checkFirewallStatus: (installPaths: string[]) => ipcRenderer.invoke('bsp-desktop:check-firewall', installPaths),
  configureFirewallWithUac: (installPaths: string[]) => ipcRenderer.invoke('bsp-desktop:configure-firewall', installPaths),
  checkGenericFirewall: target => ipcRenderer.invoke('bsp-desktop:check-generic-firewall', target),
  configureGenericFirewallWithUac: target => ipcRenderer.invoke('bsp-desktop:configure-generic-firewall', target),
  restartBackend: () => ipcRenderer.invoke('bsp-desktop:restart-backend'),
  getUpdateStatus: () => ipcRenderer.invoke('bsp-desktop:get-update-status'),
  checkAppUpdate: () => ipcRenderer.invoke('bsp-desktop:check-update'),
  downloadAppUpdate: () => ipcRenderer.invoke('bsp-desktop:download-update'),
  cancelAppUpdateDownload: () => ipcRenderer.invoke('bsp-desktop:cancel-update-download'),
  quitAndInstallUpdate: () => ipcRenderer.invoke('bsp-desktop:quit-and-install-update'),
  downloadAndInstallUpdate: () => ipcRenderer.invoke('bsp-desktop:install-update'),
  onUpdateStatusChange: (listener: (status: DesktopUpdateStatus) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: DesktopUpdateStatus) => {
      listener(status)
    }
    ipcRenderer.on('bsp-desktop:update-status', handler)
    return () => {
      ipcRenderer.removeListener('bsp-desktop:update-status', handler)
    }
  },
  getDesktopPreferences: () => ipcRenderer.invoke('bsp-desktop:get-preferences'),
  updateDesktopPreferences: (patch: DesktopPreferencesPatch) => ipcRenderer.invoke('bsp-desktop:update-preferences', patch),
  inspectDataRoot: (targetPath: string) => ipcRenderer.invoke('bsp-desktop:inspect-data-root', targetPath),
  discoverExistingDataRoots: () => ipcRenderer.invoke('bsp-desktop:discover-existing-data-roots'),
  changeDataRoot: (input: ChangeDesktopDataRootInput) => ipcRenderer.invoke('bsp-desktop:change-data-root', input),
  getReleaseNotes: () => ipcRenderer.invoke('bsp-desktop:get-release-notes'),
  markReleaseNotesSeen: (version?: string) => ipcRenderer.invoke('bsp-desktop:mark-release-notes-seen', version),
  onOpenReleaseNotes: (listener: (reason: DesktopReleaseNotesOpenReason) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, reason: DesktopReleaseNotesOpenReason) => {
      listener(reason)
    }
    ipcRenderer.on('bsp-desktop:open-release-notes', handler)
    return () => {
      ipcRenderer.removeListener('bsp-desktop:open-release-notes', handler)
    }
  },
  onWindowResumed: (listener: (payload: { hiddenDurationMs: number }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { hiddenDurationMs: number }) => {
      listener(payload)
    }
    ipcRenderer.on('bsp-desktop:window-resumed', handler)
    return () => {
      ipcRenderer.removeListener('bsp-desktop:window-resumed', handler)
    }
  },
  onChristmasTrigger: (listener: (payload: { source: 'shell' }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { source: 'shell' }) => {
      listener(payload)
    }
    ipcRenderer.on('bsp-desktop:christmas-trigger', handler)
    return () => {
      ipcRenderer.removeListener('bsp-desktop:christmas-trigger', handler)
    }
  },
}

contextBridge.exposeInMainWorld('bspDesktop', desktopBridge)
