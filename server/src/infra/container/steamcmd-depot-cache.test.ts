import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { it } from 'node:test'
import { buildSteamcmdCachedAppUpdateCommand, wrapSteamcmdRuntimeCacheCommand } from './steamcmd-depot-cache'

it('preserves Depot manifests across fresh SteamCMD homes and passes arguments literally', { skip: process.platform === 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-depot-cache-'))
  try {
    const install = path.join(root, 'game with spaces')
    const cache = path.join(install, '.bsp-steamcmd/depotcache')
    const literal = 'password with $dollars `backticks` and "quotes"'
    const run = (home: string, code: string) => {
      const cmd = buildSteamcmdCachedAppUpdateCommand(install, ['-e', code, '--', literal])
      cmd[5] = process.execPath
      const result = spawnSync(cmd[0], cmd.slice(1), { env: { ...process.env, HOME: home }, encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
    }
    const firstHome = path.join(root, 'first-home')
    fs.mkdirSync(path.join(firstHome, 'Steam/depotcache'), { recursive: true })
    fs.writeFileSync(path.join(firstHome, 'Steam/depotcache/image.manifest'), 'preloaded')
    run(firstHome, `require('node:fs').writeFileSync(process.env.HOME + '/Steam/depotcache/343052.manifest', process.argv[1])`)
    assert.equal(fs.readFileSync(path.join(cache, 'image.manifest'), 'utf8'), 'preloaded')
    assert.equal(fs.readFileSync(path.join(cache, '343052.manifest'), 'utf8'), literal)
    const secondHome = path.join(root, 'second-home')
    run(secondHome, `require('node:assert/strict').equal(require('node:fs').readFileSync(process.env.HOME + '/Steam/depotcache/343052.manifest', 'utf8'), process.argv[1])`)
    run(secondHome, '')
    assert.equal(fs.readlinkSync(path.join(secondHome, 'Steam/depotcache')), cache)
  }
  finally { fs.rmSync(root, { recursive: true, force: true }) }
})

it('persists steamcmd runtime, appcache and anonymous config while keeping logs isolated and degrading when unwritable', { skip: process.platform === 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-runtime-cache-'))
  try {
    const cacheMount = path.join(root, 'cache')
    const imageSteamcmd = path.join(root, 'image-steamcmd')
    fs.mkdirSync(path.join(imageSteamcmd, 'package'), { recursive: true })
    fs.mkdirSync(cacheMount, { recursive: true })
    fs.writeFileSync(path.join(imageSteamcmd, 'package/steam_cmd_steamrt64.manifest'), 'v1')
    fs.writeFileSync(path.join(imageSteamcmd, 'steamcmd.sh'), '#!/bin/sh\necho "BIN=$0"\n', { mode: 0o755 })

    const run = (home: string, shareConfig: boolean, innerCmd: string[]) => {
      const cmd = wrapSteamcmdRuntimeCacheCommand(innerCmd, {
        shareConfig,
        imageSteamcmdDir: imageSteamcmd,
        cacheMountPath: cacheMount,
      })
      const result = spawnSync(cmd[0], cmd.slice(1), { env: { ...process.env, HOME: home }, encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      return result.stdout
    }

    const firstHome = path.join(root, 'home-1')
    run(firstHome, true, [
      process.execPath,
      '-e',
      `const fs = require('node:fs'); fs.writeFileSync(process.env.HOME + '/Steam/appcache/appinfo.vdf', 'vdf1'); fs.writeFileSync(process.env.HOME + '/Steam/config/config.vdf', 'anon-cfg'); fs.writeFileSync(process.env.HOME + '/Steam/logs/content_log.txt', 'log-1');`,
    ])
    assert.equal(fs.existsSync(path.join(cacheMount, 'logs')), false)
    assert.equal(fs.readFileSync(path.join(cacheMount, 'appcache/appinfo.vdf'), 'utf8'), 'vdf1')
    assert.equal(fs.readFileSync(path.join(cacheMount, 'config-anon/config.vdf'), 'utf8'), 'anon-cfg')

    // 匿名模式二次容器：保留 appcache 与 config-anon，且 logs 隔离
    const secondHome = path.join(root, 'home-2')
    run(secondHome, true, [
      process.execPath,
      '-e',
      `const fs = require('node:fs'); const assert = require('node:assert/strict'); assert.equal(fs.readFileSync(process.env.HOME + '/Steam/appcache/appinfo.vdf', 'utf8'), 'vdf1'); assert.equal(fs.readFileSync(process.env.HOME + '/Steam/config/config.vdf', 'utf8'), 'anon-cfg'); assert.equal(fs.existsSync(process.env.HOME + '/Steam/logs/content_log.txt'), false);`,
    ])

    // 账号模式：不共用匿名 config-anon，且重定向直接命令到缓存二进制
    const accountHome = path.join(root, 'home-account')
    run(accountHome, false, [
      process.execPath,
      '-e',
      `const fs = require('node:fs'); const assert = require('node:assert/strict'); assert.equal(fs.existsSync(process.env.HOME + '/Steam/config/config.vdf'), false); assert.equal(process.env.BSP_STEAMCMD_BIN, process.argv[1]);`,
      path.join(cacheMount, 'steamcmd/steamcmd.sh'),
    ])

    // 镜像 manifest 指纹变化时自动刷新 cached steamcmd
    fs.writeFileSync(path.join(imageSteamcmd, 'package/steam_cmd_steamrt64.manifest'), 'v2-newer')
    fs.writeFileSync(path.join(cacheMount, 'steamcmd/stale.marker'), 'old')
    const outAfterUpgrade = run(path.join(root, 'home-3'), true, [`${imageSteamcmd}/steamcmd.sh`])
    assert.match(outAfterUpgrade, new RegExp(`BIN=${cacheMount.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/steamcmd/steamcmd\\.sh`))
    assert.equal(fs.existsSync(path.join(cacheMount, 'steamcmd/stale.marker')), false)

    // 缓存目录不存在时静默降级直连执行，不阻塞任务
    const fallbackOut = wrapSteamcmdRuntimeCacheCommand([process.execPath, '-e', 'console.log("fallback-ok")'], {
      shareConfig: true,
      imageSteamcmdDir: imageSteamcmd,
      cacheMountPath: path.join(root, 'missing-cache'),
    })
    const fallbackResult = spawnSync(fallbackOut[0], fallbackOut.slice(1), { encoding: 'utf8' })
    assert.equal(fallbackResult.status, 0, fallbackResult.stderr)
    assert.match(fallbackResult.stdout, /fallback-ok/)
  }
  finally { fs.rmSync(root, { recursive: true, force: true }) }
})
