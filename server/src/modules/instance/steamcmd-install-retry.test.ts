import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, it } from 'node:test'
import { retrySteamcmdInstall } from './steamcmd-install-retry'

const keys = ['BSP_STEAMCMD_INSTALL_MAX_ATTEMPTS', 'BSP_STEAMCMD_INSTALL_RETRY_DELAYS_MS']
const previous = keys.map(key => process.env[key])
afterEach(() => keys.forEach((key, index) => {
  if (previous[index] === undefined) delete process.env[key]
  else process.env[key] = previous[index]
}))

it('定时更新的单次预算覆盖安装重试配置，避免外层三次再叠加内层重试', async () => {
  process.env.BSP_STEAMCMD_INSTALL_MAX_ATTEMPTS = '9'
  let attempts = 0
  await retrySteamcmdInstall({
    maxAttempts: 1, run: async () => { attempts++; return { ok: false, output: 'Missing configuration' } },
    isCancelled: () => false, onRetry: async () => { assert.fail('不应叠加内部重试') },
  })
  assert.equal(attempts, 1)
})

it('retries incomplete updates with a finite budget and preserves download artifacts', async () => {
  process.env.BSP_STEAMCMD_INSTALL_MAX_ATTEMPTS = '3'
  process.env.BSP_STEAMCMD_INSTALL_RETRY_DELAYS_MS = '1'
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-install-retry-'))
  const cache = path.join(root, 'steamapps', 'downloading', '343050', 'chunk')
  fs.mkdirSync(path.dirname(cache), { recursive: true })
  fs.writeFileSync(cache, 'partial')
  const retries: number[] = []
  let count = 0
  try {
    const result = await retrySteamcmdInstall({
      run: async () => {
        assert.equal(fs.readFileSync(cache, 'utf8'), 'partial')
        return { ok: false, output: `Error! App '343050' state is 0x${++count === 1 ? '402' : '602'} after update job.` }
      },
      isCancelled: () => false,
      onRetry: async attempt => { retries.push(attempt) },
    })
    assert.equal(result.ok, false)
    assert.equal(count, 3)
    assert.deepEqual(retries, [2, 3])
    assert.equal(fs.readFileSync(cache, 'utf8'), 'partial')
  }
  finally { fs.rmSync(root, { recursive: true, force: true }) }
})

it('stops on success, permanent failures and cancellation during backoff', async () => {
  process.env.BSP_STEAMCMD_INSTALL_MAX_ATTEMPTS = '3'
  process.env.BSP_STEAMCMD_INSTALL_RETRY_DELAYS_MS = '1'
  for (const output of ['Success!', 'No subscription', 'Permission denied', 'Not enough disk space', 'BSP-STEAMCMD-OOM']) {
    let count = 0
    await retrySteamcmdInstall({
      run: async () => { count++; return { ok: output === 'Success!', output } },
      isCancelled: () => false,
      onRetry: async () => { assert.fail('must not retry') },
    })
    assert.equal(count, 1)
  }
  let cancelled = false
  let count = 0
  const result = await retrySteamcmdInstall({
    run: async () => { count++; return { ok: false, output: 'Missing configuration' } },
    isCancelled: () => cancelled,
    onRetry: async () => { cancelled = true },
  })
  assert.equal(result.cancelled, true)
  assert.equal(count, 1)
})

it('stops immediately on offline errors and caps zero-progress connect failures at 2 attempts', async () => {
  process.env.BSP_STEAMCMD_INSTALL_MAX_ATTEMPTS = '5'
  process.env.BSP_STEAMCMD_INSTALL_RETRY_DELAYS_MS = '1'

  let offlineRuns = 0
  const offlineStops: Array<{ attempt: number, configuredMaxAttempts: number, reason: string }> = []
  const offlineResult = await retrySteamcmdInstall({
    run: async () => {
      offlineRuns++
      return { ok: false, output: 'Fatal Error: Steamcmd needs to be online to update' }
    },
    isCancelled: () => false,
    onRetry: async () => {
      assert.fail('offline startup check must not retry')
    },
    onEarlyStop: info => {
      offlineStops.push(info)
    },
  })
  assert.equal(offlineResult.ok, false)
  assert.equal(offlineResult.earlyStopReason, 'offline')
  assert.equal(offlineRuns, 1)
  assert.deepEqual(offlineStops, [{ attempt: 1, configuredMaxAttempts: 5, reason: 'offline' }])

  const seenArgs: Array<[number, number]> = []
  const retryArgs: Array<[number, number, number]> = []
  const connectStops: Array<{ attempt: number, configuredMaxAttempts: number, reason: string }> = []
  const connectResult = await retrySteamcmdInstall({
    run: async (attempt, maxAttempts) => {
      seenArgs.push([attempt, maxAttempts])
      return { ok: false, output: 'Error: ECONNREFUSED' }
    },
    isCancelled: () => false,
    onRetry: async (attempt, maxAttempts, delayMs) => {
      retryArgs.push([attempt, maxAttempts, delayMs])
    },
    onEarlyStop: info => {
      connectStops.push(info)
    },
  })
  assert.equal(connectResult.ok, false)
  assert.equal(connectResult.earlyStopReason, 'connect_failed')
  assert.deepEqual(seenArgs, [[1, 5], [2, 2]])
  assert.deepEqual(retryArgs, [[2, 2, 1]])
  assert.deepEqual(connectStops, [{ attempt: 2, configuredMaxAttempts: 5, reason: 'connect_failed' }])

  let progressRuns = 0
  const progressStops: unknown[] = []
  const progressResult = await retrySteamcmdInstall({
    run: async () => {
      progressRuns++
      return { ok: false, output: 'Update state (0x61) downloading, progress: 15.0\nCould not connect' }
    },
    isCancelled: () => false,
    onRetry: async () => {},
    onEarlyStop: info => {
      progressStops.push(info)
    },
  })
  assert.equal(progressResult.ok, false)
  assert.equal(progressResult.earlyStopReason, undefined)
  assert.equal(progressRuns, 5)
  assert.deepEqual(progressStops, [])
})
