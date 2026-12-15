import fs from 'node:fs'
import path from 'node:path'
import type {
  DesktopReleaseNotesBundle,
  DesktopReleaseNotesState,
  ReleaseNoteVersionEntry,
} from '@shared/contracts/desktop-ipc'
import {
  buildEmptyReleaseNoteEntry,
  normalizeReleaseVersion,
  simplifyGithubReleaseBody,
} from '@shared/desktop-release-notes'
import type { DesktopConfigStore } from './config-store'

const GITHUB_RELEASE_API_BASE = 'https://api.github.com/repos/PMAT77/bubble-shark-panel/releases/tags'
const GITHUB_RELEASES_BASE_URL = 'https://github.com/PMAT77/bubble-shark-panel/releases'
const GITHUB_FETCH_TIMEOUT_MS = 5000

export class DesktopReleaseNotesService {
  private readonly appVersion: string
  private readonly configStore: DesktopConfigStore
  private readonly resourcePaths: string[]
  private readonly fetchImpl: typeof fetch
  private availableUpdate: ReleaseNoteVersionEntry | null = null
  private remoteCurrentCache: ReleaseNoteVersionEntry | null | undefined

  constructor(options: {
    appVersion: string
    configStore: DesktopConfigStore
    resourcePaths?: string[]
    fetchImpl?: typeof fetch
  }) {
    this.appVersion = normalizeReleaseVersion(options.appVersion || '0.0.0')
    this.configStore = options.configStore
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    const resourcesPath = (process as { resourcesPath?: string }).resourcesPath
    this.resourcePaths = options.resourcePaths ?? [
      ...(resourcesPath ? [path.join(resourcesPath, 'release-notes.json')] : []),
      path.resolve(__dirname, '../../resources/release-notes.json'),
      path.resolve(process.cwd(), 'desktop/resources/release-notes.json'),
      path.resolve(process.cwd(), 'resources/release-notes.json'),
    ]
  }

  /**
   * 仅当客户端从已有历史版本升级到新版本时才标记待展示；全新首次安装静默记录当前版本。
   */
  initializeOnStartup(): void {
    const meta = this.configStore.getReleaseNotesMeta()
    const current = this.appVersion
    if (!current) {
      return
    }
    if (!meta.lastSeenVersion) {
      this.configStore.updateReleaseNotesMeta({
        lastSeenVersion: current,
        pendingReleaseNotesVersion: null,
      })
      return
    }
    const lastSeen = normalizeReleaseVersion(meta.lastSeenVersion)
    const dismissed = normalizeReleaseVersion(meta.dismissedReleaseNotesVersion)
    if (lastSeen !== current && dismissed !== current) {
      this.configStore.updateReleaseNotesMeta({
        pendingReleaseNotesVersion: current,
      })
    }
  }

  hasUnread(): boolean {
    const meta = this.configStore.getReleaseNotesMeta()
    if (!meta.pendingReleaseNotesVersion) {
      return false
    }
    return normalizeReleaseVersion(meta.pendingReleaseNotesVersion) === this.appVersion
  }

  setAvailableUpdateNotes(entry: ReleaseNoteVersionEntry | null): void {
    this.availableUpdate = entry
  }

  private loadBundledNotes(): DesktopReleaseNotesBundle | null {
    for (const candidate of this.resourcePaths) {
      try {
        if (!candidate || !fs.existsSync(candidate)) {
          continue
        }
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as DesktopReleaseNotesBundle
        if (parsed && Array.isArray(parsed.versions)) {
          return parsed
        }
      }
      catch {
        // 跳过损坏文件，继续回退到其他路径或线上获取
      }
    }
    return null
  }

  private async fetchRemoteVersionNotes(version: string): Promise<ReleaseNoteVersionEntry | null> {
    if (this.remoteCurrentCache !== undefined) {
      return this.remoteCurrentCache
    }
    const normalized = normalizeReleaseVersion(version)
    if (!normalized || typeof this.fetchImpl !== 'function') {
      this.remoteCurrentCache = null
      return null
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), GITHUB_FETCH_TIMEOUT_MS)
    try {
      const response = await this.fetchImpl(`${GITHUB_RELEASE_API_BASE}/v${normalized}`, {
        headers: { 'User-Agent': `BubbleSharkPanel-Desktop/${this.appVersion}` },
        signal: controller.signal,
      })
      if (!response.ok) {
        this.remoteCurrentCache = null
        return null
      }
      const data = await response.json() as {
        tag_name?: string
        body?: string
        published_at?: string
        html_url?: string
      }
      const entry = simplifyGithubReleaseBody(
        data.body ?? '',
        data.tag_name || normalized,
        data.published_at ?? null,
        data.html_url || `${GITHUB_RELEASES_BASE_URL}/tag/v${normalized}`,
      )
      this.remoteCurrentCache = entry
      return entry
    }
    catch {
      this.remoteCurrentCache = null
      return null
    }
    finally {
      clearTimeout(timer)
    }
  }

  async getState(): Promise<DesktopReleaseNotesState> {
    const bundle = this.loadBundledNotes()
    const versions = [...(bundle?.versions ?? [])]
    let currentEntry = versions.find(
      item => normalizeReleaseVersion(item.version) === this.appVersion,
    ) ?? null

    if (!currentEntry) {
      const remoteEntry = await this.fetchRemoteVersionNotes(this.appVersion)
      if (remoteEntry) {
        currentEntry = remoteEntry
        versions.unshift(remoteEntry)
      }
    }

    if (!currentEntry) {
      currentEntry = versions[0]
        ?? buildEmptyReleaseNoteEntry(
          this.appVersion,
          null,
          `${GITHUB_RELEASES_BASE_URL}/tag/v${this.appVersion}`,
          'fallback',
        )
    }

    const meta = this.configStore.getReleaseNotesMeta()
    return {
      currentVersion: this.appVersion,
      lastSeenVersion: meta.lastSeenVersion,
      hasUnread: this.hasUnread(),
      currentEntry,
      versions,
      availableUpdate: this.availableUpdate,
      releaseUrl: currentEntry.releaseUrl || `${GITHUB_RELEASES_BASE_URL}/tag/v${this.appVersion}`,
    }
  }

  async markSeen(version?: string): Promise<DesktopReleaseNotesState> {
    const target = normalizeReleaseVersion(version || this.appVersion) || this.appVersion
    this.configStore.updateReleaseNotesMeta({
      lastSeenVersion: this.appVersion,
      pendingReleaseNotesVersion: null,
      dismissedReleaseNotesVersion: target,
    })
    return this.getState()
  }
}
