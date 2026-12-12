import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { resolveDockerStatus } from '../../infra/docker.ts'
import { checkGameUpdateAvailable, clearRemoteBuildCache, fetchRemoteBuildId, readLocalBuildId } from './build-id.ts'

describe('fetchRemoteBuildId', () => {
  it('returns null when Docker is stopped (no host SteamCMD fallback)', async () => {
    if ((await resolveDockerStatus()) === 'running') {
      return
    }
    clearRemoteBuildCache('343050')
    const result = await fetchRemoteBuildId('steamcmd', '343050', { force: true })
    assert.equal(result, null)
  })
})

describe('readLocalBuildId', () => {
  it('returns null when manifest is missing', () => {
    assert.equal(readLocalBuildId('/nonexistent/path', '343050'), null)
  })
})

const windowsInstallManifest = `"AppState"
{
  "appid" "343050"
  "buildid" "27075230"
  "StateFlags" "4"
  "InstalledDepots"
  {
    "1004"
    {
      "manifest" "7604377918839582995"
    }
    "343051"
    {
      "manifest" "445873600424035447"
    }
  }
}`

const remotePublicAppInfo = {
  buildId: '27075230',
  depotManifests: {
    '1004': '7604377918839582995',
    '343051': '445873600424035447',
    '1006': '4559160656493359681',
    '343052': '5351080740317260085',
  },
  linuxDepots: ['1006', '343052'],
  windowsDepots: ['1004', '343051'],
}

describe('checkGameUpdateAvailable platform selection', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  function makeWindowsInstall(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-build-id-'))
    tempDirs.push(dir)
    fs.mkdirSync(path.join(dir, 'steamapps'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'steamapps', 'appmanifest_343050.acf'), windowsInstallManifest)
    fs.mkdirSync(path.join(dir, 'bin64'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'bin64', 'dontstarve_dedicated_server_nullrenderer_x64.exe'), 'exe')
    fs.mkdirSync(path.join(dir, 'data', 'scripts'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'data', 'scripts', 'main.lua'), '-- game')
    return dir
  }

  it('accepts a complete Windows desktop install', async () => {
    const result = await checkGameUpdateAvailable({
      installPath: makeWindowsInstall(),
      appId: '343050',
      steamcmdCommand: '',
      remoteInfo: remotePublicAppInfo,
      platform: 'windows',
    })
    assert.equal(result.updateAvailable, false)
    assert.equal(result.message, undefined)
  })

  it('still flags the same install as incomplete when checked with Linux depots', async () => {
    const result = await checkGameUpdateAvailable({
      installPath: makeWindowsInstall(),
      appId: '343050',
      steamcmdCommand: '',
      remoteInfo: remotePublicAppInfo,
      platform: 'linux',
    })
    assert.equal(result.updateAvailable, true)
    assert.equal(result.message, '游戏安装不完整，需要更新服务端')
  })

  it('reports an update when a required Windows depot is not installed', async () => {
    const result = await checkGameUpdateAvailable({
      installPath: makeWindowsInstall(),
      appId: '343050',
      steamcmdCommand: '',
      remoteInfo: {
        ...remotePublicAppInfo,
        depotManifests: { ...remotePublicAppInfo.depotManifests, '343053': '999999999999999999' },
        windowsDepots: ['1004', '343051', '343053'],
      },
      platform: 'windows',
    })
    assert.equal(result.updateAvailable, true)
    assert.equal(result.message, '游戏安装不完整，需要更新服务端')
  })

  it('degrades to unknown instead of "update available" when Windows manifests are incomplete', async () => {
    const result = await checkGameUpdateAvailable({
      installPath: makeWindowsInstall(),
      appId: '343050',
      steamcmdCommand: '',
      remoteInfo: { ...remotePublicAppInfo, windowsDepots: [] },
      platform: 'windows',
    })
    assert.equal(result.updateAvailable, false)
    assert.match(result.message ?? '', /Windows 内容清单信息不完整/)
  })
})
