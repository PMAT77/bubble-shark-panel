import { z } from 'zod'

/** 模组无人自动更新配置（默认关闭，按实例独立启用） */
export const modAutoUpdateConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** 自动检查间隔（小时，1-24） */
  checkIntervalHours: z.number().int().min(1).max(24).default(6),
  /** 检测到 0 人在线后再等待确认的宽限秒数（15-600） */
  emptyGraceSeconds: z.number().int().min(15).max(600).default(60),
  /** 有人在线时最长等待分钟数；0 = 一直等到无人再重启，>0 = 超时后公告倒计时重启 */
  maxWaitMinutes: z.number().int().min(0).max(1440).default(0),
  /** 重启前游戏内 c_announce 公告倒计时秒数；0 = 不广播 */
  announceCountdownSeconds: z.number().int().min(0).max(300).default(60),
  /** 重启生效前是否自动热备份存档 */
  backupBeforeRestart: z.boolean().default(true),
})
export type ModAutoUpdateConfig = z.infer<typeof modAutoUpdateConfigSchema>

export const DEFAULT_MOD_AUTO_UPDATE_CONFIG: ModAutoUpdateConfig = {
  enabled: false,
  checkIntervalHours: 6,
  emptyGraceSeconds: 60,
  maxWaitMinutes: 0,
  announceCountdownSeconds: 60,
  backupBeforeRestart: true,
}

export const modAutoUpdateStatusSchema = z.enum([
  'idle',
  'checking',
  'downloading',
  'waiting_empty',
  'announcing',
  'restarting',
  'deferred',
  'backoff',
])
export type ModAutoUpdateStatus = z.infer<typeof modAutoUpdateStatusSchema>

export const modAutoUpdateOutcomeSchema = z.enum([
  'up_to_date',
  'updated',
  'restarted',
  'deferred',
  'failed',
  'skipped',
])
export type ModAutoUpdateOutcome = z.infer<typeof modAutoUpdateOutcomeSchema>

export const modAutoUpdateHistoryEntrySchema = z.object({
  at: z.string(),
  outcome: modAutoUpdateOutcomeSchema,
  message: z.string(),
  updatedWorkshopIds: z.array(z.string()).default([]),
  skippedPinnedIds: z.array(z.string()).default([]),
})
export type ModAutoUpdateHistoryEntry = z.infer<typeof modAutoUpdateHistoryEntrySchema>

export const modAutoUpdateStateSchema = z.object({
  status: modAutoUpdateStatusSchema.default('idle'),
  pendingRestartWorkshopIds: z.array(z.string()).default([]),
  skippedPinnedWorkshopIds: z.array(z.string()).default([]),
  firstDeferredAt: z.string().nullable().default(null),
  deferReason: z.string().nullable().default(null),
  consecutiveFailures: z.number().int().min(0).default(0),
  backoffUntil: z.string().nullable().default(null),
  lastCheckAt: z.string().nullable().default(null),
  lastRunAt: z.string().nullable().default(null),
  lastOutcome: modAutoUpdateOutcomeSchema.nullable().default(null),
  lastMessage: z.string().nullable().default(null),
  history: z.array(modAutoUpdateHistoryEntrySchema).max(10).default([]),
})
export type ModAutoUpdateState = z.infer<typeof modAutoUpdateStateSchema>

export const DEFAULT_MOD_AUTO_UPDATE_STATE: ModAutoUpdateState = {
  status: 'idle',
  pendingRestartWorkshopIds: [],
  skippedPinnedWorkshopIds: [],
  firstDeferredAt: null,
  deferReason: null,
  consecutiveFailures: 0,
  backoffUntil: null,
  lastCheckAt: null,
  lastRunAt: null,
  lastOutcome: null,
  lastMessage: null,
  history: [],
}

export const modAutoUpdateUpdateRequestSchema = modAutoUpdateConfigSchema.partial().refine(
  value => Object.keys(value).length > 0,
  { message: '至少提供一项配置' },
)
export type ModAutoUpdateUpdateRequest = z.infer<typeof modAutoUpdateUpdateRequestSchema>

export const modAutoUpdateRunRequestSchema = z.object({
  forceCheck: z.boolean().optional(),
  restartWhenEmpty: z.boolean().optional(),
})
export type ModAutoUpdateRunRequest = z.infer<typeof modAutoUpdateRunRequestSchema>

export interface ModAutoUpdatePayload {
  instanceId: string
  config: ModAutoUpdateConfig
  state: ModAutoUpdateState
}
