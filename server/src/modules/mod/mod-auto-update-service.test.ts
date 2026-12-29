import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import {
  closeDatabase,
  createGameInstance,
  getGameInstanceById,
  initDatabase,
  updateInstanceModByWorkshopId,
  upsertInstanceMod,
} from '../../shared/db/index'
import { subscribePanelEvent, type PanelEvent } from '../notify/events'
import {
  buildCountdownMilestones,
  resetModAutoUpdateForTest,
  resolveModAutoUpdateState,
  runInstanceModAutoUpdate,
  saveModAutoUpdateConfig,
  setModAutoUpdateHooksForTest,
} from './mod-auto-update-service'

const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle')

let tempRoot = ''
let app: FastifyInstance
let instanceId = ''
let fakeNow = Date.parse('2026-12-29T12:00:00.000Z')
let sleepDurations: number[] = []
let announcements: string[] = []
let backupCalls = 0
let restartCalls = 0
let downloadedIds: string[] = []
let emittedEvents: PanelEvent[] = []
let unsubscribeEvents: (() => void) | null = null

describe('模组无人自动更新与版本钉版 (#33)', () => {
  before(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-mod-autoupd-'))
    await initDatabase(path.join(tempRoot, 'panel.sqlite'), migrationsFolder)
    app = Fastify({ logger: false })
    await app.ready()
    unsubscribeEvents = subscribePanelEvent((event) => {
      emittedEvents.push(event)
    })
  })

  after(async () => {
    unsubscribeEvents?.()
    resetModAutoUpdateForTest()
    await app.close()
    closeDatabase()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  beforeEach(async () => {
    resetModAutoUpdateForTest()
    fakeNow = Date.parse('2026-12-29T12:00:00.000Z')
    sleepDurations = []
    announcements = []
    backupCalls = 0
    restartCalls = 0
    downloadedIds = []
    emittedEvents = []

    instanceId = `inst-mod-${randomUUID().slice(0, 8)}`
    const installPath = path.join(tempRoot, instanceId)
    fs.mkdirSync(installPath, { recursive: true })
    await createGameInstance({
      id: instanceId,
      nodeId: 'local-node',
      name: '小服测试',
      gameCode: '343050',
      status: 'running',
      installPath,
    })
    await upsertInstanceMod({
      instanceId,
      workshopId: '111111111',
      name: '正常更新模组',
      enabled: true,
      loadOrder: 0,
      installStatus: 'ready',
      localUpdatedAt: '2026-12-01T00:00:00.000Z',
      remoteUpdatedAt: '2026-12-28T00:00:00.000Z',
      pinned: false,
    })
    await upsertInstanceMod({
      instanceId,
      workshopId: '222222222',
      name: '钉版锁定模组',
      enabled: true,
      loadOrder: 1,
      installStatus: 'ready',
      localUpdatedAt: '2026-12-01T00:00:00.000Z',
      remoteUpdatedAt: '2026-12-28T00:00:00.000Z',
      pinned: true,
    })
  })

  it('模组出新版且确认无人在线：跳过钉版、宽限二次复核、热备并自动重启生效', async () => {
    await saveModAutoUpdateConfig(instanceId, {
      enabled: true,
      emptyGraceSeconds: 60,
      backupBeforeRestart: true,
    })

    let probeCount = 0
    setModAutoUpdateHooksForTest({
      now: () => fakeNow,
      sleep: async (ms) => {
        sleepDurations.push(ms)
        fakeNow += ms
      },
      checkUpdates: async () => ({ upstreamOk: true, message: null }),
      downloadMods: async ({ mods }) => {
        downloadedIds = mods.map(m => m.workshopId)
        for (const m of mods) {
          await updateInstanceModByWorkshopId(instanceId, m.workshopId, {
            localUpdatedAt: '2026-12-28T00:00:00.000Z',
          })
        }
        return { succeeded: downloadedIds, failed: [] }
      },
      probeRoster: async () => {
        probeCount += 1
        return { ok: true, running: true, partial: false, onlinePlayerCount: 0 }
      },
      backup: async () => {
        backupCalls += 1
        return { ok: true }
      },
      restart: async () => {
        restartCalls += 1
        return { ok: true }
      },
    })

    const result = await runInstanceModAutoUpdate(app, instanceId, { trigger: 'scheduled', forceCheck: true })
    assert.equal(result.outcome, 'restarted')
    assert.deepEqual(downloadedIds, ['111111111'])
    assert.deepEqual(result.skippedPinnedIds, ['222222222'])
    assert.equal(probeCount, 2, '无人时必须经过宽限期后二次复核')
    assert.deepEqual(sleepDurations, [60_000])
    assert.equal(backupCalls, 1)
    assert.equal(restartCalls, 1)
  })

  it('有人在线或探测 partial 无法确认无人时绝不重启、不踢人，玩家下线后自动执行', async () => {
    await saveModAutoUpdateConfig(instanceId, {
      enabled: true,
      emptyGraceSeconds: 30,
      maxWaitMinutes: 0,
      backupBeforeRestart: false,
    })

    let rosterMode: 'partial' | 'occupied' | 'empty' = 'partial'
    setModAutoUpdateHooksForTest({
      now: () => fakeNow,
      sleep: async (ms) => {
        sleepDurations.push(ms)
        fakeNow += ms
      },
      checkUpdates: async () => ({ upstreamOk: true, message: null }),
      downloadMods: async ({ mods }) => {
        const ids = mods.map(m => m.workshopId)
        for (const id of ids) {
          await updateInstanceModByWorkshopId(instanceId, id, { localUpdatedAt: '2026-12-28T00:00:00.000Z' })
        }
        return { succeeded: ids, failed: [] }
      },
      probeRoster: async () => {
        if (rosterMode === 'partial') {
          return { ok: true, running: true, partial: true, onlinePlayerCount: 0 }
        }
        if (rosterMode === 'occupied') {
          return { ok: true, running: true, partial: false, onlinePlayerCount: 2 }
        }
        return { ok: true, running: true, partial: false, onlinePlayerCount: 0 }
      },
      restart: async () => {
        restartCalls += 1
        return { ok: true }
      },
    })

    // 1) partial 无法确认无人 → 按有人暂缓
    const r1 = await runInstanceModAutoUpdate(app, instanceId, { trigger: 'scheduled', forceCheck: true })
    assert.equal(r1.outcome, 'deferred')
    assert.match(r1.message, /无法确认在线玩家/)
    assert.equal(restartCalls, 0)

    // 2) 明确 2 人在线 → 暂缓且保留待生效列表
    rosterMode = 'occupied'
    const r2 = await runInstanceModAutoUpdate(app, instanceId, { trigger: 'scheduled', forceCheck: false })
    assert.equal(r2.outcome, 'deferred')
    assert.match(r2.message, /2 名在线玩家/)
    assert.equal(restartCalls, 0)

    // 3) 玩家全部下线 → 宽限复核后自动重启生效
    rosterMode = 'empty'
    const r3 = await runInstanceModAutoUpdate(app, instanceId, { trigger: 'scheduled', forceCheck: false })
    assert.equal(r3.outcome, 'restarted')
    assert.equal(restartCalls, 1)
  })

  it('有人在线达到最长等待上限后发送游戏内公告倒计时再重启', async () => {
    assert.deepEqual(buildCountdownMilestones(60), [60, 30, 10])
    await saveModAutoUpdateConfig(instanceId, {
      enabled: true,
      maxWaitMinutes: 30,
      announceCountdownSeconds: 60,
      backupBeforeRestart: false,
    })

    setModAutoUpdateHooksForTest({
      now: () => fakeNow,
      sleep: async (ms) => {
        sleepDurations.push(ms)
        fakeNow += ms
      },
      checkUpdates: async () => ({ upstreamOk: true, message: null }),
      downloadMods: async ({ mods }) => {
        const ids = mods.map(m => m.workshopId)
        for (const id of ids) {
          await updateInstanceModByWorkshopId(instanceId, id, { localUpdatedAt: '2026-12-28T00:00:00.000Z' })
        }
        return { succeeded: ids, failed: [] }
      },
      probeRoster: async () => ({ ok: true, running: true, partial: false, onlinePlayerCount: 1 }),
      announce: async (_id, text) => {
        announcements.push(text)
        return { ok: true }
      },
      restart: async () => {
        restartCalls += 1
        return { ok: true }
      },
    })

    // 首次有人 → 暂缓并记下 firstDeferredAt
    const first = await runInstanceModAutoUpdate(app, instanceId, { trigger: 'scheduled', forceCheck: true })
    assert.equal(first.outcome, 'deferred')
    assert.equal(announcements.length, 0)

    // 31 分钟后仍有人 → 触发 60s / 30s / 10s 公告倒计时并重启
    fakeNow += 31 * 60_000
    const second = await runInstanceModAutoUpdate(app, instanceId, { trigger: 'scheduled', forceCheck: false })
    assert.equal(second.outcome, 'restarted')
    assert.equal(announcements.length, 3)
    assert.match(announcements[0]!, /60 秒/)
    assert.match(announcements[1]!, /30 秒/)
    assert.match(announcements[2]!, /10 秒/)
    assert.equal(restartCalls, 1)
  })

  it('下载失败不重启，进入退避并通过通知渠道告警，旧版继续运行', async () => {
    await saveModAutoUpdateConfig(instanceId, { enabled: true })

    setModAutoUpdateHooksForTest({
      now: () => fakeNow,
      checkUpdates: async () => ({ upstreamOk: true, message: null }),
      downloadMods: async () => ({ succeeded: [], failed: ['111111111'], error: 'Steam 连接超时' }),
      restart: async () => {
        restartCalls += 1
        return { ok: true }
      },
    })

    const res = await runInstanceModAutoUpdate(app, instanceId, { trigger: 'scheduled', forceCheck: true })
    assert.equal(res.outcome, 'failed')
    assert.equal(restartCalls, 0)
    const inst = (await getGameInstanceById(instanceId))!
    const state = resolveModAutoUpdateState(inst)
    assert.equal(state.status, 'backoff')
    assert.ok(state.backoffUntil)
    assert.equal(emittedEvents.some(e => e.type === 'scheduled_update_failed' && e.message.includes('模组自动更新失败')), true)
  })
})
