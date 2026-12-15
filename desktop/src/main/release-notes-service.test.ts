import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DesktopReleaseNotesBundle } from '@shared/contracts/desktop-ipc'
import { DesktopConfigStore } from './config-store'
import { DesktopReleaseNotesService } from './release-notes-service'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-release-notes-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('DesktopReleaseNotesService', () => {
  it('records version silently on first install without marking unread', async () => {
    const appRoot = makeTempDir()
    const store = new DesktopConfigStore({ appRoot, isPortable: false })
    const bundlePath = path.join(appRoot, 'release-notes.json')
    const bundle: DesktopReleaseNotesBundle = {
      generatedAt: '2026-12-15T00:00:00.000Z',
      currentVersion: '1.3.0',
      versions: [{
        version: '1.3.0',
        date: '2026-12-15',
        summary: '本次包含 1 项新增功能',
        added: [{ scope: '桌面端', text: '新增更新日志查看器' }],
        fixed: [],
        improved: [],
        releaseUrl: 'https://example.com/v1.3.0',
        source: 'git',
      }],
    }
    fs.writeFileSync(bundlePath, JSON.stringify(bundle), 'utf8')

    const service = new DesktopReleaseNotesService({
      appVersion: '1.3.0',
      configStore: store,
      resourcePaths: [bundlePath],
      fetchImpl: vi.fn(),
    })
    service.initializeOnStartup()

    expect(service.hasUnread()).toBe(false)
    const state = await service.getState()
    expect(state.hasUnread).toBe(false)
    expect(state.lastSeenVersion).toBe('1.3.0')
    expect(state.currentEntry?.added[0]?.text).toBe('新增更新日志查看器')
  })

  it('marks unread once when upgrading from an older version and clears on markSeen', async () => {
    const appRoot = makeTempDir()
    const store = new DesktopConfigStore({ appRoot, isPortable: false })
    store.updateReleaseNotesMeta({ lastSeenVersion: '1.2.3' })

    const bundlePath = path.join(appRoot, 'release-notes.json')
    fs.writeFileSync(bundlePath, JSON.stringify({
      generatedAt: '2026-12-15T00:00:00.000Z',
      currentVersion: '1.3.0',
      versions: [{
        version: '1.3.0',
        date: '2026-12-15',
        summary: '本次包含 1 项新增功能',
        added: [{ text: '支持中文语言选择' }],
        fixed: [],
        improved: [],
        source: 'git',
      }],
    }), 'utf8')

    const service = new DesktopReleaseNotesService({
      appVersion: '1.3.0',
      configStore: store,
      resourcePaths: [bundlePath],
      fetchImpl: vi.fn(),
    })
    service.initializeOnStartup()
    expect(service.hasUnread()).toBe(true)

    const seenState = await service.markSeen('1.3.0')
    expect(seenState.hasUnread).toBe(false)
    expect(seenState.lastSeenVersion).toBe('1.3.0')

    // 重启同版本不再弹出
    const restarted = new DesktopReleaseNotesService({
      appVersion: '1.3.0',
      configStore: new DesktopConfigStore({ appRoot, isPortable: false }),
      resourcePaths: [bundlePath],
      fetchImpl: vi.fn(),
    })
    restarted.initializeOnStartup()
    expect(restarted.hasUnread()).toBe(false)
  })

  it('falls back to GitHub Release API when bundled JSON misses current version and degrades safely offline', async () => {
    const appRoot = makeTempDir()
    const store = new DesktopConfigStore({ appRoot, isPortable: false })
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v1.4.0',
        published_at: '2026-12-16T00:00:00Z',
        html_url: 'https://github.com/PMAT77/bubble-shark-panel/releases/tag/v1.4.0',
        body: '* feat(mod): 支持全局禁用黑名单',
      }),
    })

    const onlineSvc = new DesktopReleaseNotesService({
      appVersion: '1.4.0',
      configStore: store,
      resourcePaths: [path.join(appRoot, 'missing.json')],
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    const onlineState = await onlineSvc.getState()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(onlineState.currentEntry?.source).toBe('github')
    expect(onlineState.currentEntry?.added[0]?.text).toBe('支持全局禁用黑名单')

    const offlineSvc = new DesktopReleaseNotesService({
      appVersion: '1.5.0',
      configStore: store,
      resourcePaths: [path.join(appRoot, 'missing.json')],
      fetchImpl: vi.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch,
    })
    const offlineState = await offlineSvc.getState()
    expect(offlineState.currentEntry?.version).toBe('1.5.0')
    expect(offlineState.currentEntry?.source).toBe('fallback')
  })
})
