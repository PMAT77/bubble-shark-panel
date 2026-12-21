import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createInstanceUpdateCheckScheduler,
  INITIAL_UPDATE_CHECK_DELAY_MS,
  PERIODIC_UPDATE_CHECK_MS,
  RETRY_UPDATE_CHECK_DELAY_MS,
  UNKNOWN_UPDATE_CHECK_RETRY_DELAYS_MS,
  type UpdateCheckReadiness,
  type UpdateCheckSchedulerTimers,
} from './update-scheduler'

interface FakeTimer {
  callback: () => void
  delayMs: number
  cleared: boolean
  unref: () => void
}

function createTimerHarness() {
  const entries: FakeTimer[] = []
  const timers: UpdateCheckSchedulerTimers = {
    setTimeout: (callback, delayMs) => {
      const entry: FakeTimer = { callback, delayMs, cleared: false, unref: () => {} }
      entries.push(entry)
      return entry
    },
    clearTimeout: (handle) => {
      (handle as FakeTimer).cleared = true
    },
  }
  const fireNext = () => {
    const entry = entries.find(item => !item.cleared)
    if (!entry) throw new Error('没有待触发的定时任务')
    entry.cleared = true
    entry.callback()
  }
  return {
    timers,
    fireNext,
    pending: () => entries.filter(entry => !entry.cleared),
  }
}

function createLogRecorder() {
  const info: Array<{ details: Record<string, unknown>, message: string }> = []
  const warn: Array<{ details: Record<string, unknown>, message: string }> = []
  return {
    info,
    warn,
    log: {
      info: (details: Record<string, unknown>, message: string) => info.push({ details, message }),
      warn: (details: Record<string, unknown>, message: string) => warn.push({ details, message }),
    },
  }
}

