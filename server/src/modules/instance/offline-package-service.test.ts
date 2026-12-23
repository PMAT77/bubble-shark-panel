import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import {
  checkOfflinePackageDiskSpace,
  inspectOfflinePackage,
  installDstFromOfflinePackage,
  OFFLINE_PACKAGE_DISK_HEADROOM_BYTES,
} from './offline-package-service'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-offline-pkg-test-'))

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

const SAMPLE_ACF = `"AppState"
{
\t"appid"\t\t"343050"
\t"StateFlags"\t\t"4"
\t"buildid"\t\t"27519558"
\t"InstalledDepots"
\t{
\t\t"343051"
\t\t{
\t\t\t"manifest"\t\t"9200430313907092761"
\t\t\t"size"\t\t"1024"
\t\t}
\t}
}
`

function buildSampleManifest(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    schemaVersion: 1,
    packedAt: '2026-12-23T12:00:00+08:00',
    appId: '343050',
    buildId: '27519558',
    gameVersion: '768736',
    binaryPath: 'bin64/dontstarve_dedicated_server_nullrenderer_x64.exe',
    includesSteamcmd: true,
    includesRedist: true,
    ...overrides,
  })
}

function writeZipFixture(fileName: string, files: Record<string, string | Uint8Array>): string {
  const encoded: Record<string, Uint8Array> = {}
  for (const [key, value] of Object.entries(files)) {
    encoded[key] = typeof value === 'string' ? strToU8(value) : value
  }
  const zipPath = path.join(tmpRoot, fileName)
  fs.mkdirSync(path.dirname(zipPath), { recursive: true })
  fs.writeFileSync(zipPath, Buffer.from(zipSync(encoded)))
  return zipPath
}

function validWinOfflineEntries(extra: Record<string, string | Uint8Array> = {}) {
  return {
    'offline-manifest.json': buildSampleManifest(),
    'dst-server/bin64/dontstarve_dedicated_server_nullrenderer_x64.exe': 'win-binary-stub',
    'dst-server/data/scripts_readme.txt': 'game-data',
    'dst-server/version.txt': '768736\n',
    'dst-server/steamapps/appmanifest_343050.acf': SAMPLE_ACF,
    'dst-server/VCRedist/vcredist_x64.exe': 'vc-stub',
    'steamcmd/runtime/steamcmd.exe': 'steamcmd-stub',
    ...extra,
  }
}

