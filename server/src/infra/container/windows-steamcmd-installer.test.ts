import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import {
  DEFAULT_WINDOWS_STEAMCMD_URL,
  ensureWindowsSteamcmdReady,
  resolveWindowsSteamcmdCandidateUrls,
} from './windows-steamcmd-installer'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-win-steamcmd-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('windows-steamcmd-installer', () => {
  it('prefers configured external steamcmd.exe when present', async () => {
    const root = makeTempDir()
    const externalBin = path.join(root, 'custom', 'steamcmd.exe')
    fs.mkdirSync(path.dirname(externalBin), { recursive: true })
    fs.writeFileSync(externalBin, 'stub-exe')

    let downloaded = false
    const res = await ensureWindowsSteamcmdReady({
      steamcmdRoot: path.join(root, 'steamcmd'),
      configuredSteamcmdPath: externalBin,
      downloadFile: async () => {
        downloaded = true
      },
    })

    assert.equal(res.ok, true)
    assert.equal(res.downloaded, false)
    assert.equal(res.path, externalBin)
    assert.equal(downloaded, false)
  })

  it('orders custom BSP_STEAMCMD_WIN_URL mirrors before official URL', () => {
    const urls = resolveWindowsSteamcmdCandidateUrls(
      undefined,
      'https://mirror.example.com/steamcmd.zip,invalid-url',
    )
    assert.deepEqual(urls, [
      'https://mirror.example.com/steamcmd.zip',
      DEFAULT_WINDOWS_STEAMCMD_URL,
    ])
  })

  it('falls back to second URL and atomically extracts steamcmd.zip', async () => {
    const root = makeTempDir()
    const steamcmdRoot = path.join(root, 'steamcmd')
    const defaultBin = path.join(steamcmdRoot, 'runtime', 'steamcmd.exe')
    const tried: string[] = []
    const logs: string[] = []

    const res = await ensureWindowsSteamcmdReady({
      steamcmdRoot,
      configuredSteamcmdPath: defaultBin,
      urls: ['https://mirror-down.invalid/steamcmd.zip', 'https://official.invalid/steamcmd.zip'],
      onLogLine: line => logs.push(line),
      downloadFile: async (url, targetPath) => {
        tried.push(url)
        if (url.includes('mirror-down')) {
          throw new Error('HTTP 503')
        }
        const archive = zipSync({
          'steamcmd.exe': strToU8('MZ-fake-steamcmd'),
        })
        fs.writeFileSync(targetPath, Buffer.from(archive))
      },
    })

    assert.equal(res.ok, true)
    assert.equal(res.downloaded, true)
    assert.equal(res.path, defaultBin)
    assert.equal(fs.readFileSync(defaultBin, 'utf8'), 'MZ-fake-steamcmd')
    assert.deepEqual(tried, [
      'https://mirror-down.invalid/steamcmd.zip',
      'https://official.invalid/steamcmd.zip',
    ])
    assert.ok(logs.some(line => line.includes('已就绪')))
  })

  it('fails cleanly without leaving partial runtime dir if zip lacks steamcmd.exe', async () => {
    const root = makeTempDir()
    const steamcmdRoot = path.join(root, 'steamcmd')
    const defaultBin = path.join(steamcmdRoot, 'runtime', 'steamcmd.exe')

    const res = await ensureWindowsSteamcmdReady({
      steamcmdRoot,
      configuredSteamcmdPath: defaultBin,
      urls: ['https://official.invalid/steamcmd.zip'],
      downloadFile: async (_url, targetPath) => {
        const archive = zipSync({ 'readme.txt': strToU8('empty') })
        fs.writeFileSync(targetPath, Buffer.from(archive))
      },
    })

    assert.equal(res.ok, false)
    assert.match(res.reason ?? '', /缺少 steamcmd\.exe/)
    assert.equal(fs.existsSync(defaultBin), false)
  })
})