describe('实例更新检查调度器', () => {
  it('启动后等待首次检查，不立即访问运行环境', async () => {
    const { timers, pending } = createTimerHarness()
    const logs = createLogRecorder()
    let readinessCalls = 0
    const scheduler = createInstanceUpdateCheckScheduler({
      checkReadiness: async () => {
        readinessCalls += 1
        return { ready: true }
      },
      runCheck: async () => ({ checked: 1, updateAvailableCount: 0 }),
      log: logs.log,
    }, { timers })

    scheduler.start()
    scheduler.start()
    assert.equal(readinessCalls, 0)
    assert.equal(pending().length, 1)
    assert.equal(pending()[0]?.delayMs, INITIAL_UPDATE_CHECK_DELAY_MS)
    scheduler.stop()
  })

  it('到点后执行检查并按周期重新安排', async () => {
    const { timers, pending, fireNext } = createTimerHarness()
    const logs = createLogRecorder()
    let checkCalls = 0
    const scheduler = createInstanceUpdateCheckScheduler({
      checkReadiness: async () => ({ ready: true }),
      runCheck: async () => {
        checkCalls += 1
        return { checked: 1, updateAvailableCount: 0 }
      },
      log: logs.log,
    }, { timers })
    scheduler.start()

    fireNext()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(checkCalls, 1)
    assert.equal(pending().length, 1)
    assert.equal(pending()[0]?.delayMs, PERIODIC_UPDATE_CHECK_MS)
    scheduler.stop()
  })

  it('环境未就绪时每分钟重试，同一段等待只记一次日志', async () => {
    const { timers, pending } = createTimerHarness()
    const logs = createLogRecorder()
    let ready = false
    let readinessCalls = 0
    let checkCalls = 0
    const scheduler = createInstanceUpdateCheckScheduler({
      checkReadiness: async () => {
        readinessCalls += 1
        return ready ? { ready: true } : { ready: false, message: 'Docker 运行时未就绪' }
      },
      runCheck: async () => {
        checkCalls += 1
        return { checked: 1, updateAvailableCount: 0 }
      },
      log: logs.log,
    }, { timers })
    scheduler.start()

    await scheduler.runAttempt()
    await scheduler.runAttempt()
    assert.equal(readinessCalls, 2)
    assert.equal(checkCalls, 0)
    assert.equal(logs.info.length, 1)
    assert.equal(pending().length, 1)
    assert.equal(pending()[0]?.delayMs, RETRY_UPDATE_CHECK_DELAY_MS)

    ready = true
    await scheduler.runAttempt()
    assert.equal(checkCalls, 1)
    assert.equal(logs.info.length, 2)
    assert.equal(pending()[0]?.delayMs, PERIODIC_UPDATE_CHECK_MS)
    scheduler.stop()
  })

  it('环境检查抛错时继续重试，不执行版本查询', async () => {
    const { timers, pending } = createTimerHarness()
    const logs = createLogRecorder()
    let checkCalls = 0
    const scheduler = createInstanceUpdateCheckScheduler({
      checkReadiness: async () => {
        throw new Error('runtime probe failed')
      },
      runCheck: async () => {
        checkCalls += 1
        return { checked: 0, updateAvailableCount: 0 }
      },
      log: logs.log,
    }, { timers })
    scheduler.start()

    await scheduler.runAttempt()
    await scheduler.runAttempt()
    assert.equal(checkCalls, 0)
    assert.equal(logs.warn.length, 1)
    assert.equal(pending().length, 1)
    assert.equal(pending()[0]?.delayMs, RETRY_UPDATE_CHECK_DELAY_MS)
    scheduler.stop()
  })

  it('查询失败后仍按成功周期安排下一次，成功后重新按六小时安排', async () => {
    const { timers, pending } = createTimerHarness()
    const logs = createLogRecorder()
    let shouldFail = true
    const scheduler = createInstanceUpdateCheckScheduler({
      checkReadiness: async () => ({ ready: true }),
      runCheck: async () => {
        if (shouldFail) throw new Error('steamcmd failed')
        return { checked: 2, updateAvailableCount: 1 }
      },
      log: logs.log,
    }, { timers })
    scheduler.start()

    await scheduler.runAttempt()
    assert.equal(logs.warn.length, 1)
    assert.equal(pending()[0]?.delayMs, PERIODIC_UPDATE_CHECK_MS)

    shouldFail = false
    await scheduler.runAttempt()
    assert.equal(logs.info.length, 1)
    assert.equal(logs.info[0]?.details.checked, 2)
    assert.equal(logs.info[0]?.details.updateAvailableCount, 1)
    assert.equal(pending()[0]?.delayMs, PERIODIC_UPDATE_CHECK_MS)
    scheduler.stop()
  })

  it('检查进行中重叠触发会被忽略，close 后不再安排工作', async () => {
    const { timers, pending } = createTimerHarness()
    const logs = createLogRecorder()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let readinessCalls = 0
    const scheduler = createInstanceUpdateCheckScheduler({
      checkReadiness: async (): Promise<UpdateCheckReadiness> => {
        readinessCalls += 1
        return { ready: true }
      },
      runCheck: async () => {
        await gate
        return { checked: 1, updateAvailableCount: 0 }
      },
      log: logs.log,
    }, { timers })
    scheduler.start()

    const first = scheduler.runAttempt()
    const overlapping = scheduler.runAttempt()
    assert.equal(readinessCalls, 1)
    release()
    await Promise.all([first, overlapping])

    scheduler.stop()
    assert.equal(pending().length, 0)
    await scheduler.runAttempt()
    assert.equal(readinessCalls, 1)
    assert.equal(pending().length, 0)
  })

  it('存在 unknown 版本状态时按有限次短退避重试，恢复或耗尽后回到六小时周期', async () => {
    const { timers, pending } = createTimerHarness()
    const logs = createLogRecorder()
    let unknownCount = 1
    const scheduler = createInstanceUpdateCheckScheduler({
      checkReadiness: async () => ({ ready: true }),
      runCheck: async () => ({ checked: 1, updateAvailableCount: 0, unknownCount }),
      log: logs.log,
    }, { timers })
    scheduler.start()

    await scheduler.runAttempt()
    assert.equal(pending()[0]?.delayMs, UNKNOWN_UPDATE_CHECK_RETRY_DELAYS_MS[0])

    await scheduler.runAttempt()
    assert.equal(pending()[0]?.delayMs, UNKNOWN_UPDATE_CHECK_RETRY_DELAYS_MS[1])

    await scheduler.runAttempt()
    assert.equal(pending()[0]?.delayMs, PERIODIC_UPDATE_CHECK_MS)

    // 耗尽后计数已归零，下次出现 unknown 仍重新进入短退避；恢复后立刻回六小时周期
    await scheduler.runAttempt()
    assert.equal(pending()[0]?.delayMs, UNKNOWN_UPDATE_CHECK_RETRY_DELAYS_MS[0])
    unknownCount = 0
    await scheduler.runAttempt()
    assert.equal(pending()[0]?.delayMs, PERIODIC_UPDATE_CHECK_MS)
    scheduler.stop()
  })
})
