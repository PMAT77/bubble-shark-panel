import fs from 'node:fs'
import path from 'node:path'
import { app, net, shell } from 'electron'
import { autoUpdater } from 'electron-updater'
import type {
  DesktopUpdateInstallResult,
  DesktopUpdateStatus,
} from '@shared/contracts/desktop-ipc'
import { simplifyGithubReleaseBody } from '@shared/desktop-release-notes'
import type { ResolvedProxyInfo } from './proxy-bridge'

const GITHUB_RELEASES_URL = 'https://github.com/PMAT77/bubble-shark-panel/releases/latest'
const DEFAULT_STALL_TIMEOUT_MS = 45_000
const PORTABLE_CHECK_TIMEOUT_MS = 15_000

interface CancellationTokenLike {
  cancel: () => void
  cancelled?: boolean
}

interface UpdaterSessionLike {
  setProxy?: (config: Electron.ProxyConfig) => Promise<void>
}

interface UpdaterLoggerLike {
  info: (message?: unknown) => void
  warn: (message?: unknown) => void
  error: (message?: unknown) => void
  debug?: (message?: unknown) => void
}

export interface AutoUpdaterLike {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  disableWebInstaller?: boolean
  logger: UpdaterLoggerLike | null
  readonly netSession?: UpdaterSessionLike
  on: (event: string, listener: (...args: any[]) => void) => unknown
  checkForUpdates: () => Promise<{ cancellationToken?: CancellationTokenLike } | null>
  downloadUpdate: (cancellationToken?: any) => Promise<string[]>
  quitAndInstall: (isSilent?: boolean, isForceRunAfter?: boolean) => void
}

export interface DesktopUpdaterOptions {
  isPortable: boolean
  onStatusChange: (status: DesktopUpdateStatus) => void
  onBeforeQuitAndInstall: (targetVersion: string | null) => Promise<{ proceed: boolean, error?: string }>
  onInstallLaunchFailed?: () => void
  resolveProxy?: () => Promise<ResolvedProxyInfo>
  getLogFilePath?: () => string | null
  updater?: AutoUpdaterLike
  isPackaged?: boolean
  currentVersion?: string
  fetchImpl?: typeof fetch
  openExternal?: (url: string) => Promise<void>
  stallTimeoutMs?: number
}

function createUpdaterFileLogger(getLogFilePath?: () => string | null): UpdaterLoggerLike {
  const write = (level: string, message: unknown) => {
    const text = message instanceof Error
      ? (message.stack || message.message)
      : String(message ?? '')
    const line = `[${new Date().toISOString()}] [${level}] ${text}\n`
    if (level === 'ERROR') console.error(`[desktop-updater] ${text}`)
    else if (level === 'WARN') console.warn(`[desktop-updater] ${text}`)
    else console.log(`[desktop-updater] ${text}`)

    const logFile = getLogFilePath?.()
    if (!logFile) return
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true })
      fs.appendFileSync(logFile, line, 'utf8')
    }
    catch {
      // 日志写盘失败绝不阻塞更新主流程
    }
  }
  return {
    info: msg => write('INFO', msg),
    warn: msg => write('WARN', msg),
    error: msg => write('ERROR', msg),
    debug: msg => write('DEBUG', msg),
  }
}

export function formatUpdaterError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const normalized = raw.trim()
  const upper = normalized.toUpperCase()

  if (upper.includes('ERR_CONNECTION_TIMED_OUT') || upper.includes('ETIMEDOUT') || upper.includes('ABORT')) {
    return '连接更新服务器超时，请检查网络或代理设置后重试，或点击「浏览器手动下载」'
  }
  if (upper.includes('ERR_PROXY_CONNECTION_FAILED') || upper.includes('ERR_TUNNEL_CONNECTION_FAILED')) {
    return '代理连接失败，请确认系统代理已启动后重试（或关闭代理跟随）'
  }
  if (upper.includes('ERR_NAME_NOT_RESOLVED') || upper.includes('ENOTFOUND')) {
    return '无法解析 GitHub 域名，请检查 DNS、网络或代理设置'
  }
  if (upper.includes('ERR_CONNECTION_RESET') || upper.includes('ECONNRESET') || upper.includes('ERR_NETWORK_CHANGED')) {
    return '下载连接被中断，请重试或改用「浏览器手动下载」'
  }
  if (upper.includes('ERR_CHECKSUM_MISMATCH') || upper.includes('SHA512')) {
    return '安装包校验未通过，文件可能损坏或下载不完整，请重试'
  }
  if (upper.includes('404') || upper.includes('HTTP 404')) {
    return '未找到对应版本的更新文件（HTTP 404），请前往发布页手动下载'
  }
  if (upper.includes('EACCES') || upper.includes('EPERM') || upper.includes('EBUSY')) {
    return '无法写入更新缓存或启动安装程序，请检查磁盘权限或杀毒软件拦截后重试'
  }
  if (!normalized) {
    return '更新失败，请重试或改用浏览器手动下载'
  }
  return normalized.length > 180 ? `${normalized.slice(0, 180)}…` : normalized
}

