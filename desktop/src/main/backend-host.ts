import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { app, utilityProcess, type UtilityProcess } from 'electron'
import type {
  DesktopBackendToMainMessage,
  DesktopBootstrapSession,
  DesktopMainToBackendMessage,
  DesktopRunningInstanceInfo,
} from '@shared/contracts/desktop-ipc'
import { readDesktopNetworkConfig } from './config-store'
import type { ResolvedProxyInfo } from './proxy-bridge'
import type { BackendStateSnapshot } from './types'

export interface BackendHostCallbacks {
  onStateChange: (snapshot: BackendStateSnapshot) => void
  onRuntimeActivity: (instances: DesktopRunningInstanceInfo[]) => void
  onLog?: (line: string) => void
}

export function resolveBackendPanelRoot(): { panelRoot: string, entryPath: string } {
  if (app.isPackaged) {
    const panelRoot = path.join(process.resourcesPath, 'panel')
    return {
      panelRoot,
      entryPath: path.join(panelRoot, 'dist-server', 'main.js'),
    }
  }

  let dir = __dirname
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(dir, 'dist-server', 'main.js')
    if (fs.existsSync(candidate) && fs.existsSync(path.join(dir, 'server', 'drizzle'))) {
      return { panelRoot: dir, entryPath: candidate }
    }
    const parent = path.dirname(dir)
    if (parent === dir) {
      break
    }
    dir = parent
  }

  const fallbackRoot = path.resolve(process.cwd(), '..')
  return {
    panelRoot: fallbackRoot,
    entryPath: path.join(fallbackRoot, 'dist-server', 'main.js'),
  }
}

export function buildBackendChildEnv(options: {
  dataRoot: string
  instancesRoot?: string
  host: string
  port: number
  lanAccessEnabled?: boolean
  proxy: ResolvedProxyInfo
  baseEnv?: NodeJS.ProcessEnv
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) }
  delete env.ELECTRON_RUN_AS_NODE

  const dataRoot = path.resolve(options.dataRoot)
  const instancesRoot = options.instancesRoot?.trim()
    ? path.resolve(options.instancesRoot.trim())
    : path.join(dataRoot, 'instances')
  env.NODE_ENV = 'production'
  env.BSP_RUNTIME_MODE = 'desktop'
  env.BSP_DESKTOP_SHELL = '1'
  env.BSP_DESKTOP_LAN_ACCESS = options.lanAccessEnabled ? '1' : '0'
  env.SERVER_HOST = options.host
  env.SERVER_PORT = String(options.port)
  env.BSP_DATA_ROOT = dataRoot
  env.DB_PATH = path.join(dataRoot, 'panel', 'bubblesharkpanel.sqlite')
  env.BSP_INSTANCES_ROOT = instancesRoot
  env.BSP_INSTALL_PATH_POLICY = env.BSP_INSTALL_PATH_POLICY || 'any'
  env.BSP_BACKUPS_ROOT = path.join(dataRoot, 'backups')
  env.BSP_NATIVE_RUNTIME_DIR = path.join(dataRoot, 'runtime')
  env.BSP_STEAMCMD_ROOT = path.join(dataRoot, 'steamcmd')
  env.SERVER_LOG_DIR = path.join(dataRoot, 'logs')

  const applyProxyKey = (key: string, val: string) => {
    if (val) env[key] = val
    else delete env[key]
  }
  applyProxyKey('BSP_STEAM_HTTP_PROXY', options.proxy.httpProxy)
  applyProxyKey('BSP_STEAM_HTTPS_PROXY', options.proxy.httpsProxy)
  applyProxyKey('BSP_STEAMCMD_HTTP_PROXY', options.proxy.httpProxy)
  applyProxyKey('BSP_STEAMCMD_HTTPS_PROXY', options.proxy.httpsProxy)
  applyProxyKey('BSP_STEAM_NO_PROXY', options.proxy.noProxy)
  applyProxyKey('BSP_STEAMCMD_NO_PROXY', options.proxy.noProxy)
  applyProxyKey('HTTP_PROXY', options.proxy.httpProxy)
  applyProxyKey('http_proxy', options.proxy.httpProxy)
  applyProxyKey('HTTPS_PROXY', options.proxy.httpsProxy)
  applyProxyKey('https_proxy', options.proxy.httpsProxy)
  applyProxyKey('NO_PROXY', options.proxy.noProxy)
  applyProxyKey('no_proxy', options.proxy.noProxy)

  return env
}

