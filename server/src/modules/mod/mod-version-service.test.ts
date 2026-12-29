import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolveDstSteamWorkshopModDir } from '../../infra/game-adapter/dst/constants'
import { ensureDstUgcModLayout, resolveDstUgcModDir } from '../../infra/game-adapter/dst/ugc-mod-install'
import {
  closeDatabase,
  createGameInstance,
  initDatabase,
  upsertInstanceMod,
} from '../../shared/db/index'
import {
  buildModRollbackHintOnStartupFailure,
  listModVersionHistory,
  recordGoodBootModVersions,
  rollbackModToVersion,
  setModVersionQuotaForTest,
  snapshotModVersionBeforeReplace,
} from './mod-version-service'

const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle')

let tempRoot = ''
let instanceId = ''
let installPath = ''
const workshopId = '378160973'

function writeModContent(version: string, bodyText: string) {
  const steamDir = resolveDstSteamWorkshopModDir(installPath, workshopId)
  fs.rmSync(steamDir, { recursive: true, force: true })
  fs.mkdirSync(steamDir, { recursive: true })
  fs.writeFileSync(path.join(steamDir, 'modinfo.lua'), `name = "Test Mod"\nversion = "${version}"\n`, 'utf8')
  fs.writeFileSync(path.join(steamDir, 'modmain.lua'), bodyText, 'utf8')
}

