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
  updateGameInstanceRuntime,
} from '../../shared/db/index'
import { subscribePanelEvent, type PanelEvent } from '../notify/events'
import {
  clearInstanceManualStopAndReset,
  handleShardUnexpectedExit,
  markInstanceManualStop,
  maybeResetCrashRecoveryAfterStableRun,
  resetCrashRecoveryForTest,
  resolveCrashRecoveryState,
  saveCrashRecoveryConfig,
  setCrashRecoveryHooksForTest,
} from './crash-recovery-service'

const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle')

let tempRoot = ''
let app: FastifyInstance
let instanceId = ''
let fakeNow = Date.parse('2026-12-29T12:00:00.000Z')
let scheduledCallbacks: Array<{ delayMs: number, fn: () => void, cancelled: boolean }> = []
let startCalls: Array<{ instanceId: string, target: string }> = []
let emittedEvents: PanelEvent[] = []
let unsubscribeEvents: (() => void) | null = null

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

describe('分片崩溃自动恢复服务 (#34)', () => {
  before(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-crash-rec-'))
    await initDatabase(path.join(tempRoot, 'panel.sqlite'), migrationsFolder)
    app = Fastify({ logger: false })
    await app.ready()
    unsubscribeEvents = subscribePanelEvent((event) => {
      emittedEvents.push(event)
    })
  })

  after(async () => {
    unsubscribeEvents?.()
    resetCrashRecoveryForTest()
    await app.close()
    closeDatabase()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  beforeEach(async () => {
    resetCrashRecoveryForTest()
    scheduledCallbacks = []
    startCalls = []
    emittedEvents = []
    fakeNow = Date.parse('2026-12-29T12:00:00.000Z')

    instanceId = `inst-cr-${randomUUID().slice(0, 8)}`
    await createGameInstance({
      id: instanceId,
      nodeId: 'local-node',
      name: '崩溃测试服',
      gameCode: '343050',
      status: 'running',
      installPath: path.join(tempRoot, instanceId),
    })

    setCrashRecoveryHooksForTest({
      now: () => fakeNow,
      isMasterRunning: async () => true,
      scheduleTimer: (fn, delayMs) => {
        const entry = { delayMs, fn, cancelled: false }
        scheduledCallbacks.push(entry)
        return {
          [Symbol.toPrimitive]: () => 0,
          unref: () => ({}),
          _entry: entry,
        } as unknown as NodeJS.Timeout
      },
      startTarget: async (_app, instance, target) => {
        startCalls.push({ instanceId: instance.id, target })
        return { ok: true }
      },
    })
  })

  it('默认关闭时行为与原版一致，不自动拉起', async () => {
    const accepted = await handleShardUnexpectedExit(app, {
      instanceId,
      target: 'caves',
      targetLabel: '洞穴分片',
      reason: '洞穴异常退出',
      crashKey: 'caves-1',
    })
    assert.equal(accepted, false)
    assert.equal(scheduledCallbacks.length, 0)
    assert.equal(startCalls.length, 0)
  })

  it('洞穴异常退出按退避精准只拉起洞穴，不影响主世界，并在稳定运行后清零计数', async () => {
    await saveCrashRecoveryConfig(instanceId, {
      enabled: true,
      maxAttempts: 3,
      backoffSeconds: [15, 60, 180],
      stableResetMinutes: 10,
    })

    const accepted = await handleShardUnexpectedExit(app, {
      instanceId,
      target: 'caves',
      targetLabel: '洞穴分片',
      reason: '洞穴进程退出',
      crashKey: 'caves-crash-1',
    })
    assert.equal(accepted, true)
    assert.equal(scheduledCallbacks.length, 1)
    assert.equal(scheduledCallbacks[0]!.delayMs, 15_000)

    // 同一次崩溃的 crashKey 不重复排程
    const dup = await handleShardUnexpectedExit(app, {
      instanceId,
      target: 'caves',
      targetLabel: '洞穴分片',
      reason: '洞穴进程退出',
      crashKey: 'caves-crash-1',
    })
    assert.equal(dup, false)

    // 推进到第 15 秒触发拉起
    fakeNow += 15_000
    scheduledCallbacks[0]!.fn()
    await flushMicrotasks()

    assert.deepEqual(startCalls, [{ instanceId, target: 'caves' }])
    const afterRecover = (await getGameInstanceById(instanceId))!
    const state = resolveCrashRecoveryState(afterRecover)
    assert.equal(state.status, 'idle')
    assert.equal(state.attemptCount, 1)
    assert.equal(state.lastOutcome, 'recovered')

    // 未满 10 分钟不清零
    fakeNow += 5 * 60_000
    assert.equal(await maybeResetCrashRecoveryAfterStableRun(afterRecover), false)

    // 连续稳定运行满 10 分钟后自动清零
    fakeNow += 6 * 60_000
    assert.equal(await maybeResetCrashRecoveryAfterStableRun(afterRecover), true)
    const resetInst = (await getGameInstanceById(instanceId))!
    assert.equal(resolveCrashRecoveryState(resetInst).attemptCount, 0)
  })

  it('手动停服与 OOM 内存保护停机绝不抢开', async () => {
    await saveCrashRecoveryConfig(instanceId, { enabled: true })

    // 1) 手动停服后不抢开
    await markInstanceManualStop(instanceId)
    const manualRes = await handleShardUnexpectedExit(app, {
      instanceId,
      target: 'all',
      targetLabel: '主世界',
      reason: '退出',
      crashKey: 'manual-stop',
    })
    assert.equal(manualRes, false)
    assert.equal(scheduledCallbacks.length, 0)

    // 2) 解除手动停服后，触发 OOM 内存保护同样绝不抢开
    await clearInstanceManualStopAndReset(instanceId)
    await updateGameInstanceRuntime(instanceId, { runtimeFailureKind: 'memory_protection' })
    const oomRes = await handleShardUnexpectedExit(app, {
      instanceId,
      target: 'all',
      targetLabel: '主世界',
      reason: 'OOM',
      isOom: true,
      crashKey: 'oom-stop',
    })
    assert.equal(oomRes, false)
    assert.equal(scheduledCallbacks.length, 0)
    const afterOom = (await getGameInstanceById(instanceId))!
    assert.equal(resolveCrashRecoveryState(afterOom).lastOutcome, 'skipped')
  })

  it('分片反复失败达到最大次数上限后严格退避并停手告警，不无限重启', async () => {
    await saveCrashRecoveryConfig(instanceId, {
      enabled: true,
      maxAttempts: 3,
      backoffSeconds: [15, 60, 180],
      stableResetMinutes: 10,
    })

    setCrashRecoveryHooksForTest({
      now: () => fakeNow,
      isMasterRunning: async () => true,
      scheduleTimer: (fn, delayMs) => {
        const entry = { delayMs, fn, cancelled: false }
        scheduledCallbacks.push(entry)
        return { unref: () => ({}) } as unknown as NodeJS.Timeout
      },
      startTarget: async (_app, instance, target) => {
        startCalls.push({ instanceId: instance.id, target })
        return { ok: false, message: 'Lua 脚本持续报错' }
      },
    })

    await handleShardUnexpectedExit(app, {
      instanceId,
      target: 'caves',
      targetLabel: '洞穴分片',
      reason: '反复崩溃',
      crashKey: 'loop-1',
    })

    // 依次执行第 1、2、3 次退避回调（15s -> 60s -> 180s）
    assert.equal(scheduledCallbacks[0]?.delayMs, 15_000)
    fakeNow += 15_000
    scheduledCallbacks[0]!.fn()
    await flushMicrotasks()

    assert.equal(scheduledCallbacks[1]?.delayMs, 60_000)
    fakeNow += 60_000
    scheduledCallbacks[1]!.fn()
    await flushMicrotasks()

    assert.equal(scheduledCallbacks[2]?.delayMs, 180_000)
    fakeNow += 180_000
    scheduledCallbacks[2]!.fn()
    await flushMicrotasks()

    // 恰好尝试 3 次后不再排第 4 次，状态进入 exhausted 并发出 critical 告警
    assert.equal(startCalls.length, 3)
    assert.equal(scheduledCallbacks.length, 3)
    const latest = (await getGameInstanceById(instanceId))!
    const finalState = resolveCrashRecoveryState(latest)
    assert.equal(finalState.status, 'exhausted')
    assert.equal(finalState.lastOutcome, 'exhausted')
    assert.equal(emittedEvents.some(e => e.severity === 'critical' && e.message.includes('已达上限')), true)
  })
})
