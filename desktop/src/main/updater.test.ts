import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DesktopUpdateStatus } from '@shared/contracts/desktop-ipc'
import { DesktopUpdater, formatUpdaterError, type AutoUpdaterLike } from './updater'

class FakeAutoUpdater extends EventEmitter implements AutoUpdaterLike {
  autoDownload = true
  autoInstallOnAppQuit = true
  disableWebInstaller = false
  logger: AutoUpdaterLike['logger'] = null
  setProxyMock = vi.fn().mockResolvedValue(undefined)
  netSession = { setProxy: this.setProxyMock }
  checkForUpdates = vi.fn()
  downloadUpdate = vi.fn()
  quitAndInstall = vi.fn()
}

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-updater-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.useRealTimers()
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('DesktopUpdater', () => {
  it('separates check, download progress, and quitAndInstall with proxy sync and log file', async () => {
    const dir = makeTempDir()
    const logPath = path.join(dir, 'logs', 'updater.log')
    const fake = new FakeAutoUpdater()
    const token = { cancel: vi.fn(), cancelled: false }
    const events: DesktopUpdateStatus[] = []
    const callOrder: string[] = []

    fake.checkForUpdates.mockImplementation(async () => {
      fake.emit('checking-for-update')
      fake.emit('update-available', {
        version: '1.4.0',
        releaseNotes: '## Added\n- 优化更新',
        releaseDate: '2026-12-25T00:00:00.000Z',
      })
      return { cancellationToken: token }
    })

    fake.downloadUpdate.mockImplementation(async () => {
      fake.emit('download-progress', {
        percent: 48.4,
        transferred: 5_000_000,
        total: 10_000_000,
        bytesPerSecond: 1_250_000,
      })
      fake.emit('update-downloaded', {
        version: '1.4.0',
        downloadedFile: 'C:\\cache\\Setup-1.4.0.exe',
      })
      return ['C:\\cache\\Setup-1.4.0.exe']
    })

    fake.quitAndInstall.mockImplementation(() => {
      callOrder.push('quitAndInstall')
    })

    const updater = new DesktopUpdater({
      isPortable: false,
      isPackaged: true,
      currentVersion: '1.3.9',
      updater: fake,
      resolveProxy: async () => ({
        enabled: true,
        httpProxy: 'http://127.0.0.1:7890',
        httpsProxy: 'http://127.0.0.1:7890',
        noProxy: '127.0.0.1',
        detectedProxy: 'http://127.0.0.1:7890',
      }),
      getLogFilePath: () => logPath,
      onStatusChange: status => events.push(status),
      onBeforeQuitAndInstall: async () => {
        callOrder.push('beforeQuitAndInstall')
        return { proceed: true }
      },
    })

    const checked = await updater.checkForUpdates()
    expect(checked.stage).toBe('available')
    expect(checked.updateAvailable).toBe(true)
    expect(checked.latestVersion).toBe('1.4.0')
    expect(fake.setProxyMock).toHaveBeenCalledWith({
      proxyRules: 'http://127.0.0.1:7890',
      proxyBypassRules: '<local>',
    })

    const downloaded = await updater.downloadUpdate()
    expect(downloaded.stage).toBe('downloaded')
    expect(downloaded.downloaded).toBe(true)
    expect(downloaded.progressPercent).toBe(100)
    expect(downloaded.downloadedFile).toBe('C:\\cache\\Setup-1.4.0.exe')
    expect(events.some(s => s.stage === 'downloading' && s.progressPercent === 48 && s.bytesPerSecond === 1_250_000)).toBe(true)
    expect(fake.quitAndInstall).not.toHaveBeenCalled()

    const installRes = await updater.quitAndInstall()
    expect(installRes).toEqual({ ok: true })
    expect(callOrder).toEqual(['beforeQuitAndInstall', 'quitAndInstall'])
    expect(fake.quitAndInstall).toHaveBeenCalledWith(true, true)
    expect(fs.existsSync(logPath)).toBe(true)
  })

  it('returns to downloaded state without launching installer when user cancels shutdown confirmation', async () => {
    const fake = new FakeAutoUpdater()
    fake.checkForUpdates.mockImplementation(async () => {
      fake.emit('update-available', { version: '1.4.0' })
      return { cancellationToken: { cancel: vi.fn() } }
    })
    fake.downloadUpdate.mockImplementation(async () => {
      fake.emit('update-downloaded', { version: '1.4.0' })
      return []
    })

    const updater = new DesktopUpdater({
      isPortable: false,
      isPackaged: true,
      currentVersion: '1.3.9',
      updater: fake,
      onStatusChange: () => {},
      onBeforeQuitAndInstall: async () => ({ proceed: false }),
    })

    await updater.checkForUpdates()
    await updater.downloadUpdate()
    const res = await updater.quitAndInstall()

    expect(res).toEqual({ ok: false, cancelled: true, error: undefined })
    expect(fake.quitAndInstall).not.toHaveBeenCalled()
    expect(updater.getStatus().stage).toBe('downloaded')
    expect(updater.getStatus().downloaded).toBe(true)
  })

  it('supports cancelling an active download without entering error stage', async () => {
    const fake = new FakeAutoUpdater()
    let rejectDownload!: (err: Error) => void
    const token = {
      cancelled: false,
      cancel: vi.fn(() => {
        token.cancelled = true
        fake.emit('update-cancelled', { version: '1.4.0' })
        const err = new Error('Cancelled')
        err.name = 'CancellationError'
        rejectDownload(err)
      }),
    }

    fake.checkForUpdates.mockImplementation(async () => {
      fake.emit('update-available', { version: '1.4.0' })
      return { cancellationToken: token }
    })
    fake.downloadUpdate.mockImplementation(() => new Promise<string[]>((_resolve, reject) => {
      rejectDownload = reject
    }))

    const updater = new DesktopUpdater({
      isPortable: false,
      isPackaged: true,
      currentVersion: '1.3.9',
      updater: fake,
      onStatusChange: () => {},
      onBeforeQuitAndInstall: async () => ({ proceed: true }),
    })

    await updater.checkForUpdates()
    const dlPromise = updater.downloadUpdate()
    await Promise.resolve()

    const cancelled = updater.cancelDownload()
    expect(token.cancel).toHaveBeenCalledTimes(1)
    expect(cancelled.stage).toBe('available')
    expect(cancelled.downloading).toBe(false)
    expect(cancelled.error).toBeNull()

    const settled = await dlPromise
    expect(settled.stage).toBe('available')
    expect(settled.error).toBeNull()
  })

  it('aborts stalled download after stallTimeoutMs with a friendly Chinese error', async () => {
    vi.useFakeTimers()
    const fake = new FakeAutoUpdater()
    let rejectDownload!: (err: Error) => void
    const token = {
      cancelled: false,
      cancel: vi.fn(() => {
        token.cancelled = true
        const err = new Error('Cancelled')
        err.name = 'CancellationError'
        rejectDownload(err)
      }),
    }

    fake.checkForUpdates.mockImplementation(async () => {
      fake.emit('update-available', { version: '1.4.0' })
      return { cancellationToken: token }
    })
    fake.downloadUpdate.mockImplementation(() => new Promise<string[]>((_resolve, reject) => {
      rejectDownload = reject
    }))

    const updater = new DesktopUpdater({
      isPortable: false,
      isPackaged: true,
      currentVersion: '1.3.9',
      updater: fake,
      stallTimeoutMs: 500,
      onStatusChange: () => {},
      onBeforeQuitAndInstall: async () => ({ proceed: true }),
    })

    await updater.checkForUpdates()
    const dlPromise = updater.downloadUpdate()
    await Promise.resolve()

    await vi.advanceTimersByTimeAsync(600)
    const status = await dlPromise

    expect(token.cancel).toHaveBeenCalledTimes(1)
    expect(status.stage).toBe('error')
    expect(status.downloading).toBe(false)
    expect(status.error).toContain('长时间无响应')
  })

  it('checks portable latest version via injected fetch and maps errors cleanly', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        tag_name: 'v1.4.2',
        html_url: 'https://github.com/PMAT77/bubble-shark-panel/releases/tag/v1.4.2',
        body: '### Added\n- 便携版更新提示',
        published_at: '2026-12-25T00:00:00.000Z',
      }),
    })
    const openExternal = vi.fn().mockResolvedValue(undefined)

    const updater = new DesktopUpdater({
      isPortable: true,
      isPackaged: true,
      currentVersion: '1.3.9',
      fetchImpl: fetchMock as unknown as typeof fetch,
      openExternal,
      onStatusChange: () => {},
      onBeforeQuitAndInstall: async () => ({ proceed: true }),
    })

    const checked = await updater.checkForUpdates()
    expect(checked.stage).toBe('available')
    expect(checked.latestVersion).toBe('1.4.2')

    await updater.downloadUpdate()
    expect(openExternal).toHaveBeenCalledWith('https://github.com/PMAT77/bubble-shark-panel/releases/tag/v1.4.2')

    expect(formatUpdaterError(new Error('net::ERR_CONNECTION_TIMED_OUT'))).toContain('超时')
    expect(formatUpdaterError(new Error('net::ERR_PROXY_CONNECTION_FAILED'))).toContain('代理')
    expect(formatUpdaterError(new Error('ERR_CHECKSUM_MISMATCH'))).toContain('校验')
  })
})