describe('模组保留旧版、一键回退与曾成功开服标记 (#35)', () => {
  before(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-mod-ver-'))
    await initDatabase(path.join(tempRoot, 'panel.sqlite'), migrationsFolder)
  })

  after(() => {
    setModVersionQuotaForTest(null)
    closeDatabase()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  beforeEach(async () => {
    setModVersionQuotaForTest(null)
    instanceId = `inst-mv-${randomUUID().slice(0, 8)}`
    installPath = path.join(tempRoot, instanceId)
    const clusterRoot = path.join(installPath, 'klei-storage', 'DoNotStarveTogether', 'Cluster_1')
    fs.mkdirSync(path.join(clusterRoot, 'Master', 'save'), { recursive: true })
    fs.mkdirSync(path.join(clusterRoot, 'Caves', 'save'), { recursive: true })
    fs.writeFileSync(path.join(clusterRoot, 'cluster.ini'), '[SHARD]\nshard_enabled = true\n', 'utf8')
    fs.writeFileSync(path.join(clusterRoot, 'Master', 'server.ini'), '[SHARD]\nis_master = true\n', 'utf8')
    fs.writeFileSync(path.join(clusterRoot, 'Caves', 'server.ini'), '[SHARD]\nis_master = false\n', 'utf8')
    fs.writeFileSync(path.join(clusterRoot, 'Master', 'modoverrides.lua'), 'return { ["workshop-378160973"] = { enabled = true } }\n', 'utf8')
    fs.writeFileSync(path.join(clusterRoot, 'Master', 'save', 'session.meta'), 'SAFE_SAVE_DATA', 'utf8')

    await createGameInstance({
      id: instanceId,
      nodeId: 'local-node',
      name: '模组回退测试服',
      gameCode: '343050',
      status: 'stopped',
      installPath,
    })
    await upsertInstanceMod({
      instanceId,
      workshopId,
      name: '测试模组',
      enabled: true,
      loadOrder: 0,
      version: '1.0.0',
      installStatus: 'ready',
      localUpdatedAt: '2026-12-01T00:00:00.000Z',
    })
  })

  it('更新前留底旧版、标记曾成功开服，一键回退后 Master/Caves 双分片同步还原且不动存档与 modoverrides', async () => {
    // 1) 安装 v1.0.0 并完成落位 + 标记曾成功开服
    writeModContent('1.0.0', '-- v1 good code')
    await ensureDstUgcModLayout(installPath, [workshopId], { refresh: true })
    const marked = await recordGoodBootModVersions(instanceId, installPath)
    assert.equal(marked, 1)

    // 2) 模拟更新覆盖为坏版本 v2.0.0（更新前先留底）
    await snapshotModVersionBeforeReplace({
      instanceId,
      installPath,
      workshopId,
      modVersion: '1.0.0',
      workshopUpdatedAt: '2026-12-01T00:00:00.000Z',
    })
    writeModContent('2.0.0', '-- v2 broken code')
    await ensureDstUgcModLayout(installPath, [workshopId], { refresh: true })

    // 3) 此时启动失败应给出可回退至曾成功开服版本的提示
    const hint = await buildModRollbackHintOnStartupFailure(instanceId, installPath)
    assert.ok(hint)
    assert.match(hint, /测试模组/)
    assert.match(hint, /一键回退/)

    // 4) 查询历史版本并一键回退到 v1.0.0
    const historyBefore = await listModVersionHistory(instanceId, installPath, workshopId)
    assert.ok(historyBefore)
    const v1Record = historyBefore.versions.find(v => v.modVersion === '1.0.0')
    assert.ok(v1Record)
    assert.ok(v1Record.lastGoodBootAt, 'v1.0.0 应带「曾成功开服」标记')
    assert.equal(v1Record.isCurrent, false)

    const rollbackRes = await rollbackModToVersion({
      instanceId,
      installPath,
      workshopId,
      versionId: v1Record.id,
    })
    assert.equal(rollbackRes.ok, true)
    if (rollbackRes.ok) {
      assert.equal(rollbackRes.data.modVersion, '1.0.0')
      assert.equal(rollbackRes.data.restartRequired, true)
      assert.match(rollbackRes.data.clientMismatchTip, /客户端/)
    }

    // 验证 Master 与 Caves 两个分片都已同步还原为 v1.0.0 内容
    const masterMain = fs.readFileSync(path.join(resolveDstUgcModDir(installPath, 'Master', workshopId), 'modmain.lua'), 'utf8')
    const cavesMain = fs.readFileSync(path.join(resolveDstUgcModDir(installPath, 'Caves', workshopId), 'modmain.lua'), 'utf8')
    assert.equal(masterMain, '-- v1 good code')
    assert.equal(cavesMain, '-- v1 good code')

    // 验证存档与 modoverrides.lua 毫发无损
    const clusterRoot = path.join(installPath, 'klei-storage', 'DoNotStarveTogether', 'Cluster_1')
    assert.equal(fs.readFileSync(path.join(clusterRoot, 'Master', 'save', 'session.meta'), 'utf8'), 'SAFE_SAVE_DATA')
    assert.match(fs.readFileSync(path.join(clusterRoot, 'Master', 'modoverrides.lua'), 'utf8'), /workshop-378160973/)
  })

  it('超过单 Mod 版本上限与总容量上限时自动清理最旧版本且不影响当前在用版本', async () => {
    setModVersionQuotaForTest({ maxVersionsPerMod: 3, maxTotalBytes: 10 * 1024 * 1024 })

    for (let i = 1; i <= 5; i++) {
      writeModContent(`1.0.${i}`, `-- version ${i} ${'x'.repeat(64)}`)
      await snapshotModVersionBeforeReplace({
        instanceId,
        installPath,
        workshopId,
        modVersion: `1.0.${i}`,
      })
      // 确保 createdAt 有先后顺序
      await new Promise(resolve => setTimeout(resolve, 15))
    }

    const history = await listModVersionHistory(instanceId, installPath, workshopId)
    assert.ok(history)
    assert.equal(history.versions.length, 3, '单 Mod 最多保留 3 个历史版本')
    assert.equal(history.versions.some(v => v.modVersion === '1.0.5' && v.isCurrent), true, '当前在用版本绝不被淘汰')
    assert.equal(history.versions.some(v => v.modVersion === '1.0.1'), false, '最旧版本应被自动淘汰')
  })
})
