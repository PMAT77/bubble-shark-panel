import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { buildDstLaunchArgs, ensureDstClusterConfig, repairCaveWorldgenOverrides } from './cluster-config'
import { resolveClusterRoot } from './shard-layout'

describe('buildDstLaunchArgs', () => {
  it('skips the server mod update pass', () => {
    /**
     * 面板已经用 SteamCMD 下载并落位 Mod，DST 不该再联网核对一遍：
     * 少了这个参数，Mod 一多就会把 CPU、带宽与磁盘占满，小机器陷入
     * 「启动 → 超时 → 崩溃 → 重启」的循环，玩家始终连不上。
     */
    assert.ok(buildDstLaunchArgs('/srv/bsp/instance-1').includes('-skip_update_server_mods'))
  })

  it('points the shard at its cluster and opens the console', () => {
    assert.deepEqual(buildDstLaunchArgs('/srv/bsp/instance-1', 'Caves'), [
      '-persistent_storage_root',
      '/srv/bsp/instance-1',
      '-conf_dir',
      'DoNotStarveTogether',
      '-cluster',
      'Cluster_1',
      '-shard',
      'Caves',
      '-console',
      '-skip_update_server_mods',
    ])
  })

  it('defaults to the master shard', () => {
    const args = buildDstLaunchArgs('/srv/bsp/instance-1')
    const shardIndex = args.indexOf('-shard')
    assert.equal(args[shardIndex + 1], 'Master')
  })
})

describe('repairCaveWorldgenOverrides', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  function makeInstall(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-cave-repair-'))
    tempDirs.push(dir)
    return dir
  }

  it('removes surface-only entries from cave configs and keeps every other byte', () => {
    const installPath = makeInstall()
    ensureDstClusterConfig(installPath, { gamePort: 10999 })
    const clusterRoot = resolveClusterRoot(installPath)
    const cavesRoot = path.join(clusterRoot, 'Caves')
    fs.mkdirSync(cavesRoot, { recursive: true })
    const cavePath = path.join(cavesRoot, 'worldgenoverride.lua')
    fs.writeFileSync(cavePath, [
      'return {',
      '  override_enabled = true,',
      '  preset = "DST_CAVE",',
      '  overrides = {',
      '    acidrain_enabled="none",',
      '    earthquakes="rare",',
      '    start_location="default",',
      '    task_set="default",',
      '  },',
      '}',
      '',
    ].join('\n'), 'utf8')
    const masterPath = path.join(clusterRoot, 'Master', 'worldgenoverride.lua')
    const masterContent = 'return {\n  override_enabled = true,\n  preset = "SURVIVAL_TOGETHER",\n  overrides = {\n    start_location="default",\n    task_set="default",\n  },\n}\n'
    fs.writeFileSync(masterPath, masterContent, 'utf8')

    assert.equal(repairCaveWorldgenOverrides(installPath), 1)
    assert.equal(fs.readFileSync(cavePath, 'utf8'), [
      'return {',
      '  override_enabled = true,',
      '  preset = "DST_CAVE",',
      '  overrides = {',
      '    acidrain_enabled="none",',
      '    earthquakes="rare",',
      '  },',
      '}',
      '',
    ].join('\n'))
    assert.equal(fs.readFileSync(masterPath, 'utf8'), masterContent)
    assert.equal(
      fs.readdirSync(cavesRoot).filter(name => name.startsWith('worldgenoverride.lua.bak.')).length,
      1,
    )
    assert.equal(repairCaveWorldgenOverrides(installPath), 0)
  })

  it('leaves cave configs alone when they already use cave values', () => {
    const installPath = makeInstall()
    ensureDstClusterConfig(installPath, { gamePort: 10999 })
    const cavePath = path.join(resolveClusterRoot(installPath), 'Caves', 'worldgenoverride.lua')
    fs.mkdirSync(path.dirname(cavePath), { recursive: true })
    const content = 'return {\n  override_enabled = true,\n  preset = "DST_CAVE",\n  overrides = {\n    start_location="caves",\n    task_set="cave_default",\n  },\n}\n'
    fs.writeFileSync(cavePath, content, 'utf8')
    assert.equal(repairCaveWorldgenOverrides(installPath), 0)
    assert.equal(fs.readFileSync(cavePath, 'utf8'), content)
  })
})
