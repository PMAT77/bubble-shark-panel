import { contextBridge, ipcRenderer } from 'electron'
import type { BspShellBridge, ShellStateSnapshot } from '../main/types'

const shellBridge: BspShellBridge = {
  getState: () => ipcRenderer.invoke('bsp-shell:get-state'),
  onStateChange: (callback: (state: ShellStateSnapshot) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: ShellStateSnapshot) => {
      callback(state)
    }
    ipcRenderer.on('bsp-shell:state', listener)
    return () => {
      ipcRenderer.removeListener('bsp-shell:state', listener)
    }
  },
  selectWorkspace: (workspaceId: string) => ipcRenderer.invoke('bsp-shell:select-workspace', workspaceId),
  addRemoteWorkspace: (input: { name: string, url: string }) => ipcRenderer.invoke('bsp-shell:add-remote-workspace', input),
  removeRemoteWorkspace: (workspaceId: string) => ipcRenderer.invoke('bsp-shell:remove-remote-workspace', workspaceId),
  reloadActiveWorkspace: () => ipcRenderer.invoke('bsp-shell:reload-workspace'),
  restartBackend: () => ipcRenderer.invoke('bsp-shell:restart-backend'),
  checkForUpdates: () => ipcRenderer.invoke('bsp-shell:check-update'),
  downloadUpdate: () => ipcRenderer.invoke('bsp-shell:download-update'),
  cancelUpdateDownload: () => ipcRenderer.invoke('bsp-shell:cancel-update-download'),
  quitAndInstallUpdate: () => ipcRenderer.invoke('bsp-shell:quit-and-install-update'),
  installUpdate: () => ipcRenderer.invoke('bsp-shell:install-update'),
  openReleaseNotes: () => ipcRenderer.invoke('bsp-shell:open-release-notes'),
  triggerChristmasEgg: () => ipcRenderer.invoke('bsp-shell:trigger-christmas-egg'),
  setOverlayOpen: (open: boolean) => ipcRenderer.invoke('bsp-shell:set-overlay-open', open),
  respondCertificatePrompt: (requestId: string, trust: boolean) => ipcRenderer.invoke('bsp-shell:respond-cert-prompt', requestId, trust),
  minimizeWindow: () => ipcRenderer.invoke('bsp-shell:window-minimize'),
  toggleMaximizeWindow: () => ipcRenderer.invoke('bsp-shell:window-toggle-maximize'),
  closeWindow: () => ipcRenderer.invoke('bsp-shell:window-close'),
  isWindowMaximized: () => ipcRenderer.invoke('bsp-shell:window-is-maximized'),
}

contextBridge.exposeInMainWorld('bspShell', shellBridge)
