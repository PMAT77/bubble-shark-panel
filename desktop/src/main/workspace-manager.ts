import fs from 'node:fs'
import path from 'node:path'
import { BrowserWindow, session, shell, WebContentsView } from 'electron'
import type { DesktopConfigStore } from './config-store'
import type { PendingCertificatePrompt, RemoteWorkspaceEntry } from './types'

const HEADER_HEIGHT = 40
const RAIL_WIDTH = 0

export function resolveLocalReloadUrl(currentUrl: string, nextPort: number, portChanged: boolean): string | null {
  const baseOrigin = `http://127.0.0.1:${nextPort}`
  if (!currentUrl) {
    return `${baseOrigin}/`
  }
  try {
    const parsed = new URL(currentUrl)
    if (parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1') {
      const targetUrl = `${baseOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`
      if (!portChanged && currentUrl === targetUrl) {
        return null
      }
      return targetUrl
    }
  }
  catch {
    // 非法 URL 时回退根路径
  }
  return `${baseOrigin}/`
}

export interface WorkspaceManagerCallbacks {
  onCertificatePrompt: (prompt: PendingCertificatePrompt) => void
  onMinimizeToTray: () => void
}

function getCertFingerprint(cert: Electron.Certificate): string {
  return cert.fingerprint || `${cert.subjectName}:${cert.serialNumber}`
}

export class WorkspaceManager {
  private readonly configStore: DesktopConfigStore
  private readonly callbacks: WorkspaceManagerCallbacks
  private window: BrowserWindow | null = null
  private localView: WebContentsView | null = null
  private remoteViews = new Map<string, WebContentsView>()
  private activeWorkspaceId = 'local'
  private localPort: number | null = null
  private overlayOpen = false
  private forceCloseRequested = false
  private pendingCertResolvers = new Map<string, {
    workspaceId: string
    host: string
    fingerprint: string
    resolve: (trusted: boolean) => void
  }>()

  constructor(configStore: DesktopConfigStore, callbacks: WorkspaceManagerCallbacks) {
    this.configStore = configStore
    this.callbacks = callbacks
    this.activeWorkspaceId = configStore.get().activeWorkspaceId || 'local'
  }

