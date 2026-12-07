import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { ensureEmbeddedSteamcmdReady } from './embedded-steamcmd-sync'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-steamcmd-sync-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('embedded-steamcmd-sync', () => {
  it('syncs image steamcmd on first run and skips redundant copies when manifest matches', async () => {
    const root = makeTempDir()
    const imageDir = path.join(root, 'image-steamcmd')
    const steamcmdRoot = path.join(root, 'data-steamcmd')

    fs.mkdirSync(path.join(imageDir, 'package'), { recursive: true })
    fs.mkdirSync(path.join(imageDir, 'linux32'), { recursive: true })
    fs.writeFileSync(path.join(imageDir, 'steamcmd.sh'), '#!/bin/sh\necho ok\n', { mode: 0o644 })
    fs.writeFileSync(path.join(imageDir, 'linux32', 'steamcmd'), 'bin', { mode: 0o644 })
    fs.writeFileSync(path.join(imageDir, 'package', 'steam_cmd_steamrt64.manifest'), 'manifest-v1\n')

    const configuredPath = path.join(steamcmdRoot, 'runtime', 'steamcmd.sh')
    const first = await ensureEmbeddedSteamcmdReady({
      imageSteamcmdDir: imageDir,
      steamcmdRoot,
      configuredSteamcmdPath: configuredPath,
    })
    assert.equal(first.ok, true)
    assert.equal(first.synced, true)
    assert.equal(first.path, configuredPath)
    assert.ok(fs.existsSync(path.join(steamcmdRoot, 'home')))
    fs.accessSync(configuredPath, fs.constants.X_OK)

    const second = await ensureEmbeddedSteamcmdReady({
      imageSteamcmdDir: imageDir,
      steamcmdRoot,
      configuredSteamcmdPath: configuredPath,
    })
    assert.equal(second.ok, true)
    assert.equal(second.synced, false)

    // 模拟镜像升级（manifest 发生变化）触发增量重新同步
    fs.writeFileSync(path.join(imageDir, 'package', 'steam_cmd_steamrt64.manifest'), 'manifest-v2\n')
    const third = await ensureEmbeddedSteamcmdReady({
      imageSteamcmdDir: imageDir,
      steamcmdRoot,
      configuredSteamcmdPath: configuredPath,
    })
    assert.equal(third.ok, true)
    assert.equal(third.synced, true)
  })
})