describe('offline-package-service', () => {
  it('inspects and extracts a valid Windows offline package (including non-ASCII source path) and initializes missing steamcmd', async () => {
    const zipPath = writeZipFixture('中文 下载目录/dst offline 2026.zip', validWinOfflineEntries())
    const installPath = path.join(tmpRoot, 'world-a')
    const otherWorldPath = path.join(tmpRoot, 'world-b')
    const steamcmdRoot = path.join(tmpRoot, 'steamcmd-fresh')
    fs.mkdirSync(otherWorldPath, { recursive: true })
    fs.writeFileSync(path.join(otherWorldPath, 'sentinel.txt'), 'untouched-world-b', 'utf8')

    const inspected = await inspectOfflinePackage(zipPath, { appId: '343050', platform: 'win32' })
    assert.equal(inspected.ok, true)
    if (!inspected.ok) return
    assert.equal(inspected.info.appId, '343050')
    assert.equal(inspected.info.buildId, '27519558')
    assert.equal(inspected.info.gameVersion, '768736')
    assert.equal(inspected.info.includesSteamcmd, true)
    assert.equal(inspected.info.includesRedist, true)
    assert.equal(inspected.info.hasManifest, true)
    assert.equal(inspected.info.fileCount, 6)

    const progressMarks: number[] = []
    const result = await installDstFromOfflinePackage({
      packagePath: zipPath,
      installPath,
      appId: '343050',
      steamcmdRoot,
      platform: 'win32',
      onProgress: (done, total) => progressMarks.push(total > 0 ? done / total : 0),
    })
    assert.equal(result.ok, true, result.error)
    assert.equal(result.steamcmdInstalled, true)
    assert.equal(fs.readFileSync(path.join(installPath, 'bin64/dontstarve_dedicated_server_nullrenderer_x64.exe'), 'utf8'), 'win-binary-stub')
    assert.equal(fs.readFileSync(path.join(installPath, 'version.txt'), 'utf8'), '768736\n')
    assert.equal(fs.readFileSync(path.join(steamcmdRoot, 'runtime/steamcmd.exe'), 'utf8'), 'steamcmd-stub')
    assert.equal(fs.existsSync(path.join(steamcmdRoot, 'home')), true)
    assert.equal(fs.readFileSync(path.join(otherWorldPath, 'sentinel.txt'), 'utf8'), 'untouched-world-b')
    assert.equal(fs.readdirSync(installPath).some(name => name.startsWith('.bsp-offline-')), false)
    assert.equal(progressMarks.at(-1), 1)
  })

  it('skips overwriting existing global steamcmd.exe and preserves existing klei-storage saves', async () => {
    const zipPath = writeZipFixture('upgrade.zip', validWinOfflineEntries({
      'dst-server/version.txt': '999999\n',
      'steamcmd/runtime/steamcmd.exe': 'new-steamcmd-should-not-overwrite',
    }))
    const installPath = path.join(tmpRoot, 'world-existing-save')
    const clusterIniPath = path.join(installPath, 'klei-storage', 'DoNotStarveTogether', 'Cluster_1', 'cluster.ini')
    fs.mkdirSync(path.dirname(clusterIniPath), { recursive: true })
    fs.writeFileSync(clusterIniPath, 'cluster_name = KeepMySave\n', 'utf8')
    fs.writeFileSync(path.join(installPath, 'version.txt'), '111111\n', 'utf8')

    const steamcmdRoot = path.join(tmpRoot, 'steamcmd-existing')
    fs.mkdirSync(path.join(steamcmdRoot, 'runtime'), { recursive: true })
    fs.writeFileSync(path.join(steamcmdRoot, 'runtime', 'steamcmd.exe'), 'existing-steamcmd-keep', 'utf8')

    const result = await installDstFromOfflinePackage({
      packagePath: zipPath,
      installPath,
      appId: '343050',
      steamcmdRoot,
      platform: 'win32',
    })
    assert.equal(result.ok, true, result.error)
    assert.equal(result.steamcmdInstalled, false)
    assert.equal(fs.readFileSync(path.join(installPath, 'version.txt'), 'utf8'), '999999\n')
    assert.equal(fs.readFileSync(clusterIniPath, 'utf8'), 'cluster_name = KeepMySave\n')
    assert.equal(fs.readFileSync(path.join(steamcmdRoot, 'runtime', 'steamcmd.exe'), 'utf8'), 'existing-steamcmd-keep')
  })

  it('supports fallback inspection without offline-manifest.json', async () => {
    const entries = validWinOfflineEntries()
    delete (entries as Record<string, unknown>)['offline-manifest.json']
    const zipPath = writeZipFixture('no-manifest.zip', entries)

    const inspected = await inspectOfflinePackage(zipPath, { appId: '343050', platform: 'win32' })
    assert.equal(inspected.ok, true)
    if (!inspected.ok) return
    assert.equal(inspected.info.hasManifest, false)
    assert.equal(inspected.info.buildId, '27519558')
    assert.equal(inspected.info.gameVersion, '768736')
    assert.equal(inspected.info.binaryPath, 'bin64/dontstarve_dedicated_server_nullrenderer_x64.exe')
  })

  it('rejects invalid archives, traversal paths, klei-storage saves, wrong platform, and missing required files', async () => {
    const notZipPath = path.join(tmpRoot, 'broken.zip')
    fs.writeFileSync(notZipPath, 'not a zip file', 'utf8')
    assert.equal((await inspectOfflinePackage(notZipPath, { platform: 'win32' })).ok, false)

    const traversalZip = writeZipFixture('traversal.zip', validWinOfflineEntries({ '../escape.txt': 'bad' }))
    const traversalRes = await inspectOfflinePackage(traversalZip, { platform: 'win32' })
    assert.equal(traversalRes.ok, false)
    if (!traversalRes.ok) assert.match(traversalRes.error, /非法路径|invalid relative path/i)

    const saveZip = writeZipFixture('contains-save.zip', validWinOfflineEntries({
      'dst-server/klei-storage/DoNotStarveTogether/Cluster_1/cluster.ini': 'bad',
    }))
    const saveRes = await inspectOfflinePackage(saveZip, { platform: 'win32' })
    assert.equal(saveRes.ok, false)
    if (!saveRes.ok) assert.match(saveRes.error, /klei-storage/)

    const linuxZip = writeZipFixture('linux-pkg.zip', {
      'dst-server/bin64/dontstarve_dedicated_server_nullrenderer_x64': 'elf',
      'dst-server/data/scripts_readme.txt': 'data',
      'dst-server/steamapps/appmanifest_343050.acf': SAMPLE_ACF,
    })
    const linuxOnWinRes = await inspectOfflinePackage(linuxZip, { platform: 'win32' })
    assert.equal(linuxOnWinRes.ok, false)
    if (!linuxOnWinRes.ok) assert.match(linuxOnWinRes.error, /Windows/)

    const noAcfEntries = validWinOfflineEntries()
    delete (noAcfEntries as Record<string, unknown>)['dst-server/steamapps/appmanifest_343050.acf']
    const noAcfZip = writeZipFixture('no-acf.zip', noAcfEntries)
    const noAcfRes = await inspectOfflinePackage(noAcfZip, { platform: 'win32' })
    assert.equal(noAcfRes.ok, false)
    if (!noAcfRes.ok) assert.match(noAcfRes.error, /appmanifest_343050\.acf/)

    const noDataEntries = validWinOfflineEntries()
    delete (noDataEntries as Record<string, unknown>)['dst-server/data/scripts_readme.txt']
    const noDataZip = writeZipFixture('no-data.zip', noDataEntries)
    const noDataRes = await inspectOfflinePackage(noDataZip, { platform: 'win32' })
    assert.equal(noDataRes.ok, false)
    if (!noDataRes.ok) assert.match(noDataRes.error, /data/)

    const wrongAppZip = writeZipFixture('wrong-app.zip', validWinOfflineEntries({
      'offline-manifest.json': buildSampleManifest({ appId: '999999' }),
    }))
    const wrongAppRes = await inspectOfflinePackage(wrongAppZip, { platform: 'win32' })
    assert.equal(wrongAppRes.ok, false)
    if (!wrongAppRes.ok) assert.match(wrongAppRes.error, /AppID/)
  })

  it('rejects package stored inside target installPath and reports insufficient disk space', async () => {
    const installPath = path.join(tmpRoot, 'world-self-inside')
    const nestedZip = writeZipFixture('world-self-inside/pkg.zip', validWinOfflineEntries())
    const insideRes = await installDstFromOfflinePackage({
      packagePath: nestedZip,
      installPath,
      appId: '343050',
      platform: 'win32',
    })
    assert.equal(insideRes.ok, false)
    assert.match(insideRes.error ?? '', /不能位于目标实例安装目录内/)

    const diskFail = checkOfflinePackageDiskSpace(
      tmpRoot,
      1024 * 1024 * 1024,
      () => ({ bavail: 100, bsize: 1024 * 1024 }),
    )
    assert.equal(diskFail.ok, false)
    assert.equal(diskFail.requiredBytes, 1024 * 1024 * 1024 + OFFLINE_PACKAGE_DISK_HEADROOM_BYTES)
    assert.match(diskFail.error ?? '', /可用空间不足/)
  })

  it('cleans up staging directory when cancelled via AbortSignal', async () => {
    const zipPath = writeZipFixture('cancel.zip', validWinOfflineEntries())
    const installPath = path.join(tmpRoot, 'world-cancel')
    const controller = new AbortController()
    controller.abort(new Error('user cancelled'))

    await assert.rejects(() => installDstFromOfflinePackage({
      packagePath: zipPath,
      installPath,
      appId: '343050',
      platform: 'win32',
      signal: controller.signal,
    }))
    if (fs.existsSync(installPath)) {
      assert.equal(fs.readdirSync(installPath).some(name => name.startsWith('.bsp-offline-')), false)
    }
  })
})