  createWindow(): BrowserWindow {
    const cfg = this.configStore.get()
    const bounds = cfg.windowBounds
    const win = new BrowserWindow({
      width: bounds?.width ?? 1320,
      height: bounds?.height ?? 840,
      x: bounds?.x,
      y: bounds?.y,
      minWidth: 1024,
      minHeight: 680,
      frame: false,
      backgroundColor: '#141210',
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '../preload/shell-bridge.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

    if (bounds?.maximized) {
      win.maximize()
    }

    const saveBounds = () => {
      if (win.isDestroyed()) return
      const maximized = win.isMaximized()
      const rect = maximized ? win.getNormalBounds() : win.getBounds()
      this.configStore.update({
        windowBounds: {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          maximized,
        },
      })
    }

    win.on('resize', () => {
      this.layoutActiveView()
      saveBounds()
    })
    win.on('move', saveBounds)
    win.on('maximize', () => this.layoutActiveView())
    win.on('unmaximize', () => this.layoutActiveView())

    win.on('close', (event) => {
      if (this.forceCloseRequested) {
        return
      }
      if (this.configStore.get().minimizeToTray) {
        event.preventDefault()
        win.hide()
        this.callbacks.onMinimizeToTray()
      }
    })

    win.once('ready-to-show', () => {
      win.show()
      this.layoutActiveView()
    })

    if (process.env.ELECTRON_RENDERER_URL) {
      void win.loadURL(process.env.ELECTRON_RENDERER_URL)
    }
    else {
      void win.loadFile(path.join(__dirname, '../renderer/index.html'))
    }

    this.window = win
    return win
  }

  getWindow(): BrowserWindow | null {
    return this.window && !this.window.isDestroyed() ? this.window : null
  }

  getLocalPort(): number | null {
    return this.localPort
  }

  markForceClosing(): void {
    this.forceCloseRequested = true
  }

  showWindow(): void {
    const win = this.getWindow()
    if (!win) return
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    win.focus()
    this.layoutActiveView()
  }

  setOverlayOpen(open: boolean): void {
    this.overlayOpen = open
    this.updateViewVisibility()
  }

  onLocalBackendReady(port: number): void {
    const portChanged = this.localPort !== port
    this.localPort = port
    const targetUrl = `http://127.0.0.1:${port}/`

    if (!this.window || this.window.isDestroyed()) {
      return
    }

    if (!this.localView) {
      const preloadPath = path.join(__dirname, '../preload/local-bridge.js')
      const view = new WebContentsView({
        webPreferences: {
          preload: fs.existsSync(preloadPath) ? preloadPath : undefined,
          partition: 'persist:local',
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      })
      view.webContents.setWindowOpenHandler(({ url }) => {
        if (url.startsWith('http://') || url.startsWith('https://')) {
          void shell.openExternal(url)
        }
        return { action: 'deny' }
      })
      this.localView = view
      this.window.contentView.addChildView(view)
      void view.webContents.loadURL(targetUrl)
    }
    else {
      const nextUrl = resolveLocalReloadUrl(this.localView.webContents.getURL(), port, portChanged)
      if (nextUrl) {
        void this.localView.webContents.loadURL(nextUrl)
      }
    }

    this.selectWorkspace(this.activeWorkspaceId)
  }

  selectWorkspace(workspaceId: string): void {
    const cfg = this.configStore.get()
    const targetRemote = cfg.remoteWorkspaces.find(w => w.id === workspaceId)
    const nextId = targetRemote ? targetRemote.id : 'local'
    this.activeWorkspaceId = nextId
    this.configStore.update({ activeWorkspaceId: nextId })

    if (targetRemote) {
      this.ensureRemoteView(targetRemote)
    }
    this.updateViewVisibility()
    this.layoutActiveView()
  }

  removeRemoteWorkspaceView(workspaceId: string): void {
    const view = this.remoteViews.get(workspaceId)
    if (view) {
      try {
        this.window?.contentView.removeChildView(view)
      }
      catch {
        // ignore
      }
      view.webContents.close()
      this.remoteViews.delete(workspaceId)
    }
    if (this.activeWorkspaceId === workspaceId) {
      this.selectWorkspace('local')
    }
  }

  reloadActiveWorkspace(): void {
    const view = this.getActiveView()
    view?.webContents.reload()
  }

  resolveCertificatePrompt(requestId: string, trust: boolean): void {
    const pending = this.pendingCertResolvers.get(requestId)
    if (!pending) return
    this.pendingCertResolvers.delete(requestId)
    if (trust) {
      this.configStore.trustCertificate(pending.workspaceId, {
        host: pending.host,
        fingerprint: pending.fingerprint,
        trustedAt: new Date().toISOString(),
      })
    }
    pending.resolve(trust)
    if (trust) {
      const view = this.remoteViews.get(pending.workspaceId)
      view?.webContents.reload()
    }
  }

  private ensureRemoteView(workspace: RemoteWorkspaceEntry): WebContentsView {
    const existing = this.remoteViews.get(workspace.id)
    if (existing) {
      return existing
    }

    const partition = `persist:${workspace.id}`
    const remoteSession = session.fromPartition(partition)
    this.configureRemoteCertificateVerifier(remoteSession, workspace)

    // 远程工作区绝不注入 local-bridge.js（preload 严格留空）
    const view = new WebContentsView({
      webPreferences: {
        partition,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    view.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('http://') || url.startsWith('https://')) {
        void shell.openExternal(url)
      }
      return { action: 'deny' }
    })

    this.remoteViews.set(workspace.id, view)
    this.window?.contentView.addChildView(view)
    void view.webContents.loadURL(workspace.url)
    return view
  }

  private configureRemoteCertificateVerifier(remoteSession: Electron.Session, workspace: RemoteWorkspaceEntry): void {
    remoteSession.setCertificateVerifyProc((request, callback) => {
      // errorCode === 0 且 verificationResult === 'OK' 表示系统 CA 校验已通过
      if (request.errorCode === 0 && request.verificationResult === 'OK') {
        callback(0)
        return
      }
      const fingerprint = getCertFingerprint(request.certificate)
      const saved = this.configStore.get().trustedCerts[workspace.id]
      if (saved && saved.host === request.hostname && saved.fingerprint === fingerprint) {
        callback(0)
        return
      }

      // 阻止同步未信任证书加载，触发 Shell 弹窗询问用户是否信任该 NAS / 自建 HTTPS 证书
      const existingPrompt = [...this.pendingCertResolvers.values()].find(
        p => p.workspaceId === workspace.id && p.fingerprint === fingerprint,
      )
      if (!existingPrompt) {
        const requestId = `cert-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
        this.pendingCertResolvers.set(requestId, {
          workspaceId: workspace.id,
          host: request.hostname,
          fingerprint,
          resolve: () => {},
        })
        this.callbacks.onCertificatePrompt({
          requestId,
          workspaceId: workspace.id,
          workspaceName: workspace.name,
          url: workspace.url,
          host: request.hostname,
          issuerName: request.certificate.issuerName || request.hostname,
          fingerprint,
        })
      }
      callback(-2)
    })
  }

  private getActiveView(): WebContentsView | null {
    if (this.activeWorkspaceId === 'local') {
      return this.localView
    }
    return this.remoteViews.get(this.activeWorkspaceId) ?? this.localView
  }

  sendToLocalView(channel: string, ...args: unknown[]): boolean {
    if (!this.localView || this.localView.webContents.isDestroyed()) {
      return false
    }
    this.localView.webContents.send(channel, ...args)
    return true
  }

  private updateViewVisibility(): void {
    const active = this.getActiveView()
    if (this.localView) {
      this.localView.setVisible(!this.overlayOpen && this.localView === active)
    }
    for (const view of this.remoteViews.values()) {
      view.setVisible(!this.overlayOpen && view === active)
    }
  }

  private layoutActiveView(): void {
    const win = this.getWindow()
    if (!win) return
    const [width, height] = win.getContentSize()
    const viewBounds = {
      x: RAIL_WIDTH,
      y: HEADER_HEIGHT,
      width: Math.max(0, width - RAIL_WIDTH),
      height: Math.max(0, height - HEADER_HEIGHT),
    }
    if (this.localView) {
      this.localView.setBounds(viewBounds)
    }
    for (const view of this.remoteViews.values()) {
      view.setBounds(viewBounds)
    }
  }

  dispose(): void {
    for (const view of this.remoteViews.values()) {
      view.webContents.close()
    }
    this.remoteViews.clear()
    this.localView?.webContents.close()
    this.localView = null
  }
}
