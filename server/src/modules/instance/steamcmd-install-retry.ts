import { resolveSteamcmdInstallRetryBudget, type SteamcmdEarlyStopReason } from '../../infra/container/steamcmd-errors'
import { loadSteamcmdRuntimeConfig } from '../../shared/config/steamcmd'
import { abortableDelay } from '../../shared/abort'

interface InstallAttemptResult {
  ok: boolean
  output: string
  cancelled?: boolean
  earlyStopReason?: SteamcmdEarlyStopReason
}

/** 每种登录方式使用同一重试预算；清单恢复也计入此预算，不清理下载缓存。 */
export async function retrySteamcmdInstall(input: {
  run: (attempt: number, maxAttempts: number) => Promise<InstallAttemptResult>
  signal?: AbortSignal
  isCancelled: () => boolean
  onRetry: (attempt: number, maxAttempts: number, delayMs: number) => Promise<void>
  onEarlyStop?: (info: { attempt: number, configuredMaxAttempts: number, reason: SteamcmdEarlyStopReason }) => Promise<void> | void
  maxAttempts?: number
}): Promise<InstallAttemptResult> {
  const { installMaxAttempts, installRetryDelaysMs } = loadSteamcmdRuntimeConfig()
  const configuredMaxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? installMaxAttempts))
  let effectiveMaxAttempts = configuredMaxAttempts
  let lastEarlyStopReason: SteamcmdEarlyStopReason | undefined
  let result: InstallAttemptResult = { ok: false, output: '', cancelled: true }

  for (let attempt = 1; attempt <= effectiveMaxAttempts; attempt++) {
    if (input.isCancelled()) return { ...result, ok: false, cancelled: true }
    if (attempt > 1) {
      const delayMs = installRetryDelaysMs[attempt - 2] ?? installRetryDelaysMs.at(-1) ?? 8000
      await input.onRetry(attempt, effectiveMaxAttempts, delayMs)
      await abortableDelay(delayMs, input.signal)
      if (input.isCancelled()) return { ...result, ok: false, cancelled: true }
    }
    result = await input.run(attempt, effectiveMaxAttempts)
    if (result.ok || result.cancelled) break

    const budget = resolveSteamcmdInstallRetryBudget(result.output, configuredMaxAttempts)
    effectiveMaxAttempts = Math.min(effectiveMaxAttempts, budget.maxAttempts)
    if (budget.earlyStopReason) {
      lastEarlyStopReason = budget.earlyStopReason
    }
    if (!budget.retriable || attempt >= effectiveMaxAttempts) {
      if (lastEarlyStopReason && effectiveMaxAttempts < configuredMaxAttempts) {
        await input.onEarlyStop?.({
          attempt,
          configuredMaxAttempts,
          reason: lastEarlyStopReason,
        })
      }
      break
    }
  }

  return lastEarlyStopReason && !result.ok && !result.cancelled
    ? { ...result, earlyStopReason: lastEarlyStopReason }
    : result
}
