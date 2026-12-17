import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ModItemDto, SteamModListQueryResultItem } from '@/api/modules/mod'
import {
  batchActionLabel,
  formatModBatchOutcome,
  isInstalledBatchEligible,
  isMarketSubscriptionEligible,
  runModBatch,
  selectInstalledBatchTargets,
  selectMarketSubscriptionTargets,
  type ModBatchContext,
} from './modBatchActions'

function installed(workshopId: string, overrides: Partial<ModItemDto> = {}): ModItemDto {
  return {
    workshopId,
    name: `Mod ${workshopId}`,
    installStatus: 'ready',
    enabled: false,
    blacklisted: false,
    ...overrides,
  } as ModItemDto
}

function market(workshopId: string, overrides: Partial<SteamModListQueryResultItem> = {}): SteamModListQueryResultItem {
  return {
    workshopId,
    title: `Mod ${workshopId}`,
    subscribed: false,
    installed: false,
    pendingDownload: false,
    blacklisted: false,
    subscribeStatus: null,
    ...overrides,
  } as SteamModListQueryResultItem
}

function context(overrides: Partial<ModBatchContext> = {}): ModBatchContext {
  return {
    permissions: { install: true, toggle: true },
    isPendingWorkshop: () => false,
    ...overrides,
  }
}

describe('mod batch targets', () => {
  it('keeps selection order and only includes market rows that can start a subscription', () => {
    const rows = [
      market('3'),
      market('1', { subscribed: true }),
      market('2', { blacklisted: true }),
      market('4', { pendingDownload: true }),
      market('5'),
    ]
    const selected = ['5', '4', '3', '2', '1', 'missing']

    assert.deepEqual(selectMarketSubscriptionTargets(rows, selected, context()), ['5', '3'])
    assert.equal(isMarketSubscriptionEligible(rows[0], context({ permissions: { install: false, toggle: true } })), false)
  })

  it('separates unsubscribe, enable and disable targets', () => {
    const mods = [
      installed('1', { enabled: true }),
      installed('2', { enabled: false }),
      installed('3', { installStatus: 'pending' }),
      installed('4', { enabled: true, blacklisted: true }),
      installed('5', { installStatus: 'failed', enabled: false }),
      installed('6', { enabled: false }),
    ]
    const selected = ['2', '1', '5', '3', '4', '6', 'missing']
    const ctx = context({ busyIds: new Set(['6']) })

    assert.deepEqual(selectInstalledBatchTargets('unsubscribe', mods, selected, ctx), ['2', '1', '5', '4'])
    assert.deepEqual(selectInstalledBatchTargets('enable', mods, selected, ctx), ['2'])
    assert.deepEqual(selectInstalledBatchTargets('disable', mods, selected, ctx), ['1'])
    assert.equal(isInstalledBatchEligible('enable', mods[2], ctx), false)
    assert.equal(isInstalledBatchEligible('enable', mods[1], context({ permissions: { install: true, toggle: false } })), false)
  })

  it('treats a pending workshop as a busy target', () => {
    const mods = [installed('1', { enabled: false })]
    const ctx = context({ isPendingWorkshop: id => id === '1' })
    assert.deepEqual(selectInstalledBatchTargets('enable', mods, ['1'], ctx), [])
  })
})

describe('runModBatch', () => {
  it('runs in order, continues after a failure, and reports progress', async () => {
    const calls: string[] = []
    const progress: Array<[number, number]> = []
    const result = await runModBatch(['1', '2', '3'], async (workshopId) => {
      calls.push(workshopId)
      if (workshopId === '2') throw new Error('offline')
    }, {
      isCurrent: () => true,
      onProgress: (processed, total) => progress.push([processed, total]),
    })

    assert.deepEqual(calls, ['1', '2', '3'])
    assert.deepEqual(result, { succeeded: ['1', '3'], failed: ['2'], stopped: false })
    assert.deepEqual(progress, [[1, 3], [2, 3], [3, 3]])
  })

  it('stops before the next item after the scope changes', async () => {
    let current = true
    const calls: string[] = []
    const result = await runModBatch(['1', '2', '3'], async (workshopId) => {
      calls.push(workshopId)
      current = false
    }, { isCurrent: () => current })

    assert.deepEqual(calls, ['1'])
    assert.deepEqual(result, { succeeded: [], failed: [], stopped: true })
  })

  it('drops a late success when the scope changes during the request', async () => {
    let current = true
    const result = await runModBatch(['1', '2'], async () => {
      await Promise.resolve()
      current = false
    }, { isCurrent: () => current })

    assert.deepEqual(result, { succeeded: [], failed: [], stopped: true })
  })
})

describe('batch outcome labels', () => {
  it('distinguishes submission, skipped items and restart requirements', () => {
    assert.equal(batchActionLabel('subscribe'), '批量订阅')
    assert.equal(batchActionLabel('disable'), '批量停用')
    assert.equal(
      formatModBatchOutcome({ action: 'subscribe', succeeded: 2, failed: 1, skipped: 3 }),
      '已提交 2 个，1 个失败，跳过 3 个不适用项',
    )
    assert.equal(
      formatModBatchOutcome({ action: 'disable', succeeded: 4, failed: 0, skipped: 0 }),
      '已处理 4 个；重启实例后生效',
    )
  })
})
