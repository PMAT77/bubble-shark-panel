import fs from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, powerMonitor, screen, session, shell, WebContentsView } from 'electron'
import type { DesktopConfigStore } from './config-store'
import type { PendingCertificatePrompt, RemoteWorkspaceEntry } from './types'

const HEADER_HEIGHT = 40
const RAIL_WIDTH = 0
const SAVE_BOUNDS_DEBOUNCE_MS = 250
const MIN_PERSIST_WIDTH = 400
const MIN_PERSIST_HEIGHT = 300
const LONG_BACKGROUND_THRESHOLD_MS = 30_000
const GPU_BOUNCE_DELAY_MS = 200
const GPU_BOUNCE_COOLDOWN_MS = 5_000
const RENDERER_RECOVERY_WINDOW_MS = 60_000
const RENDERER_RECOVERY_MAX_ATTEMPTS = 3

export function ensureDisabledChromiumFeatures(
  commandLine: Pick<Electron.CommandLine, 'getSwitchValue' | 'appendSwitch'>,
  featuresToDisable: readonly string[],
): boolean {
  const existingRaw = commandLine.getSwitchValue('disable-features')
  const merged = existingRaw
    ? existingRaw.split(',').map(item => item.trim()).filter(Boolean)
    : []
  let changed = false
  for (const rawFeature of featuresToDisable) {
    const feature = rawFeature.trim()
    if (!feature || merged.includes(feature)) {
      continue
    }
    merged.push(feature)
    changed = true
  }
  if (changed) {
    commandLine.appendSwitch('disable-features', merged.join(','))
  }
  return changed
}