function isCancellationError(error: unknown): boolean {
  if (!error) return false
  if (error instanceof Error && error.name === 'CancellationError') {
    return true
  }
  const msg = error instanceof Error ? error.message : String(error)
  return /cancell?ed/i.test(msg)
}

export class DesktopUpdater {
  private readonly isPortable: boolean
  private readonly onStatusChange: (status: DesktopUpdateStatus) => void
  private readonly onBeforeQuitAndInstall: (targetVersion: string | null) => Promise<{ proceed: boolean, error?: string }>
  private readonly onInstallLaunchFailed?: () => void
  private readonly resolveProxy?: () => Promise<ResolvedProxyInfo>
  private readonly getLogFilePath?: () => string | null
  private readonly injectedUpdater?: AutoUpdaterLike
  private readonly isPackaged: boolean
  private readonly fetchImpl?: typeof fetch
  private readonly openExternal: (url: string) => Promise<void>
  private readonly stallTimeoutMs: number

  private status: DesktopUpdateStatus
  private initialized = false
  private checkInFlight: Promise<DesktopUpdateStatus> | null = null
  private downloadInFlight: Promise<DesktopUpdateStatus> | null = null
  private installingInFlight = false
  private activeCancellationToken: CancellationTokenLike | null = null
  private userCancelledDownload = false
  private stallTimedOut = false
  private lastTransferredBytes = -1
  private stallTimer: NodeJS.Timeout | null = null
  private readonly logger: UpdaterLoggerLike

  constructor(options: DesktopUpdaterOptions) {
    this.isPortable = options.isPortable
    this.onStatusChange = options.onStatusChange
    this.onBeforeQuitAndInstall = options.onBeforeQuitAndInstall
    this.onInstallLaunchFailed = options.onInstallLaunchFailed
    this.resolveProxy = options.resolveProxy
    this.getLogFilePath = options.getLogFilePath
    this.injectedUpdater = options.updater
    this.isPackaged = options.isPackaged ?? app.isPackaged
    this.fetchImpl = options.fetchImpl
    this.openExternal = options.openExternal ?? (url => shell.openExternal(url))
    this.stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS
    this.logger = createUpdaterFileLogger(this.getLogFilePath)

    this.status = {
      supported: !this.isPortable && this.isPackaged,
      isPortable: this.isPortable,
      stage: 'idle',
      checking: false,
      downloading: false,
      updateAvailable: false,
      downloaded: false,
      currentVersion: options.currentVersion ?? app.getVersion(),
      latestVersion: null,
      releaseUrl: GITHUB_RELEASES_URL,
      progressPercent: null,
      transferredBytes: null,
      totalBytes: null,
      bytesPerSecond: null,
      downloadedFile: null,
      error: null,
      releaseNotes: null,
    }
  }

  getStatus(): DesktopUpdateStatus {
    return { ...this.status }
  }

  private setStatus(patch: Partial<DesktopUpdateStatus>): DesktopUpdateStatus {
    this.status = { ...this.status, ...patch }
    this.onStatusChange(this.getStatus())
    return this.getStatus()
  }

  private clearStallTimer(): void {
    if (this.stallTimer) {
      clearTimeout(this.stallTimer)
      this.stallTimer = null
    }
  }

