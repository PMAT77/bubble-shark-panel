import process from 'node:process'

export interface SessionEndEventLike {
  reasons?: readonly string[]
  preventDefault?: () => void
}

export interface SystemShutdownCoordinatorOptions {
  isQuitting: () => boolean
  getRunningInstanceCount: () => number
  onStartSilentShutdownForRunningInstances: () => void
  onMarkSystemShuttingDown: () => void
  stopProxyPolling: () => void
  releaseSleepPrevention: () => void
  disposeTray: () => void
  terminateBackendSync: () => void
  prepareWorkspaceForSystemShutdown: () => void
  exitApp: (exitCode: number) => void
  forceTerminateProcess?: () => void
  hardExitDelayMs?: number
  onLog?: (message: string) => void
}

export interface SystemShutdownHandlers {
  handleQuerySessionEnd: (event?: SessionEndEventLike) => void
  handleSessionEnd: (event?: SessionEndEventLike) => void
  isSystemShuttingDown: () => boolean
  disposeHardExitTimer: () => void
}

const DEFAULT_HARD_EXIT_DELAY_MS = 1_500

function runCleanupStep(step: () => void): void {
  try {
    step()
  }
  catch {
    // 系统关机阶段单个清理步骤异常绝不能阻断后续退出流程
  }
}

export function createSystemShutdownHandlers(
  options: SystemShutdownCoordinatorOptions,
): SystemShutdownHandlers {
  let systemShuttingDown = false
  let silentShutdownTriggered = false
  let hardExitTimer: NodeJS.Timeout | null = null

  const disposeHardExitTimer = () => {
    if (hardExitTimer) {
      clearTimeout(hardExitTimer)
      hardExitTimer = null
    }
  }

  const handleQuerySessionEnd = (event?: SessionEndEventLike) => {
    if (systemShuttingDown || options.isQuitting()) {
      return
    }
    const runningCount = options.getRunningInstanceCount()
    if (runningCount <= 0) {
      // 无运行中世界时绝不阻止 Windows 关机，也不提前终止后端（避免用户因其他软件取消关机后误退）
      return
    }
    event?.preventDefault?.()
    if (silentShutdownTriggered) {
      return
    }
    silentShutdownTriggered = true
    const reasons = event?.reasons?.length ? event.reasons.join(',') : 'shutdown'
    options.onLog?.(
      `[desktop] 收到系统关机询问 (${reasons})，检测到 ${runningCount} 个运行中世界，已暂缓关机并启动自动安全存档停服`,
    )
    options.onStartSilentShutdownForRunningInstances()
  }

  const handleSessionEnd = (event?: SessionEndEventLike) => {
    if (systemShuttingDown) {
      return
    }
    systemShuttingDown = true
    const reasons = event?.reasons?.length ? event.reasons.join(',') : 'shutdown'
    options.onLog?.(`[desktop] 收到系统会话结束通知 (${reasons})，立即同步清理并退出`)

    runCleanupStep(() => options.onMarkSystemShuttingDown())
    runCleanupStep(() => options.stopProxyPolling())
    runCleanupStep(() => options.releaseSleepPrevention())
    runCleanupStep(() => options.disposeTray())
    runCleanupStep(() => options.terminateBackendSync())
    runCleanupStep(() => options.prepareWorkspaceForSystemShutdown())

    const delayMs = options.hardExitDelayMs ?? DEFAULT_HARD_EXIT_DELAY_MS
    const forceTerminate = options.forceTerminateProcess ?? (() => {
      try {
        process.kill(process.pid)
      }
      catch {
        // ignore self-termination error
      }
    })
    disposeHardExitTimer()
    if (delayMs > 0) {
      hardExitTimer = setTimeout(() => {
        hardExitTimer = null
        forceTerminate()
      }, delayMs)
      hardExitTimer.unref?.()
    }

    runCleanupStep(() => options.exitApp(0))
  }

  return {
    handleQuerySessionEnd,
    handleSessionEnd,
    isSystemShuttingDown: () => systemShuttingDown,
    disposeHardExitTimer,
  }
}
