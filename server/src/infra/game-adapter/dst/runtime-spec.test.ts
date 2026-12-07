import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { ensureDstClusterConfig, ensureDstServerBinaryExecutable, findDstServerBinary, listDstServerBinaryCandidates } from './cluster-config'
import { buildDstMasterShardContainerSpec, buildDstWorldContainerSpec } from './runtime-spec'
import { WORLD_MANIFEST_FILE } from './world-registry'

const tempDirs: string[] = []

function makeTempInstallDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-runtime-spec-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Windows DST binary probing & runtime-spec path assembly', () => {
  it('prefers bin64 nullrenderer_x64.exe on win32 and preserves Linux order', () => {
    const winCandidates = listDstServerBinaryCandidates('win32')
    assert.deepEqual(winCandidates, [
      { binDir: 'bin64', executable: 'dontstarve_dedicated_server_nullrenderer_x64.exe' },
      { binDir: 'bin', executable: 'dontstarve_dedicated_server_nullrenderer.exe' },
    ])
    const linuxCandidates = listDstServerBinaryCandidates('linux')
    assert.equal(linuxCandidates[0]?.executable, 'dontstarve_dedicated_server_x64')
    assert.equal(linuxCandidates.length, 3)

    const dir = makeTempInstallDir()
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'bin64'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'bin', 'dontstarve_dedicated_server_nullrenderer.exe'), '')
    fs.writeFileSync(path.join(dir, 'bin64', 'dontstarve_dedicated_server_nullrenderer_x64.exe'), '')
    assert.deepEqual(findDstServerBinary(dir, 'win32'), {
      binDir: 'bin64',
      executable: 'dontstarve_dedicated_server_nullrenderer_x64.exe',
    })
    assert.doesNotThrow(() => ensureDstServerBinaryExecutable(dir, 'win32'))
  })

  it('uses path.win32 when containerGameRoot is Windows style and path.posix for Docker /dst', () => {
    const installDir = makeTempInstallDir()
    fs.mkdirSync(path.join(installDir, 'bin64'), { recursive: true })
    fs.writeFileSync(path.join(installDir, 'bin64', 'dontstarve_dedicated_server_nullrenderer_x64.exe'), '')
    fs.writeFileSync(path.join(installDir, 'bin64', 'dontstarve_dedicated_server_x64'), '')

    const winSpec = buildDstMasterShardContainerSpec({
      instanceId: 'win-inst',
      hostInstallPath: installDir,
      image: '',
      containerGameRoot: 'D:\\BubbleSharkData\\instances\\demo',
      clusterInput: { instanceName: 'Demo', gamePort: 10999 },
      platform: 'win32',
    })
    assert.ok(winSpec)
    assert.equal(winSpec.workingDir, 'D:\\BubbleSharkData\\instances\\demo\\bin64')
    assert.equal(
      winSpec.cmd[0],
      'D:\\BubbleSharkData\\instances\\demo\\bin64\\dontstarve_dedicated_server_nullrenderer_x64.exe',
    )
    const storageIdx = winSpec.cmd.indexOf('-persistent_storage_root')
    assert.equal(winSpec.cmd[storageIdx + 1], 'D:\\BubbleSharkData\\instances\\demo\\klei-storage')

    const dockerSpec = buildDstMasterShardContainerSpec({
      instanceId: 'docker-inst',
      hostInstallPath: installDir,
      image: 'ghcr.io/pmat77/bubblesharkpanel:v1.1.0',
      containerGameRoot: '/dst',
      clusterInput: { instanceName: 'Demo', gamePort: 10999 },
      platform: 'linux',
    })
    assert.ok(dockerSpec)
    assert.equal(dockerSpec.workingDir, '/dst/bin64')
    assert.equal(dockerSpec.cmd[0], '/dst/bin64/dontstarve_dedicated_server_x64')
    const dockerStorageIdx = dockerSpec.cmd.indexOf('-persistent_storage_root')
    assert.equal(dockerSpec.cmd[dockerStorageIdx + 1], '/dst/klei-storage')
  })

  it('assembles multi-world spec using win32 paths when containerGameRoot is Windows path', () => {
    const installDir = makeTempInstallDir()
    fs.mkdirSync(path.join(installDir, 'bin64'), { recursive: true })
    fs.writeFileSync(path.join(installDir, 'bin64', 'dontstarve_dedicated_server_nullrenderer_x64.exe'), '')
    ensureDstClusterConfig(installDir, { instanceName: 'MultiDemo', gamePort: 11000 })
    const clusterDir = path.join(installDir, 'klei-storage', 'DoNotStarveTogether', 'Cluster_1')
    fs.writeFileSync(path.join(clusterDir, WORLD_MANIFEST_FILE), JSON.stringify({
      version: 1,
      worlds: [{
        id: 'master',
        directory: 'Master',
        displayName: '主世界',
        kind: 'surface',
        role: 'master',
        enabled: true,
      }],
    }))

    const spec = buildDstWorldContainerSpec({
      instanceId: 'win-multi',
      hostInstallPath: installDir,
      image: '',
      containerGameRoot: 'E:\\Games\\dst-1',
      worldId: 'master',
      platform: 'win32',
    })
    assert.ok(spec)
    assert.equal(spec.workingDir, 'E:\\Games\\dst-1\\bin64')
    assert.equal(spec.cmd[0], 'E:\\Games\\dst-1\\bin64\\dontstarve_dedicated_server_nullrenderer_x64.exe')
  })
})
