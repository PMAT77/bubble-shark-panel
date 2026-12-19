export const INITIAL_UPDATE_CHECK_DELAY_MS = 30_000
export const RETRY_UPDATE_CHECK_DELAY_MS = 60_000
export const PERIODIC_UPDATE_CHECK_MS = 6 * 60 * 60 * 1000

export type UpdateCheckReadiness = { ready: true } | { ready: false, message: string }

export interface ScheduledUpdateCheckResult {
  checked: number
  updateAvailableCount: number
}

export interface UpdateCheckSchedulerLogger {
  info: (details: Record<string, unknown>, message: string) => void
  warn: (details: Record<string, unknown>, message: string) => void
}

export interface UpdateCheckSchedulerTimers {
  setTimeout: (callback: () => void, delayMs: number) => unknown
  clearTimeout: (handle: unknown) => void
}

export interface UpdateCheckSchedulerDependencies {
  checkReadiness: () => Promise<UpdateCheckReadiness>
  runCheck: () => Promise<ScheduledUpdateCheckResult>
  log: UpdateCheckSchedulerLogger
}

export interface UpdateCheckSchedulerOptions {
  initialDelayMs?: number
  retryDelayMs?: number
  intervalMs?: number
  timers?: UpdateCheckSchedulerTimers
}

const defaultTimers: UpdateCheckSchedulerTimers = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export interface InstanceUpdateCheckScheduler {
  start: () => void
  stop: () => void
  runAttempt: () => Promise<void>
}

export function createInstanceUpdateCheckScheduler(
  dependencies: UpdateCheckSchedulerDependencies,
  options: UpdateCheckSchedulerOptions = {},
): InstanceUpdateCheckScheduler {
  const initialDelayMs = options.initialDelayMs ?? INITIAL_UPDATE_CHECK_DELAY_MS
  const retryDelayMs = options.retryDelayMs ?? RETRY_UPDATE_CHECK_DELAY_MS
  const intervalMs = options.intervalMs ?? PERIODIC_UPDATE_CHECK_MS
  const timers = options.timers ?? defaultTimers
  let timer: unknown
  let started = false
  let stopped = false
  let running = false
  let waitingLogged = false

  const clearTimer = () => {
    if (timer === undefined) return
    timers.clearTimeout(timer)
    timer = undefined
  }

  const schedule = (delayMs: number) => {
    if (stopped) return
    clearTimer()
    timer = timers.setTimeout(() => {
      timer = undefined
      void runAttempt()
    }, delayMs)
    if (typeof timer === 'object' && timer && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref()
    }
  }

  const reportWaiting = (message: string) => {
    if (waitingLogged) return
    waitingLogged = true
    dependencies.log.info({ reason: message }, '更新检查环境尚未就绪，等待下次重试')
  }

  async function runAttempt(): Promise<void> {
    if (stopped || running || !started) return
    clearTimer()
    running = true
    try {
      let readiness: UpdateCheckReadiness
      try {
        readiness = await dependencies.checkReadiness()
      }
      catch (error) {
        if (!waitingLogged) {
          waitingLogged = true
          dependencies.log.warn({ err: error }, '检查更新运行环境失败，等待下次重试')
        }
        if (!stopped) schedule(retryDelayMs)
        return
      }
      if (stopped) return
      if (!readiness.ready) {
        reportWaiting(readiness.message)
        schedule(retryDelayMs)
        return
      }

      waitingLogged = false
      try {
        const result = await dependencies.runCheck()
        if (stopped) return
        dependencies.log.info({
          checked: result.checked,
          updateAvailableCount: result.updateAvailableCount,
        }, '定时检查游戏服务端更新完成')
      }
      catch (error) {
        dependencies.log.warn({ err: error }, '定时检查游戏服务端更新失败')
      }
      if (!stopped) schedule(intervalMs)
    }
    finally {
      running = false
    }
  }

  return {
    start: () => {
      if (started || stopped) return
      started = true
      schedule(initialDelayMs)
    },
    stop: () => {
      stopped = true
      clearTimer()
    },
    runAttempt,
  }
}
