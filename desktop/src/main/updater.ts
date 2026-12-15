import { app, shell } from 'electron'
import { autoUpdater } from 'electron-updater'
import type { DesktopUpdateStatus } from '@shared/contracts/desktop-ipc'
import { simplifyGithubReleaseBody } from '@shared/desktop-release-notes'

const GITHUB_RELEASES_URL = 'https://github.com/PMAT77/bubble-shark-panel/releases/latest'

export class DesktopUpdater {
  private readonly isPortable: boolean
  private readonly onStatusChange: (status: DesktopUpdateStatus) => void
  private readonly onBeforeQuitAndInstall: () => Promise<void>
  private status: DesktopUpdateStatus
  private initialized = false

  constructor(options: {
    isPortable: boolean
    onStatusChange: (status: DesktopUpdateStatus) => void
    onBeforeQuitAndInstall: () => Promise<void>
  }) {
    this.isPortable = options.isPortable
    this.onStatusChange = options.onStatusChange
    this.onBeforeQuitAndInstall = options.onBeforeQuitAndInstall
    this.status = {
      supported: !this.isPortable && app.isPackaged,
      isPortable: this.isPortable,
      checking: false,
      downloading: false,
      updateAvailable: false,
      downloaded: false,
      currentVersion: app.getVersion(),
      latestVersion: null,
      releaseUrl: GITHUB_RELEASES_URL,
      progressPercent: null,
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

  private ensureInitialized(): void {
    if (this.initialized || this.isPortable || !app.isPackaged) {
      return
    }
    this.initialized = true
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = false

    autoUpdater.on('checking-for-update', () => {
      this.setStatus({ checking: true, error: null })
    })
    autoUpdater.on('update-available', (info) => {
      const releaseUrl = `https://github.com/PMAT77/bubble-shark-panel/releases/tag/v${info.version}`
      const releaseNotes = info.releaseNotes
        ? simplifyGithubReleaseBody(
            info.releaseNotes,
            info.version,
            typeof info.releaseDate === 'string' ? info.releaseDate : null,
            releaseUrl,
          )
        : null
      this.setStatus({
        checking: false,
        updateAvailable: true,
        latestVersion: info.version,
        releaseUrl,
        releaseNotes,
        error: null,
      })
    })
    autoUpdater.on('update-not-available', (info) => {
      this.setStatus({
        checking: false,
        updateAvailable: false,
        latestVersion: info.version ?? this.status.currentVersion,
        error: null,
      })
    })
    autoUpdater.on('download-progress', (progress) => {
      this.setStatus({
        downloading: true,
        progressPercent: Math.round(progress.percent),
      })
    })
    autoUpdater.on('update-downloaded', (info) => {
      this.setStatus({
        downloading: false,
        downloaded: true,
        progressPercent: 100,
        latestVersion: info.version,
      })
    })
    autoUpdater.on('error', (error) => {
      this.setStatus({
        checking: false,
        downloading: false,
        error: error.message || '检查更新失败',
      })
    })
  }

  async checkForUpdates(): Promise<DesktopUpdateStatus> {
    if (this.isPortable) {
      return this.checkLatestViaGitHubApi()
    }
    if (!app.isPackaged) {
      return this.setStatus({
        supported: false,
        checking: false,
        error: '开发模式不执行自动更新，请以正式安装包验证更新流程',
      })
    }
    this.ensureInitialized()
    try {
      this.setStatus({ checking: true, error: null })
      await autoUpdater.checkForUpdates()
      return this.getStatus()
    }
    catch (error) {
      return this.setStatus({
        checking: false,
        error: error instanceof Error ? error.message : '检查更新失败',
      })
    }
  }

  private async checkLatestViaGitHubApi(): Promise<DesktopUpdateStatus> {
    try {
      this.setStatus({ checking: true, error: null })
      const response = await fetch('https://api.github.com/repos/PMAT77/bubble-shark-panel/releases/latest', {
        headers: { 'User-Agent': `BubbleSharkPanel-Desktop/${this.status.currentVersion}` },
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
        checking: false,
        updateAvailable,
        latestVersion: latest,
        releaseUrl,
        releaseNotes,
      })
    }
    catch (error) {
      return this.setStatus({
        checking: false,
        error: error instanceof Error ? error.message : '无法连接 GitHub 查询最新版本',
      })
    }
  }

  async downloadAndInstall(): Promise<void> {
    if (this.isPortable) {
      await shell.openExternal(this.status.releaseUrl || GITHUB_RELEASES_URL)
      return
    }
    if (!app.isPackaged) {
      return
    }
    this.ensureInitialized()
    if (!this.status.downloaded) {
      this.setStatus({ downloading: true, progressPercent: 0, error: null })
      await autoUpdater.downloadUpdate()
    }
    await this.onBeforeQuitAndInstall()
    autoUpdater.quitAndInstall(false, true)
  }
}
