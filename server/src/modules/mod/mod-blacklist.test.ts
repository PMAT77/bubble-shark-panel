import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { after, before, describe, it, mock } from 'node:test'
import { zipSync, strToU8 } from 'fflate'
import Fastify from 'fastify'
import { ErrorCode } from '../../../../shared/constants/error-code'
import { getContainerRuntime } from '../../infra/container'
import { DST_APP_ID, resolveDstSteamWorkshopModDir } from '../../infra/game-adapter/dst/constants'
import { parseModOverridesEntries } from '../../infra/game-adapter/dst/mod-config'
import { writeModDependencyMap } from '../../infra/game-adapter/dst/mod-service'
import { resolveDstUgcModDir } from '../../infra/game-adapter/dst/ugc-mod-install'
import { BSP_WORLD_SEED_MOD_ID } from '../../infra/game-adapter/dst/world-seed'
import {
  addUserInstanceGrants,
  closeDatabase,
  createGameInstance,
  createUserRecord,
  findUserByAccount,
  getGameInstanceById,
  getInstanceModByWorkshopId,
  initDatabase,
  listInstanceMods,
  replaceUserPermissions,
  upsertInstanceMod,
} from '../../shared/db/index'
import { hashPassword } from '../../shared/db/connection'
import { registerAuthModule } from '../auth/index'
import { importSaveToInstance } from '../backup/import-service'
import { registerModModule } from './index'
import { buildBackfillPlan } from './mod-download-planner'
import { ModBlacklistedError, getBlacklistedWorkshopEntry } from './mod-blacklist-service'
import { syncInstanceModFilesFromDbUnlocked } from './mod-file-sync-service'
import { commitLocalMods, inspectLocalMod } from './mod-import-service'

interface ApiEnvelope<T = unknown> {
  status: 0 | 1
  error: string
  code: string
  data: T
}

function parseEnvelope<T>(raw: string): ApiEnvelope<T> {
  return JSON.parse(raw) as ApiEnvelope<T>
}

function buildZip(entries: Record<string, string>): Buffer {
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, strToU8(v)]))))
}

function createFakeSteamWorkshopModFiles(installPath: string, workshopId: string, name: string): void {
  const dir = resolveDstSteamWorkshopModDir(installPath, workshopId)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'modinfo.lua'), `name = "${name}"\nversion = "1.0"\n`, 'utf8')
  fs.writeFileSync(path.join(dir, 'modmain.lua'), '-- fixture\n', 'utf8')
}