export class BackendHost {
  private child: UtilityProcess | null = null
  private dataRoot: string
  private instancesRoot: string
  private readonly callbacks: BackendHostCallbacks
  private snapshot: BackendStateSnapshot
  private bootstrapSession: DesktopBootstrapSession | null = null
  private stopping = false
  private shutdownWaiter: (() => void) | null = null
  private restartTimer: NodeJS.Timeout | null = null
  private readyWaiters: Array<{
    resolve: (snap: BackendStateSnapshot) => void
    reject: (err: Error) => void
    cancel: () => void
  }> = []
  private crashTimestamps: number[] = []
  private lastProxy: ResolvedProxyInfo = {
    enabled: false,
    httpProxy: '',
    httpsProxy: '',
    noProxy: '127.0.0.1,localhost,::1',
    detectedProxy: null,
  }

  constructor(dataRoot: string, callbacks: BackendHostCallbacks, instancesRoot?: string) {
    this.dataRoot = dataRoot
    this.instancesRoot = instancesRoot?.trim() || path.join(dataRoot, 'instances')
    this.callbacks = callbacks
    this.snapshot = {
      phase: 'stopped',
      port: null,
      host: '127.0.0.1',
      lanAccessEnabled: false,
      dataRoot,
      error: null,
    }
  }

  getState(): BackendStateSnapshot {
    return { ...this.snapshot }
  }

  getBootstrapSession(): DesktopBootstrapSession | null {
    return this.bootstrapSession ? { ...this.bootstrapSession } : null
  }

  setDataRoot(nextDataRoot: string): void {
    this.dataRoot = nextDataRoot
  }

  setInstancesRoot(nextInstancesRoot: string): void {
    this.instancesRoot = nextInstancesRoot.trim() || path.join(this.dataRoot, 'instances')
  }

  updateInstancesRoot(nextInstancesRoot: string): void {
    const resolved = nextInstancesRoot.trim() || path.join(this.dataRoot, 'instances')
    this.instancesRoot = resolved
    this.sendMessage({
      type: 'update-instances-root',
      instancesRoot: resolved,
    })
  }

  private emitState(patch: Partial<BackendStateSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    this.callbacks.onStateChange(this.getState())
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
  }

