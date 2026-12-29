import { z } from 'zod'

/** 分片崩溃自动恢复配置（默认关闭，按实例独立启用） */
export const crashRecoveryConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** 单轮连续崩溃最大自动拉起次数 */
  maxAttempts: z.number().int().min(1).max(10).default(3),
  /** 每次重试前的退避等待秒数，超出数组长度时复用末尾值 */
  backoffSeconds: z.array(z.number().int().min(5).max(3600)).min(1).max(10).default([15, 60, 180]),
  /** 连续稳定运行满该分钟数后，自动清零重试计数 */
  stableResetMinutes: z.number().int().min(1).max(1440).default(10),
})
export type CrashRecoveryConfig = z.infer<typeof crashRecoveryConfigSchema>

export const DEFAULT_CRASH_RECOVERY_CONFIG: CrashRecoveryConfig = {
  enabled: false,
  maxAttempts: 3,
  backoffSeconds: [15, 60, 180],
  stableResetMinutes: 10,
}

export const crashRecoveryOutcomeSchema = z.enum([
  'scheduled',
  'recovered',
  'failed',
  'exhausted',
  'skipped',
])
export type CrashRecoveryOutcome = z.infer<typeof crashRecoveryOutcomeSchema>

export const crashRecoveryHistoryEntrySchema = z.object({
  at: z.string(),
  target: z.string(),
  targetLabel: z.string(),
  attempt: z.number().int().min(0),
  outcome: crashRecoveryOutcomeSchema,
  message: z.string(),
})
export type CrashRecoveryHistoryEntry = z.infer<typeof crashRecoveryHistoryEntrySchema>

export const crashRecoveryStatusSchema = z.enum(['idle', 'scheduled', 'recovering', 'exhausted'])
export type CrashRecoveryStatus = z.infer<typeof crashRecoveryStatusSchema>

export const crashRecoveryStateSchema = z.object({
  status: crashRecoveryStatusSchema.default('idle'),
  attemptCount: z.number().int().min(0).default(0),
  target: z.string().nullable().default(null),
  targetLabel: z.string().nullable().default(null),
  nextRetryAt: z.string().nullable().default(null),
  lastCrashAt: z.string().nullable().default(null),
  lastRecoveryAt: z.string().nullable().default(null),
  lastOutcome: crashRecoveryOutcomeSchema.nullable().default(null),
  lastMessage: z.string().nullable().default(null),
  history: z.array(crashRecoveryHistoryEntrySchema).max(10).default([]),
})
export type CrashRecoveryState = z.infer<typeof crashRecoveryStateSchema>

export const DEFAULT_CRASH_RECOVERY_STATE: CrashRecoveryState = {
  status: 'idle',
  attemptCount: 0,
  target: null,
  targetLabel: null,
  nextRetryAt: null,
  lastCrashAt: null,
  lastRecoveryAt: null,
  lastOutcome: null,
  lastMessage: null,
  history: [],
}

export const crashRecoveryUpdateRequestSchema = crashRecoveryConfigSchema.partial().refine(
  value => Object.keys(value).length > 0,
  { message: '至少提供一项配置' },
)
export type CrashRecoveryUpdateRequest = z.infer<typeof crashRecoveryUpdateRequestSchema>

export interface CrashRecoveryPayload {
  instanceId: string
  config: CrashRecoveryConfig
  state: CrashRecoveryState
}