export function computeActiveViewBounds(
  contentWidth: number,
  contentHeight: number,
): { x: number, y: number, width: number, height: number } | null {
  if (
    !Number.isFinite(contentWidth)
    || !Number.isFinite(contentHeight)
    || contentWidth <= 0
    || contentHeight <= HEADER_HEIGHT
  ) {
    return null
  }
  return {
    x: RAIL_WIDTH,
    y: HEADER_HEIGHT,
    width: Math.max(0, contentWidth - RAIL_WIDTH),
    height: Math.max(0, contentHeight - HEADER_HEIGHT),
  }
}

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
  onShellReloaded?: () => void
  onWindowResumed?: (hiddenDurationMs: number) => void
  onQuerySessionEnd?: (event: Electron.WindowSessionEndEvent) => void
  onSessionEnd?: (event: Electron.WindowSessionEndEvent) => void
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
  private systemShuttingDown = false
  private saveBoundsTimer: NodeJS.Timeout | null = null
  private refreshTimers = new Set<NodeJS.Timeout>()
  private gpuBounceTimer: NodeJS.Timeout | null = null
  private hiddenSinceMs: number | null = null
  private surfaceNeedsRecovery = false
  private isBouncingWindow = false
  private lastGpuBounceAt = 0
  private rendererCrashTimestamps = new Map<string, number[]>()
  private systemListenersCleanup: Array<() => void> = []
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

    const saveBoundsNow = () => {
      if (win.isDestroyed() || win.isMinimized()) return
      const maximized = win.isMaximized()
      const rect = maximized ? win.getNormalBounds() : win.getBounds()
      if (rect.width < MIN_PERSIST_WIDTH || rect.height < MIN_PERSIST_HEIGHT) return
      try {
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
      catch (error) {
        console.warn('[desktop] 保存窗口位置失败:', error)
      }
    }

    const scheduleSaveBounds = () => {
      if (this.saveBoundsTimer) {
        clearTimeout(this.saveBoundsTimer)
      }
      this.saveBoundsTimer = setTimeout(() => {
        this.saveBoundsTimer = null
        saveBoundsNow()
      }, SAVE_BOUNDS_DEBOUNCE_MS)
    }

    const flushSaveBounds = () => {
      if (this.saveBoundsTimer) {
        clearTimeout(this.saveBoundsTimer)
        this.saveBoundsTimer = null
        saveBoundsNow()
      }
    }

    win.on('resize', () => {
      if (win.isMinimized()) return
      this.layoutActiveView()
      scheduleSaveBounds()
    })
    win.on('move', () => {
      if (win.isMinimized()) return
      scheduleSaveBounds()
    })
    win.on('maximize', () => {
      this.scheduleVisualRefresh('window-maximize', { forceRelayout: false })
      scheduleSaveBounds()
    })
    win.on('unmaximize', () => {
      this.scheduleVisualRefresh('window-unmaximize', { forceRelayout: false })
      scheduleSaveBounds()
    })
    win.on('hide', () => {
      if (this.isBouncingWindow) return
      this.markWindowHidden()
    })
    win.on('minimize', () => {
      this.markWindowHidden()
    })
    win.on('show', () => {
      if (this.isBouncingWindow) return
      this.handleWindowRevealed('window-show')
    })
    win.on('restore', () => {
      this.handleWindowRevealed('window-restore')
    })

    win.on('close', (event) => {
      flushSaveBounds()
      if (this.isClosingOrShuttingDown()) {
        return
      }
      if (this.configStore.get().minimizeToTray) {
        event.preventDefault()
        win.hide()
        this.callbacks.onMinimizeToTray()
      }
    })

    win.on('query-session-end', (event) => {
      flushSaveBounds()
      this.callbacks.onQuerySessionEnd?.(event)
    })

    win.on('session-end', (event) => {
      flushSaveBounds()
      this.callbacks.onSessionEnd?.(event)
    })

    win.on('closed', () => {
      this.clearLifecycleTimers()
      this.cleanupSystemListeners()
      if (this.window === win) {
        this.window = null
      }
    })

    win.once('ready-to-show', () => {
      win.show()
      this.scheduleVisualRefresh('ready-to-show', { forceRelayout: false })
    })

    this.bindWillPreventUnloadGuard(win.webContents)

    win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return
      console.error(`[desktop] Shell 页面加载失败 (code=${errorCode}, url=${validatedURL}): ${errorDescription}`)
      if (!win.isDestroyed() && !win.isVisible()) {
        win.show()
      }
    })

    win.webContents.on('render-process-gone', (_event, details) => {
      if (this.isClosingOrShuttingDown() || details.reason === 'clean-exit') return
      if (!this.canAutoRecoverRenderer('shell')) {
        console.error(`[desktop] Shell 渲染进程连续崩溃超限，已停止自动重载 (reason=${details.reason}, exitCode=${details.exitCode})`)
        return
      }
      if (win.isDestroyed()) return
      console.warn(`[desktop] Shell 渲染进程异常退出 (reason=${details.reason}, exitCode=${details.exitCode})，正在自动重载`)
      win.webContents.once('did-finish-load', () => {
        this.scheduleVisualRefresh('shell-recovered', { forceRelayout: true })
        this.callbacks.onShellReloaded?.()
      })
      this.loadShellDocument(win)
    })

    this.loadShellDocument(win)

    this.window = win
    this.registerSystemListeners()
    return win
  }

  private loadShellDocument(win: BrowserWindow): void {
    if (process.env.ELECTRON_RENDERER_URL) {
      void win.loadURL(process.env.ELECTRON_RENDERER_URL)
    }
    else {
      void win.loadFile(path.join(__dirname, '../renderer/index.html'))
    }
  }

  getWindow(): BrowserWindow | null {
    return this.window && !this.window.isDestroyed() ? this.window : null
  }

  getLocalPort(): number | null {
    return this.localPort
  }

  private isClosingOrShuttingDown(): boolean {
    return this.forceCloseRequested || this.systemShuttingDown
  }

  private bindWillPreventUnloadGuard(webContents: Electron.WebContents): void {
    webContents.on('will-prevent-unload', (event) => {
      if (this.isClosingOrShuttingDown()) {
        event.preventDefault()
      }
    })
  }

  markForceClosing(): void {
    this.forceCloseRequested = true
    this.clearLifecycleTimers()
    this.cleanupSystemListeners()
  }

  cancelForceClosing(): void {
    if (this.systemShuttingDown) {
      return
    }
    this.forceCloseRequested = false
    if (this.getWindow()) {
      this.registerSystemListeners()
    }
  }

  prepareForSystemShutdown(): void {
    this.systemShuttingDown = true
    this.forceCloseRequested = true
    this.dispose()
  }

  showWindow(): void {
    const win = this.getWindow()
    if (!win) return
    const wasHiddenOrMinimized = !win.isVisible() || win.isMinimized()
    const deepRecovery = this.shouldUseDeepRecovery(wasHiddenOrMinimized)
    const hiddenDurationMs = this.consumeHiddenDuration()
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    win.focus()
    this.surfaceNeedsRecovery = false
    this.scheduleVisualRefresh('show-window', { forceRelayout: true, deepRecovery })
    this.notifyWindowResumed(hiddenDurationMs)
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
      this.bindWillPreventUnloadGuard(view.webContents)
      this.attachViewCrashRecovery(view, 'local', () => {
        if (this.localPort === null) {
          return null
        }
        return resolveLocalReloadUrl(view.webContents.getURL(), this.localPort, true) ?? `http://127.0.0.1:${this.localPort}/`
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
      if (!view.webContents.isDestroyed()) {
        view.webContents.close()
      }
      this.remoteViews.delete(workspaceId)
    }
    this.rendererCrashTimestamps.delete(`remote:${workspaceId}`)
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
    this.bindWillPreventUnloadGuard(view.webContents)
    this.attachViewCrashRecovery(view, `remote:${workspace.id}`, () => workspace.url)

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

  private markWindowHidden(): void {
    this.hiddenSinceMs = Date.now()
    this.surfaceNeedsRecovery = true
    this.clearRefreshTimers()
  }

  private shouldUseDeepRecovery(_wasHiddenOrMinimized: boolean): boolean {
    if (this.surfaceNeedsRecovery) {
      return true
    }
    return this.hiddenSinceMs !== null && Date.now() - this.hiddenSinceMs >= LONG_BACKGROUND_THRESHOLD_MS
  }

  private consumeHiddenDuration(): number {
    if (this.hiddenSinceMs === null) {
      return 0
    }
    const elapsed = Math.max(0, Date.now() - this.hiddenSinceMs)
    this.hiddenSinceMs = null
    return elapsed
  }

  private notifyWindowResumed(hiddenDurationMs: number): void {
    if (hiddenDurationMs > 0) {
      this.callbacks.onWindowResumed?.(hiddenDurationMs)
    }
  }

  private handleWindowRevealed(reason: string): void {
    const deepRecovery = this.shouldUseDeepRecovery(true)
    const hiddenDurationMs = this.consumeHiddenDuration()
    this.surfaceNeedsRecovery = false
    this.scheduleVisualRefresh(reason, { forceRelayout: true, deepRecovery })
    this.notifyWindowResumed(hiddenDurationMs)
  }

  private handleSystemVisualResume(reason: string): void {
    this.surfaceNeedsRecovery = true
    const win = this.getWindow()
    if (!win || !win.isVisible() || win.isMinimized()) {
      return
    }
    this.surfaceNeedsRecovery = false
    this.scheduleVisualRefresh(reason, {
      forceRelayout: true,
      deepRecovery: true,
      delaysMs: [180, 600],
    })
  }

  private handleGpuProcessGone(details: { reason: string, exitCode: number }): void {
    if (this.isClosingOrShuttingDown()) {
      return
    }
    console.warn(`[desktop] GPU 进程异常退出 (reason=${details.reason}, exitCode=${details.exitCode})，将恢复窗口渲染表面`)
    this.surfaceNeedsRecovery = true
    const win = this.getWindow()
    if (!win || !win.isVisible() || win.isMinimized()) {
      return
    }
    if (Date.now() - this.lastGpuBounceAt < GPU_BOUNCE_COOLDOWN_MS) {
      this.scheduleVisualRefresh('gpu-recovery-cooldown', {
        forceRelayout: true,
        deepRecovery: true,
        delaysMs: [200, 600],
      })
      return
    }
    if (this.gpuBounceTimer) {
      clearTimeout(this.gpuBounceTimer)
    }
    this.gpuBounceTimer = setTimeout(() => {
      this.gpuBounceTimer = null
      if (this.isClosingOrShuttingDown()) {
        return
      }
      const currentWin = this.getWindow()
      if (!currentWin || !currentWin.isVisible() || currentWin.isMinimized()) {
        return
      }
      if (Date.now() - this.lastGpuBounceAt < GPU_BOUNCE_COOLDOWN_MS) {
        this.scheduleVisualRefresh('gpu-recovery-cooldown', {
          forceRelayout: true,
          deepRecovery: true,
          delaysMs: [200, 600],
        })
        return
      }
      this.lastGpuBounceAt = Date.now()
      const wasFocused = typeof currentWin.isFocused === 'function' ? currentWin.isFocused() : false
      this.isBouncingWindow = true
      try {
        currentWin.hide()
        if (wasFocused || typeof currentWin.showInactive !== 'function') {
          currentWin.show()
          if (wasFocused) {
            currentWin.focus()
          }
        }
        else {
          currentWin.showInactive()
        }
      }
      finally {
        this.isBouncingWindow = false
      }
      this.surfaceNeedsRecovery = false
      this.scheduleVisualRefresh('gpu-recovery', {
        forceRelayout: true,
        deepRecovery: true,
        delaysMs: [150, 500],
      })
    }, GPU_BOUNCE_DELAY_MS)
  }

  private registerSystemListeners(): void {
    this.cleanupSystemListeners()

    const bind = (
      target: { on?: (...args: any[]) => unknown, removeListener?: (...args: any[]) => unknown } | undefined,
      event: string,
      handler: (...args: any[]) => void,
    ) => {
      if (!target || typeof target.on !== 'function') return
      target.on(event, handler)
      if (typeof target.removeListener === 'function') {
        this.systemListenersCleanup.push(() => {
          target.removeListener?.(event, handler)
        })
      }
    }

    const markSurfaceDirty = () => {
      this.surfaceNeedsRecovery = true
    }

    bind(powerMonitor, 'suspend', markSurfaceDirty)
    bind(powerMonitor, 'lock-screen', markSurfaceDirty)
    bind(powerMonitor, 'resume', () => this.handleSystemVisualResume('power-resume'))
    bind(powerMonitor, 'unlock-screen', () => this.handleSystemVisualResume('unlock-screen'))

    bind(screen, 'display-metrics-changed', () => this.handleSystemVisualResume('display-metrics-changed'))
    bind(screen, 'display-added', () => this.handleSystemVisualResume('display-added'))
    bind(screen, 'display-removed', () => this.handleSystemVisualResume('display-removed'))

    bind(app, 'child-process-gone', (_event: unknown, details: Electron.Details) => {
      if (details?.type === 'GPU' && details.reason !== 'clean-exit') {
        this.handleGpuProcessGone(details)
      }
    })
  }

  private cleanupSystemListeners(): void {
    const cleanups = this.systemListenersCleanup.splice(0)
    for (const cleanup of cleanups) {
      cleanup()
    }
  }

  private clearRefreshTimers(): void {
    for (const timer of this.refreshTimers) {
      clearTimeout(timer)
    }
    this.refreshTimers.clear()
  }

  private clearLifecycleTimers(): void {
    if (this.saveBoundsTimer) {
      clearTimeout(this.saveBoundsTimer)
      this.saveBoundsTimer = null
    }
    this.clearRefreshTimers()
    if (this.gpuBounceTimer) {
      clearTimeout(this.gpuBounceTimer)
      this.gpuBounceTimer = null
    }
  }

  private canAutoRecoverRenderer(recoveryKey: string): boolean {
    const now = Date.now()
    const recent = (this.rendererCrashTimestamps.get(recoveryKey) ?? [])
      .filter(ts => now - ts < RENDERER_RECOVERY_WINDOW_MS)
    if (recent.length >= RENDERER_RECOVERY_MAX_ATTEMPTS) {
      this.rendererCrashTimestamps.set(recoveryKey, recent)
      return false
    }
    recent.push(now)
    this.rendererCrashTimestamps.set(recoveryKey, recent)
    return true
  }

  private attachViewCrashRecovery(
    view: WebContentsView,
    recoveryKey: string,
    resolveReloadUrl: () => string | null,
  ): void {
    view.webContents.on('render-process-gone', (_event, details) => {
      if (this.isClosingOrShuttingDown() || details.reason === 'clean-exit') return
      if (!this.canAutoRecoverRenderer(recoveryKey)) {
        console.error(`[desktop] 视图 ${recoveryKey} 渲染进程连续崩溃超限，已停止自动重载 (reason=${details.reason}, exitCode=${details.exitCode})`)
        return
      }
      if (view.webContents.isDestroyed()) return
      console.warn(`[desktop] 视图 ${recoveryKey} 渲染进程异常退出 (reason=${details.reason}, exitCode=${details.exitCode})，正在自动重载`)
      view.webContents.once('did-finish-load', () => {
        this.scheduleVisualRefresh('view-recovered', { forceRelayout: false })
      })
      const targetUrl = resolveReloadUrl()
      if (targetUrl) {
        void view.webContents.loadURL(targetUrl)
      }
      else {
        view.webContents.reload()
      }
    })
  }

  private scheduleVisualRefresh(
    _reason: string,
    options: { forceRelayout: boolean, deepRecovery?: boolean, delaysMs?: number[] },
  ): void {
    this.clearRefreshTimers()
    this.performVisualRefresh(options.forceRelayout)
    const delays = options.delaysMs ?? (options.deepRecovery ? [150, 500] : [150])
    for (const delayMs of delays) {
      const timer = setTimeout(() => {
        this.refreshTimers.delete(timer)
        this.performVisualRefresh(options.forceRelayout)
      }, delayMs)
      this.refreshTimers.add(timer)
    }
  }

  private performVisualRefresh(forceRelayout: boolean): void {
    const win = this.getWindow()
    if (!win || !win.isVisible() || win.isMinimized()) return
    this.updateViewVisibility()
    this.layoutActiveView({ forceRelayout })
    if (!win.webContents.isDestroyed() && typeof win.webContents.invalidate === 'function') {
      win.webContents.invalidate()
    }
    const activeView = this.getActiveView()
    if (activeView && !activeView.webContents.isDestroyed() && typeof activeView.webContents.invalidate === 'function') {
      activeView.webContents.invalidate()
    }
  }

  private layoutActiveView(options: { forceRelayout?: boolean } = {}): void {
    const win = this.getWindow()
    if (!win || win.isMinimized()) return
    const [width, height] = win.getContentSize()
    const viewBounds = computeActiveViewBounds(width, height)
    if (!viewBounds) return
    const activeView = this.getActiveView()
    const applyBounds = (view: WebContentsView) => {
      if (view.webContents.isDestroyed()) return
      if (options.forceRelayout && !this.overlayOpen && view === activeView && viewBounds.height > 1) {
        view.setBounds({ ...viewBounds, height: viewBounds.height - 1 })
        view.setBounds(viewBounds)
        return
      }
      view.setBounds(viewBounds)
    }
    if (this.localView) {
      applyBounds(this.localView)
    }
    for (const view of this.remoteViews.values()) {
      applyBounds(view)
    }
  }

  private detachAndCloseView(view: WebContentsView): void {
    try {
      if (this.window && !this.window.isDestroyed()) {
        this.window.contentView.removeChildView(view)
      }
    }
    catch {
      // ignore detach failure during teardown
    }
    if (!view.webContents.isDestroyed()) {
      try {
        view.webContents.close({ waitForBeforeUnload: false })
      }
      catch {
        // ignore close failure during teardown
      }
    }
  }

  dispose(): void {
    this.clearLifecycleTimers()
    this.cleanupSystemListeners()
    this.rendererCrashTimestamps.clear()
    for (const view of this.remoteViews.values()) {
      this.detachAndCloseView(view)
    }
    this.remoteViews.clear()
    if (this.localView) {
      this.detachAndCloseView(this.localView)
    }
    this.localView = null
  }
}