  async start(proxy: ResolvedProxyInfo): Promise<BackendStateSnapshot> {
    this.lastProxy = proxy
    this.clearRestartTimer()
    if (this.child) {
      return this.getState()
    }

    const { entryPath } = resolveBackendPanelRoot()
    if (!fs.existsSync(entryPath)) {
      const msg = `未找到桌面面板后端入口: ${entryPath}`
      this.emitState({ phase: 'error', port: null, error: msg })
      throw new Error(msg)
    }

    const netConfig = readDesktopNetworkConfig(this.dataRoot)
    const env = buildBackendChildEnv({
      dataRoot: this.dataRoot,
      instancesRoot: this.instancesRoot,
      host: netConfig.host,
      port: netConfig.port,
      lanAccessEnabled: netConfig.lanAccessEnabled,
      proxy,
    })

    fs.mkdirSync(path.join(this.dataRoot, 'panel'), { recursive: true })
    this.stopping = false
    this.bootstrapSession = null
    this.emitState({
      phase: 'starting',
      port: null,
      host: netConfig.host,
      lanAccessEnabled: netConfig.lanAccessEnabled,
      dataRoot: this.dataRoot,
      error: null,
    })

    const child = utilityProcess.fork(entryPath, [], {
      env,
      execArgv: [],
      stdio: 'pipe',
      serviceName: 'BubbleSharkPanel Backend',
    })
    this.child = child

    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString('utf8').trimEnd()
      if (text) this.callbacks.onLog?.(text)
    })
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8').trimEnd()
      if (text) this.callbacks.onLog?.(`[stderr] ${text}`)
    })

    child.on('message', (raw) => {
      this.handleBackendMessage(raw as DesktopBackendToMainMessage)
    })

    child.on('exit', (code) => {
      if (this.child === child) {
        this.child = null
      }
      this.callbacks.onRuntimeActivity([])
      if (this.shutdownWaiter) {
        const done = this.shutdownWaiter
        this.shutdownWaiter = null
        done()
      }
      if (this.stopping) {
        this.emitState({ phase: 'stopped', port: null })
        return
      }
      const message = this.snapshot.error || `本地后端进程意外退出 (code=${code})`
      this.emitState({ phase: 'error', port: null, error: message })
      this.rejectPendingReady(new Error(message))

      // 30 秒内最多自动恢复拉起 3 次，防止崩溃死循环
      const now = Date.now()
      this.crashTimestamps = this.crashTimestamps.filter(t => now - t < 30_000)
      if (this.crashTimestamps.length < 3) {
        this.crashTimestamps.push(now)
        this.clearRestartTimer()
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null
          if (!this.stopping && !this.child) {
            void this.start(this.lastProxy).catch(() => {})
          }
        }, 1200)
        this.restartTimer.unref?.()
      }
    })

    return new Promise<BackendStateSnapshot>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('等待本地后端启动超时（30s）'))
      }, 30_000)
      this.readyWaiters.push({
        resolve: (snap) => {
          clearTimeout(timeout)
          resolve(snap)
        },
        reject: (err) => {
          clearTimeout(timeout)
          reject(err)
        },
        cancel: () => {
          clearTimeout(timeout)
        },
      })
    })
  }

  private rejectPendingReady(error: Error): void {
    const list = this.readyWaiters.splice(0)
    for (const waiter of list) {
      waiter.reject(error)
    }
  }

  private resolvePendingReady(snapshot: BackendStateSnapshot): void {
    const list = this.readyWaiters.splice(0)
    for (const waiter of list) {
      waiter.resolve(snapshot)
    }
  }

  private handleBackendMessage(message: DesktopBackendToMainMessage): void {
    if (!message || typeof message !== 'object' || !('type' in message)) {
      return
    }
    if (message.type === 'ready') {
      this.bootstrapSession = message.session
      this.emitState({
        phase: 'ready',
        host: message.host,
        port: message.port,
        lanAccessEnabled: message.lanAccessEnabled,
        dataRoot: message.dataRoot,
        error: null,
      })
      this.resolvePendingReady(this.getState())
      return
    }
    if (message.type === 'runtime-activity') {
      this.callbacks.onRuntimeActivity(message.runningInstances)
      return
    }
    if (message.type === 'shutdown-complete') {
      // 后端发送 shutdown-complete 后仍需数毫秒完全释放 SQLite/WAL 与日志句柄，
      // 这里仅标记逻辑关闭完成，等待 child 'exit' 事件再解除 gracefulShutdown 阻塞。
      return
    }
    if (message.type === 'fatal-error') {
      this.emitState({ phase: 'error', port: null, error: message.message })
      this.rejectPendingReady(new Error(message.message))
    }
  }

  sendMessage(message: DesktopMainToBackendMessage): void {
    try {
      this.child?.postMessage(message)
    }
    catch {
      // ignore if process is exiting
    }
  }

  updateProxy(proxy: ResolvedProxyInfo): void {
    this.lastProxy = proxy
    this.sendMessage({
      type: 'update-proxy',
      httpProxy: proxy.httpProxy,
      httpsProxy: proxy.httpsProxy,
      noProxy: proxy.noProxy,
    })
  }

  stopInstance(instanceId: string): void {
    this.sendMessage({ type: 'stop-instance', instanceId })
  }

  terminateForSystemShutdown(): void {
    this.stopping = true
    this.clearRestartTimer()
    this.crashTimestamps = []
    for (const waiter of this.readyWaiters.splice(0)) {
      waiter.cancel()
    }
    const done = this.shutdownWaiter
    this.shutdownWaiter = null
    done?.()
    const child = this.child
    this.child = null
    if (child) {
      try {
        child.kill()
      }
      catch {
        // ignore kill failure during OS shutdown
      }
    }
  }

  async gracefulShutdown(timeoutMs = 30_000): Promise<void> {
    this.stopping = true
    this.clearRestartTimer()
    const child = this.child
    if (!child) {
      this.emitState({ phase: 'stopped', port: null })
      return
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.shutdownWaiter = null
        try {
          child.kill()
        }
        catch {
          // ignore kill failure
        }
        resolve()
      }, timeoutMs)

      this.shutdownWaiter = () => {
        clearTimeout(timer)
        resolve()
      }

      this.sendMessage({ type: 'shutdown', timeoutMs: Math.max(5_000, timeoutMs - 3_000) })
    })

    this.child = null
    this.callbacks.onRuntimeActivity([])
    this.emitState({ phase: 'stopped', port: null })
  }

  async restart(proxy: ResolvedProxyInfo): Promise<{ ok: boolean, port?: number, error?: string }> {
    this.emitState({ phase: 'restarting' })
    try {
      await this.gracefulShutdown(20_000)
      const started = await this.start(proxy)
      return { ok: true, port: started.port ?? undefined }
    }
    catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.emitState({ phase: 'error', error: msg })
      return { ok: false, error: msg }
    }
  }
}