describe('global mod blacklist', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-mod-blacklist-'))
  const dbPath = path.join(root, 'panel.sqlite')
  const stoppedInstall = path.join(root, 'inst-stopped')
  const runningInstall = path.join(root, 'inst-running')
  const stoppedId = 'inst-stopped'
  const runningId = 'inst-running'
  const app = Fastify({ logger: false })

  let adminToken = ''
  let modReaderToken = ''
  let settingsReaderToken = ''
  const prevUnitTest = process.env.BSP_UNIT_TEST
  const prevWarmCache = process.env.BSP_STEAM_WORKSHOP_WARM_CACHE

  before(async () => {
    process.env.BSP_UNIT_TEST = '1'
    process.env.BSP_STEAM_WORKSHOP_WARM_CACHE = '0'
    mock.method(getContainerRuntime(), 'findByName', async () => undefined)
    process.env.BSP_MOD_IMPORT_ROOT = path.join(root, 'mod-imports')
    process.env.BSP_BACKUPS_ROOT = path.join(root, 'backups')

    for (const installPath of [stoppedInstall, runningInstall]) {
      fs.mkdirSync(path.join(installPath, 'klei-storage', 'DoNotStarveTogether', 'Cluster_1', 'Master'), { recursive: true })
      fs.mkdirSync(path.join(installPath, 'klei-storage', 'DoNotStarveTogether', 'Cluster_1', 'Caves'), { recursive: true })
    }

    await initDatabase(dbPath, path.resolve('server/drizzle'), {
      adminUsername: 'superadmin',
      adminPassword: 'Password123!',
      seedDevelopmentUsers: false,
    })

    await createGameInstance({
      id: stoppedId,
      nodeId: 'local-node',
      name: 'Stopped Room',
      gameCode: DST_APP_ID,
      status: 'stopped',
      installPath: stoppedInstall,
    })
    await createGameInstance({
      id: runningId,
      nodeId: 'local-node',
      name: 'Running Room',
      gameCode: DST_APP_ID,
      status: 'running',
      installPath: runningInstall,
    })

    const admin = await findUserByAccount('superadmin')
    assert.ok(admin)
    await addUserInstanceGrants(admin.id, [stoppedId, runningId], null)

    const modReaderId = randomUUID()
    await createUserRecord({
      id: modReaderId,
      account: 'mod-reader',
      passwordHash: hashPassword('Password123!'),
      email: '',
      avatar: '',
      status: 1,
      mustChangePassword: false,
    })
    await replaceUserPermissions(modReaderId, ['mod:read'])
    await addUserInstanceGrants(modReaderId, [stoppedId], null)

    const settingsReaderId = randomUUID()
    await createUserRecord({
      id: settingsReaderId,
      account: 'settings-reader',
      passwordHash: hashPassword('Password123!'),
      email: '',
      avatar: '',
      status: 1,
      mustChangePassword: false,
    })
    await replaceUserPermissions(settingsReaderId, ['settings:read'])

    registerAuthModule(app)
    registerModModule(app)
    await app.ready()

    const loginAs = async (account: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/app/account/login',
        payload: { account, password: 'Password123!' },
      })
      const parsed = parseEnvelope<{ token: string }>(res.body)
      assert.equal(parsed.error, '')
      return parsed.data.token
    }

    adminToken = await loginAs('superadmin')
    modReaderToken = await loginAs('mod-reader')
    settingsReaderToken = await loginAs('settings-reader')
  })

  after(async () => {
    mock.restoreAll()
    await app.close()
    closeDatabase()
    if (prevUnitTest === undefined) {
      delete process.env.BSP_UNIT_TEST
    }
    else {
      process.env.BSP_UNIT_TEST = prevUnitTest
    }
    if (prevWarmCache === undefined) {
      delete process.env.BSP_STEAM_WORKSHOP_WARM_CACHE
    }
    else {
      process.env.BSP_STEAM_WORKSHOP_WARM_CACHE = prevWarmCache
    }
    delete process.env.BSP_MOD_IMPORT_ROOT
    delete process.env.BSP_BACKUPS_ROOT
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('enforces read/write permissions on blacklist endpoints and blocks reserved IDs', async () => {
    const unauth = parseEnvelope(
      (await app.inject({ method: 'GET', url: '/app/mod-blacklist' })).body,
    )
    assert.equal(unauth.code, ErrorCode.UNAUTHORIZED)

    for (const readerToken of [modReaderToken, settingsReaderToken]) {
      const getRes = parseEnvelope<{ items: unknown[] }>(
        (await app.inject({
          method: 'GET',
          url: '/app/mod-blacklist',
          headers: { token: readerToken },
        })).body,
      )
      assert.equal(getRes.error, '')
      assert.deepEqual(getRes.data.items, [])

      const postForbidden = parseEnvelope(
        (await app.inject({
          method: 'POST',
          url: '/app/mod-blacklist',
          headers: { token: readerToken },
          payload: { workshopId: '111111', reason: 'test' },
        })).body,
      )
      assert.equal(postForbidden.code, ErrorCode.FORBIDDEN)

      const delForbidden = parseEnvelope(
        (await app.inject({
          method: 'DELETE',
          url: '/app/mod-blacklist/111111',
          headers: { token: readerToken },
        })).body,
      )
      assert.equal(delForbidden.code, ErrorCode.FORBIDDEN)
    }

    const reservedRes = parseEnvelope(
      (await app.inject({
        method: 'POST',
        url: '/app/mod-blacklist',
        headers: { token: adminToken },
        payload: { workshopId: BSP_WORLD_SEED_MOD_ID, reason: 'should fail' },
      })).body,
    )
    assert.notEqual(reservedRes.error, '')
  })

  it('auto-disables blacklisted mods across instances without stopping running servers and supports CRUD', async () => {
    const targetId = '351325790'
    createFakeSteamWorkshopModFiles(stoppedInstall, targetId, 'Risky Mod')
    createFakeSteamWorkshopModFiles(runningInstall, targetId, 'Risky Mod')

    await upsertInstanceMod({
      instanceId: stoppedId,
      workshopId: targetId,
      name: 'Risky Mod',
      enabled: true,
      loadOrder: 0,
      installStatus: 'ready',
    })
    await upsertInstanceMod({
      instanceId: runningId,
      workshopId: targetId,
      name: 'Risky Mod',
      enabled: true,
      loadOrder: 0,
      installStatus: 'ready',
    })

    const addRes = parseEnvelope<{
      entry: { workshopId: string, modName: string | null, reason: string }
      affectedInstances: Array<{ instanceId: string, running: boolean, wasEnabled: boolean, disabled: boolean }>
    }>(
      (await app.inject({
        method: 'POST',
        url: '/app/mod-blacklist',
        headers: { token: adminToken },
        payload: { workshopId: targetId, reason: '导致服务器崩溃' },
      })).body,
    )

    assert.equal(addRes.error, '', addRes.error)
    assert.equal(addRes.data.entry.workshopId, targetId)
    assert.equal(addRes.data.entry.modName, 'Risky Mod')
    assert.equal(addRes.data.entry.reason, '导致服务器崩溃')
    assert.equal(addRes.data.affectedInstances.length, 2)

    const runningAffected = addRes.data.affectedInstances.find(item => item.instanceId === runningId)
    assert.equal(runningAffected?.running, true)
    assert.equal(runningAffected?.wasEnabled, true)
    assert.equal(runningAffected?.disabled, true)

    assert.equal((await getInstanceModByWorkshopId(stoppedId, targetId))?.enabled, false)
    assert.equal((await getInstanceModByWorkshopId(runningId, targetId))?.enabled, false)
    assert.equal((await getGameInstanceById(runningId))?.status, 'running')

    const overrides = parseModOverridesEntries(
      path.join(stoppedInstall, 'klei-storage', 'DoNotStarveTogether', 'Cluster_1', 'Master', 'modoverrides.lua'),
      { strict: true },
    )
    assert.equal(overrides.find(item => item.workshopId === targetId)?.enabled, false)

    const updateRes = parseEnvelope<{ reason: string }>(
      (await app.inject({
        method: 'PUT',
        url: `/app/mod-blacklist/${targetId}`,
        headers: { token: adminToken },
        payload: { reason: '更新为兼容冲突原因' },
      })).body,
    )
    assert.equal(updateRes.error, '')
    assert.equal(updateRes.data.reason, '更新为兼容冲突原因')

    const batchRes = parseEnvelope<{ entries: Array<{ workshopId: string }> }>(
      (await app.inject({
        method: 'POST',
        url: '/app/mod-blacklist/batch',
        headers: { token: adminToken },
        payload: {
          entries: [
            { workshopId: '222222', modName: 'Bad Mod A' },
            { workshopId: '222222', modName: 'Bad Mod A Dup' },
            { workshopId: '333333' },
          ],
          reason: '批量恶意清理',
          disableExisting: false,
        },
      })).body,
    )
    assert.equal(batchRes.error, '')
    assert.equal(batchRes.data.entries.length, 2)

    const delRes = parseEnvelope<{ deleted: boolean }>(
      (await app.inject({
        method: 'DELETE',
        url: '/app/mod-blacklist/333333',
        headers: { token: adminToken },
      })).body,
    )
    assert.equal(delRes.error, '')
    assert.equal(delRes.data.deleted, true)
    assert.equal(await getBlacklistedWorkshopEntry('333333'), undefined)
  })

  it('blocks enable, install, dependency-install, batch-update, local import, backfill and disk sync', async () => {
    const blockedId = '351325790'
    const depBlockedId = '222222'
    const cleanId = '444444'

    await upsertInstanceMod({
      instanceId: stoppedId,
      workshopId: cleanId,
      name: 'Clean Mod',
      enabled: true,
      loadOrder: 1,
      installStatus: 'ready',
    })

    // 1. PUT enable
    const enableRes = parseEnvelope(
      (await app.inject({
        method: 'PUT',
        url: `/app/instances/${stoppedId}/mods/${blockedId}`,
        headers: { token: adminToken },
        payload: { enabled: true },
      })).body,
    )
    assert.equal(enableRes.code, ErrorCode.MOD_BLACKLISTED)
    assert.match(enableRes.error, /全局禁用/)

    // Disabling stays allowed
    const disableRes = parseEnvelope(
      (await app.inject({
        method: 'PUT',
        url: `/app/instances/${stoppedId}/mods/${blockedId}`,
        headers: { token: adminToken },
        payload: { enabled: false },
      })).body,
    )
    assert.equal(disableRes.error, '')

    // 2. GET instance mods list includes blacklisted flag
    const listRes = parseEnvelope<{ mods: Array<{ workshopId: string, blacklisted?: boolean, blacklistReason?: string | null }> }>(
      (await app.inject({
        method: 'GET',
        url: `/app/instances/${stoppedId}/mods`,
        headers: { token: adminToken },
      })).body,
    )
    assert.equal(listRes.error, '')
    const blockedItem = listRes.data.mods.find(item => item.workshopId === blockedId)
    assert.equal(blockedItem?.blacklisted, true)
    assert.equal(blockedItem?.blacklistReason, '更新为兼容冲突原因')

    // 3. POST install (direct blacklisted id)
    const installDirect = parseEnvelope(
      (await app.inject({
        method: 'POST',
        url: `/app/instances/${stoppedId}/mods/install`,
        headers: { token: adminToken },
        payload: { workshopId: blockedId },
      })).body,
    )
    assert.equal(installDirect.code, ErrorCode.MOD_BLACKLISTED)

    // 4. POST install (clean main + blacklisted dependency)
    const installWithBlockedDep = parseEnvelope(
      (await app.inject({
        method: 'POST',
        url: `/app/instances/${stoppedId}/mods/install`,
        headers: { token: adminToken },
        payload: { workshopId: '555555', dependencyIds: [depBlockedId] },
      })).body,
    )
    assert.equal(installWithBlockedDep.code, ErrorCode.MOD_BLACKLISTED)
    assert.match(installWithBlockedDep.error, /前置依赖/)

    // 5. POST batch-update
    const batchUpdateRes = parseEnvelope(
      (await app.inject({
        method: 'POST',
        url: `/app/instances/${stoppedId}/mods/batch-update`,
        headers: { token: adminToken },
        payload: { workshopIds: [cleanId, blockedId] },
      })).body,
    )
    assert.equal(batchUpdateRes.code, ErrorCode.MOD_BLACKLISTED)

    // 6. Local import inspect + commit
    const archive = buildZip({
      'modinfo.lua': 'name = "Blocked Zip Mod"\nversion = "1.0"\n',
      'modmain.lua': '-- bad\n',
    })
    const preview = await inspectLocalMod(Readable.from([archive]), stoppedId, 'admin', `${blockedId}.zip`)
    assert.ok(preview.blacklistedWorkshopIds)
    assert.equal(preview.blacklistedWorkshopIds?.[blockedId], '更新为兼容冲突原因')

    await assert.rejects(
      commitLocalMods({ importId: preview.importId, workshopId: blockedId, overwrite: true }, stoppedId, 'admin', stoppedInstall),
      error => error instanceof ModBlacklistedError,
    )

    // 7. Dependency backfill planner skips blacklisted dependencies
    writeModDependencyMap(stoppedInstall, { [cleanId]: [depBlockedId] }, false)
    const modsBeforePlan = await listInstanceMods(stoppedId)
    const plan = await buildBackfillPlan({
      instanceId: stoppedId,
      installPath: stoppedInstall,
      mods: modsBeforePlan,
      now: Date.now(),
      persistDependencies: true,
    })
    assert.equal(plan.eligibleIds.includes(depBlockedId), false)
    assert.equal(await getInstanceModByWorkshopId(stoppedId, depBlockedId), undefined)
    assert.ok(plan.warnings.some(msg => msg.includes(depBlockedId) && msg.includes('全局禁用')))

    // 8. Disk-sync defense-in-depth forces enabled=false & removes UGC layout
    await upsertInstanceMod({
      instanceId: stoppedId,
      workshopId: blockedId,
      name: 'Risky Mod',
      enabled: true,
      loadOrder: 0,
      installStatus: 'ready',
    })
    await syncInstanceModFilesFromDbUnlocked(stoppedId, stoppedInstall)
    const afterSyncOverrides = parseModOverridesEntries(
      path.join(stoppedInstall, 'klei-storage', 'DoNotStarveTogether', 'Cluster_1', 'Master', 'modoverrides.lua'),
      { strict: true },
    )
    assert.equal(afterSyncOverrides.find(item => item.workshopId === blockedId)?.enabled, false)
    assert.equal(fs.existsSync(resolveDstUgcModDir(stoppedInstall, 'Master', blockedId)), false)
  })

  it('forces blacklisted mods disabled during save import and emits warning', async () => {
    const blockedId = '351325790'
    const cleanId = '777777'
    const saveImportInstId = 'inst-save-import'
    const saveImportInstall = path.join(root, 'inst-save-import')
    fs.mkdirSync(path.join(saveImportInstall, 'bin64'), { recursive: true })
    fs.writeFileSync(path.join(saveImportInstall, 'bin64', 'dontstarve_dedicated_server_nullrenderer_x64'), 'binary')
    fs.mkdirSync(path.join(saveImportInstall, 'steamapps'), { recursive: true })
    fs.writeFileSync(path.join(saveImportInstall, 'steamapps', 'appmanifest_343050.acf'), '"buildid" "25540104"\n')
    fs.writeFileSync(path.join(saveImportInstall, 'version.txt'), '747465\n')
    fs.mkdirSync(path.join(saveImportInstall, 'klei-storage', 'DoNotStarveTogether', 'Cluster_1', 'Master'), { recursive: true })
    fs.mkdirSync(path.join(saveImportInstall, 'klei-storage', 'DoNotStarveTogether', 'Cluster_1', 'Caves'), { recursive: true })

    await createGameInstance({
      id: saveImportInstId,
      nodeId: 'local-node',
      name: 'Save Import Room',
      gameCode: DST_APP_ID,
      status: 'stopped',
      installPath: saveImportInstall,
    })

    createFakeSteamWorkshopModFiles(saveImportInstall, blockedId, 'Risky Mod')

    const sourceCluster = path.join(root, 'source-cluster')
    fs.mkdirSync(path.join(sourceCluster, 'Master', 'save', 'session', 'KleiSession'), { recursive: true })
    fs.mkdirSync(path.join(sourceCluster, 'Caves', 'save', 'session'), { recursive: true })
    fs.writeFileSync(path.join(sourceCluster, 'Master', 'save', 'session', 'KleiSession', 'world.txt'), 'save-data', 'utf8')
    fs.writeFileSync(
      path.join(sourceCluster, 'cluster.ini'),
      [
        '[GAMEPLAY]',
        'game_mode = survival',
        'max_players = 6',
        '',
        '[NETWORK]',
        'cluster_name = Import Room',
        '',
        '[SHARD]',
        'shard_enabled = true',
        'bind_ip = 127.0.0.1',
        'master_ip = 127.0.0.1',
        'master_port = 10888',
        'cluster_key = testkey',
        '',
      ].join('\n'),
      'utf8',
    )
    fs.writeFileSync(path.join(sourceCluster, 'Master', 'server.ini'), '[SHARD]\nis_master = true\nname = Master\n\n[NETWORK]\nserver_port = 11001\n', 'utf8')
    fs.writeFileSync(path.join(sourceCluster, 'Caves', 'server.ini'), '[SHARD]\nis_master = false\nname = Caves\n\n[NETWORK]\nserver_port = 11002\n', 'utf8')
    fs.writeFileSync(
      path.join(sourceCluster, 'Master', 'modoverrides.lua'),
      [
        'return {',
        `  ["workshop-${blockedId}"]={ configuration_options={  }, enabled=true },`,
        `  ["workshop-${cleanId}"]={ configuration_options={  }, enabled=true },`,
        '}',
      ].join('\n'),
      'utf8',
    )

    const imported = await importSaveToInstance({
      instanceId: saveImportInstId,
      sourceClusterPath: sourceCluster,
      createdBy: 'superadmin',
    })
    assert.equal(imported.ok, true, imported.message)
    assert.ok(imported.result?.warnings.some(msg => msg.includes(blockedId) && msg.includes('黑名单')))

    assert.equal((await getInstanceModByWorkshopId(saveImportInstId, blockedId))?.enabled, false)
    assert.equal((await getInstanceModByWorkshopId(saveImportInstId, cleanId))?.enabled, true)

    const importedOverrides = parseModOverridesEntries(
      path.join(saveImportInstall, 'klei-storage', 'DoNotStarveTogether', 'Cluster_1', 'Master', 'modoverrides.lua'),
      { strict: true },
    )
    assert.equal(importedOverrides.find(item => item.workshopId === blockedId)?.enabled, false)
  })
})