  private resetStallTimer(): void {
    this.clearStallTimer()
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null
      if (!this.status.downloading) return
      this.stallTimedOut = true
      this.logger.warn(`下载超过 ${this.stallTimeoutMs}ms 无数据推进，主动中止当前下载`)
      try {
        this.activeCancellationToken?.cancel()
      }
      catch {
        // ignore cancel error
      }
      this.setStatus({
        stage: 'error',
        checking: false,
        downloading: false,
        bytesPerSecond: null,
        error: '下载长时间无响应，已自动中止。请检查网络或代理后重试，或点击「浏览器手动下载」',
      })
    }, this.stallTimeoutMs)
    this.stallTimer.unref?.()
  }

  private getUpdater(): AutoUpdaterLike {
    return this.injectedUpdater ?? (autoUpdater as unknown as AutoUpdaterLike)
  }

  private async syncUpdaterProxy(): Promise<void> {
    if (!this.resolveProxy) return
    const netSession = this.getUpdater().netSession
    if (!netSession || typeof netSession.setProxy !== 'function') return
    try {
      const proxy = await this.resolveProxy()
      if (proxy.enabled && (proxy.httpProxy || proxy.httpsProxy)) {
        const proxyRules = proxy.httpProxy || proxy.httpsProxy
        await netSession.setProxy({
          proxyRules,
          proxyBypassRules: '<local>',
        })
        this.logger.info(`已同步更新器代理: ${proxyRules}`)
      }
      else {
        await netSession.setProxy({ mode: 'direct' })
        this.logger.info('更新器已设为直连模式')
      }
    }
    catch (error) {
      this.logger.warn(`同步更新器代理失败，继续使用默认网络会话: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private ensureInitialized(): void {
    if (this.initialized || this.isPortable || !this.isPackaged) {
      return
    }
    this.initialized = true
    const updater = this.getUpdater()
    updater.autoDownload = false
    updater.autoInstallOnAppQuit = false
    updater.disableWebInstaller = true
    updater.logger = this.logger

    updater.on('checking-for-update', () => {
      if (this.status.downloading || this.installingInFlight) return
      this.setStatus({ stage: 'checking', checking: true, error: null })
    })

    updater.on('update-available', (info) => {
      const version = String(info?.version ?? '').trim() || null
      const releaseUrl = version
        ? `https://github.com/PMAT77/bubble-shark-panel/releases/tag/v${version}`
        : GITHUB_RELEASES_URL
      const releaseNotes = info?.releaseNotes && version
        ? simplifyGithubReleaseBody(
            info.releaseNotes,
            version,
            typeof info.releaseDate === 'string' ? info.releaseDate : null,
            releaseUrl,
          )
        : null
      const isAlreadyDownloaded = this.status.downloaded && this.status.latestVersion === version
      this.setStatus({
        stage: this.status.downloading
          ? 'downloading'
          : isAlreadyDownloaded
            ? 'downloaded'
            : 'available',
        checking: false,
        updateAvailable: true,
        downloaded: isAlreadyDownloaded,
        latestVersion: version,
        releaseUrl,
        releaseNotes,
        error: null,
      })
    })

    updater.on('update-not-available', (info) => {
      this.clearStallTimer()
      this.setStatus({
        stage: 'up-to-date',
        checking: false,
        downloading: false,
        updateAvailable: false,
        downloaded: false,
        latestVersion: info?.version ?? this.status.currentVersion,
        progressPercent: null,
        transferredBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        downloadedFile: null,
        error: null,
      })
    })

    updater.on('download-progress', (progress) => {
      if (this.userCancelledDownload || this.stallTimedOut) return
      const transferred = typeof progress?.transferred === 'number' ? progress.transferred : null
      const total = typeof progress?.total === 'number' && progress.total > 0 ? progress.total : null
      const bytesPerSecond = typeof progress?.bytesPerSecond === 'number' ? progress.bytesPerSecond : null
      const percent = typeof progress?.percent === 'number'
        ? Math.max(0, Math.min(100, Math.round(progress.percent)))
        : (transferred !== null && total !== null ? Math.min(100, Math.round((transferred / total) * 100)) : this.status.progressPercent)

      if (transferred !== null && transferred > this.lastTransferredBytes) {
        this.lastTransferredBytes = transferred
        this.resetStallTimer()
      }

      this.setStatus({
        stage: 'downloading',
        downloading: true,
        progressPercent: percent,
        transferredBytes: transferred,
        totalBytes: total,
        bytesPerSecond,
        error: null,
      })
    })

    updater.on('update-downloaded', (info) => {
      this.clearStallTimer()
      this.userCancelledDownload = false
      this.stallTimedOut = false
      this.activeCancellationToken = null
      this.setStatus({
        stage: 'downloaded',
        checking: false,
        downloading: false,
        updateAvailable: true,
        downloaded: true,
        progressPercent: 100,
        transferredBytes: this.status.totalBytes ?? this.status.transferredBytes,
        bytesPerSecond: null,
        latestVersion: info?.version ?? this.status.latestVersion,
        downloadedFile: typeof info?.downloadedFile === 'string' ? info.downloadedFile : null,
        error: null,
      })
    })

    updater.on('update-cancelled', () => {
      this.clearStallTimer()
      this.activeCancellationToken = null
      if (this.stallTimedOut) return
      this.setStatus({
        stage: this.status.updateAvailable ? 'available' : 'idle',
        checking: false,
        downloading: false,
        progressPercent: null,
        transferredBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        error: null,
      })
    })

    updater.on('error', (error) => {
      this.clearStallTimer()
      if (this.userCancelledDownload || this.stallTimedOut || isCancellationError(error)) {
        return
      }
      this.setStatus({
        stage: 'error',
        checking: false,
        downloading: false,
        bytesPerSecond: null,
        error: formatUpdaterError(error),
      })
    })
  }

  async checkForUpdates(): Promise<DesktopUpdateStatus> {
    if (this.isPortable) {
      return this.checkLatestViaGitHubApi()
    }
    if (!this.isPackaged) {
      return this.setStatus({
        supported: false,
        stage: 'error',
        checking: false,
        error: '开发模式不执行自动更新，请以正式安装包验证更新流程',
      })
    }
    if (this.downloadInFlight || this.installingInFlight) {
      return this.getStatus()
    }
    if (this.checkInFlight) {
      return this.checkInFlight
    }
    this.ensureInitialized()
    this.checkInFlight = (async () => {
      try {
        this.setStatus({ stage: 'checking', checking: true, error: null })
        await this.syncUpdaterProxy()
        const result = await this.getUpdater().checkForUpdates()
        if (result?.cancellationToken) {
          this.activeCancellationToken = result.cancellationToken
        }
        return this.getStatus()
      }
      catch (error) {
        return this.setStatus({
          stage: 'error',
          checking: false,
          error: formatUpdaterError(error),
        })
      }
      finally {
        this.checkInFlight = null
      }
    })()
    return this.checkInFlight
  }

  private async checkLatestViaGitHubApi(): Promise<DesktopUpdateStatus> {
    if (this.checkInFlight) {
      return this.checkInFlight
    }
    this.checkInFlight = (async () => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), PORTABLE_CHECK_TIMEOUT_MS)
      timer.unref?.()
      try {
        this.setStatus({ stage: 'checking', checking: true, error: null })
        const fetcher = this.fetchImpl
          ?? (net && typeof net.fetch === 'function' ? net.fetch.bind(net) : fetch)
        const response = await fetcher('https://api.github.com/repos/PMAT77/bubble-shark-panel/releases/latest', {
          headers: { 'User-Agent': `BubbleSharkPanel-Desktop/${this.status.currentVersion}` },
          signal: controller.signal,
        })
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`)
        }
        const data = await response.json() as {
          tag_name?: string
          html_url?: string
          body?: string
          published_at?: string
        }
        const latest = (data.tag_name ?? '').replace(/^v/i, '').trim() || null
        const releaseUrl = data.html_url || GITHUB_RELEASES_URL
        const updateAvailable = Boolean(latest && latest !== this.status.currentVersion)
        const releaseNotes = latest && data.body
          ? simplifyGithubReleaseBody(data.body, latest, data.published_at ?? null, releaseUrl)
          : null
        return this.setStatus({
          stage: updateAvailable ? 'available' : 'up-to-date',
          checking: false,
          updateAvailable,
          latestVersion: latest,
          releaseUrl,
          releaseNotes,
          error: null,
        })
      }
      catch (error) {
        return this.setStatus({
          stage: 'error',
          checking: false,
          error: formatUpdaterError(error),
        })
      }
      finally {
        clearTimeout(timer)
        this.checkInFlight = null
      }
    })()
    return this.checkInFlight
  }

  async downloadUpdate(): Promise<DesktopUpdateStatus> {
    if (this.isPortable) {
      await this.openExternal(this.status.releaseUrl || GITHUB_RELEASES_URL)
      return this.getStatus()
    }
    if (!this.isPackaged) {
      return this.setStatus({
        supported: false,
        stage: 'error',
        downloading: false,
        error: '开发模式不支持下载更新，请使用正式安装包测试',
      })
    }
    if (this.status.downloaded) {
      return this.getStatus()
    }
    if (this.downloadInFlight) {
      return this.downloadInFlight
    }
    this.ensureInitialized()

    this.downloadInFlight = (async () => {
      this.userCancelledDownload = false
      this.stallTimedOut = false
      this.lastTransferredBytes = -1
      try {
        await this.syncUpdaterProxy()

        if (!this.activeCancellationToken || this.activeCancellationToken.cancelled) {
          this.setStatus({ stage: 'checking', checking: true, error: null })
          const checked = await this.getUpdater().checkForUpdates()
          if (checked?.cancellationToken) {
            this.activeCancellationToken = checked.cancellationToken
          }
          if (!this.status.updateAvailable) {
            return this.getStatus()
          }
        }

        this.setStatus({
          stage: 'downloading',
          checking: false,
          downloading: true,
          progressPercent: 0,
          transferredBytes: 0,
          totalBytes: null,
          bytesPerSecond: null,
          error: null,
        })
        this.resetStallTimer()

        await this.getUpdater().downloadUpdate(this.activeCancellationToken ?? undefined)
        return this.getStatus()
      }
      catch (error) {
        this.clearStallTimer()
        if (this.stallTimedOut) {
          return this.getStatus()
        }
        if (this.userCancelledDownload || isCancellationError(error)) {
          return this.setStatus({
            stage: this.status.updateAvailable ? 'available' : 'idle',
            checking: false,
            downloading: false,
            progressPercent: null,
            transferredBytes: null,
            totalBytes: null,
            bytesPerSecond: null,
            error: null,
          })
        }
        return this.setStatus({
          stage: 'error',
          checking: false,
          downloading: false,
          bytesPerSecond: null,
          error: formatUpdaterError(error),
        })
      }
      finally {
        this.clearStallTimer()
        this.downloadInFlight = null
        this.userCancelledDownload = false
      }
    })()

    return this.downloadInFlight
  }

  cancelDownload(): DesktopUpdateStatus {
    if (!this.status.downloading && !this.downloadInFlight) {
      return this.getStatus()
    }
    this.userCancelledDownload = true
    this.stallTimedOut = false
    this.clearStallTimer()
    try {
      this.activeCancellationToken?.cancel()
    }
    catch {
      // ignore cancel error
    }
    this.activeCancellationToken = null
    return this.setStatus({
      stage: this.status.updateAvailable ? 'available' : 'idle',
      checking: false,
      downloading: false,
      progressPercent: null,
      transferredBytes: null,
      totalBytes: null,
      bytesPerSecond: null,
      error: null,
    })
  }

  async quitAndInstall(): Promise<DesktopUpdateInstallResult> {
    if (this.isPortable) {
      await this.openExternal(this.status.releaseUrl || GITHUB_RELEASES_URL)
      return { ok: true }
    }
    if (!this.isPackaged) {
      return { ok: false, error: '开发模式不支持安装更新' }
    }
    if (!this.status.downloaded) {
      return { ok: false, error: '尚未完成安装包下载，请先下载更新' }
    }
    if (this.installingInFlight) {
      return { ok: false, error: '正在准备安装更新，请稍候' }
    }

    this.ensureInitialized()
    this.installingInFlight = true
    this.setStatus({ stage: 'installing', error: null })

    let handedOff = false
    try {
      const prep = await this.onBeforeQuitAndInstall(this.status.latestVersion)
      if (!prep.proceed) {
        this.setStatus({
          stage: 'downloaded',
          error: prep.error ?? null,
        })
        return { ok: false, cancelled: !prep.error, error: prep.error }
      }
      handedOff = true
      this.logger.info(`准备静默安装并重启新版 v${this.status.latestVersion ?? 'unknown'}`)
      this.getUpdater().quitAndInstall(true, true)
      return { ok: true }
    }
    catch (error) {
      const message = formatUpdaterError(error)
      this.logger.error(`启动安装器失败: ${message}`)
      if (handedOff) {
        this.onInstallLaunchFailed?.()
      }
      this.setStatus({
        stage: 'downloaded',
        error: message,
      })
      return { ok: false, error: message }
    }
    finally {
      this.installingInFlight = false
    }
  }

  async downloadAndInstall(): Promise<void> {
    if (this.isPortable) {
      await this.openExternal(this.status.releaseUrl || GITHUB_RELEASES_URL)
      return
    }
    if (!this.isPackaged) {
      return
    }
    if (!this.status.downloaded) {
      await this.downloadUpdate()
    }
    if (this.status.downloaded) {
      await this.quitAndInstall()
    }
  }
}
