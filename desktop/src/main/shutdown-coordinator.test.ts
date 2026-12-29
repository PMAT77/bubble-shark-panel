import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSystemShutdownHandlers } from './shutdown-coordinator'

describe('createSystemShutdownHandlers', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function createHarness(overrides: {
    quitting?: boolean
    runningCount?: number
    hardExitDelayMs?: number
    failOnStep?: string
  } = {}) {
    const state = {
      quitting: overrides.quitting ?? false,
      runningCount: overrides.runningCount ?? 0,
    }
    const callOrder: string[] = []
    const record = (name: string) => {
      callOrder.push(name)
      if (overrides.failOnStep === name) {
        throw new Error(`simulated error in ${name}`)
      }
    }

    const spies = {
      onStartSilentShutdownForRunningInstances: vi.fn(() => {
        state.quitting = true
        record('startSilentShutdown')
      }),
      onMarkSystemShuttingDown: vi.fn(() => {
        state.quitting = true
        record('markSystemShuttingDown')
      }),
      stopProxyPolling: vi.fn(() => record('stopProxyPolling')),
      releaseSleepPrevention: vi.fn(() => record('releaseSleepPrevention')),
      disposeTray: vi.fn(() => record('disposeTray')),
      terminateBackendSync: vi.fn(() => record('terminateBackendSync')),
      prepareWorkspaceForSystemShutdown: vi.fn(() => record('prepareWorkspaceForSystemShutdown')),
      exitApp: vi.fn((code: number) => record(`exitApp(${code})`)),
      forceTerminateProcess: vi.fn(() => record('forceTerminateProcess')),
      onLog: vi.fn(),
    }

    const handlers = createSystemShutdownHandlers({
      isQuitting: () => state.quitting,
      getRunningInstanceCount: () => state.runningCount,
      hardExitDelayMs: overrides.hardExitDelayMs ?? 1_500,
      ...spies,
    })

    return { state, callOrder, spies, handlers }
  }

  it('does not block shutdown or terminate backend on query-session-end when no instances are running', () => {
    const { spies, handlers } = createHarness({ runningCount: 0 })
    const preventDefault = vi.fn()

    handlers.handleQuerySessionEnd({ reasons: ['shutdown'], preventDefault })

    expect(preventDefault).not.toHaveBeenCalled()
    expect(spies.onStartSilentShutdownForRunningInstances).not.toHaveBeenCalled()
    expect(spies.terminateBackendSync).not.toHaveBeenCalled()
    expect(spies.exitApp).not.toHaveBeenCalled()
    expect(handlers.isSystemShuttingDown()).toBe(false)
  })

  it('prevents immediate shutdown and starts single-flight silent save-stop when instances are running', () => {
    const { spies, handlers } = createHarness({ runningCount: 2 })
    const preventDefault1 = vi.fn()
    const preventDefault2 = vi.fn()

    handlers.handleQuerySessionEnd({ reasons: ['shutdown'], preventDefault: preventDefault1 })
    handlers.handleQuerySessionEnd({ reasons: ['shutdown'], preventDefault: preventDefault2 })

    expect(preventDefault1).toHaveBeenCalledTimes(1)
    expect(preventDefault2).not.toHaveBeenCalled()
    expect(spies.onStartSilentShutdownForRunningInstances).toHaveBeenCalledTimes(1)
    expect(spies.exitApp).not.toHaveBeenCalled()
  })

  it('synchronously cleans up resources and calls app.exit(0) on session-end, staying idempotent with hard-exit fallback', () => {
    const { callOrder, spies, handlers } = createHarness({ runningCount: 0, hardExitDelayMs: 1_500 })

    handlers.handleSessionEnd({ reasons: ['shutdown'] })
    handlers.handleSessionEnd({ reasons: ['shutdown'] })

    expect(handlers.isSystemShuttingDown()).toBe(true)
    expect(callOrder).toEqual([
      'markSystemShuttingDown',
      'stopProxyPolling',
      'releaseSleepPrevention',
      'disposeTray',
      'terminateBackendSync',
      'prepareWorkspaceForSystemShutdown',
      'exitApp(0)',
    ])
    expect(spies.forceTerminateProcess).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1_499)
    expect(spies.forceTerminateProcess).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(spies.forceTerminateProcess).toHaveBeenCalledTimes(1)
  })

  it('preempts an in-flight silent shutdown when OS forces session-end (user clicked Shut down anyway)', () => {
    const { spies, handlers } = createHarness({ runningCount: 1 })
    const preventDefault = vi.fn()

    handlers.handleQuerySessionEnd({ reasons: ['shutdown'], preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(spies.onStartSilentShutdownForRunningInstances).toHaveBeenCalledTimes(1)

    // 用户点击「仍要关机」后 Windows 派发 WM_ENDSESSION -> 立刻同步终止后端、清理并退出
    handlers.handleSessionEnd({ reasons: ['shutdown'] })
    expect(spies.terminateBackendSync).toHaveBeenCalledTimes(1)
    expect(spies.prepareWorkspaceForSystemShutdown).toHaveBeenCalledTimes(1)
    expect(spies.exitApp).toHaveBeenCalledWith(0)
    handlers.disposeHardExitTimer()
  })

  it('continues exiting even if an intermediate cleanup step throws during session-end', () => {
    const { spies, handlers } = createHarness({ failOnStep: 'disposeTray' })

    expect(() => handlers.handleSessionEnd({ reasons: ['logoff'] })).not.toThrow()
    expect(spies.terminateBackendSync).toHaveBeenCalledTimes(1)
    expect(spies.prepareWorkspaceForSystemShutdown).toHaveBeenCalledTimes(1)
    expect(spies.exitApp).toHaveBeenCalledWith(0)
    handlers.disposeHardExitTimer()
  })
})
