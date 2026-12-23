import { contextBridge, ipcRenderer } from 'electron'
import type {
  BspDesktopBridge,
  ChangeDesktopDataRootInput,
  DesktopPreferencesPatch,
  DesktopReleaseNotesOpenReason,
} from '@shared/contracts/desktop-ipc'

const meta = (ipcRenderer.sendSync('bsp-desktop:get-meta-sync') as { version: string, isPortable: boolean } | null)
  ?? { version: '1.3.9', isPortable: false }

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
  restartBackend: () => ipcRenderer.invoke('bsp-desktop:restart-backend'),
  checkAppUpdate: () => ipcRenderer.invoke('bsp-desktop:check-update'),
  downloadAndInstallUpdate: () => ipcRenderer.invoke('bsp-desktop:install-update'),
  getDesktopPreferences: () => ipcRenderer.invoke('bsp-desktop:get-preferences'),
  updateDesktopPreferences: (patch: DesktopPreferencesPatch) => ipcRenderer.invoke('bsp-desktop:update-preferences', patch),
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
}

contextBridge.exposeInMainWorld('bspDesktop', desktopBridge)
