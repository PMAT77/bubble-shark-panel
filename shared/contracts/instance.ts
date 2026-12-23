import { z } from 'zod'
import { worldIdSchema } from './world'
import { instanceStartupSnapshotSchema } from './instance-resources'
import { instanceIdSchema } from './instance-id'
import { runtimeModeSchema } from './system'
export { instanceIdSchema } from './instance-id'

export const instanceStatusSchema = z.enum([
  'pending_install',
  'running',
  'stopped',
  'installing',
  'error',
])
export type InstanceStatus = z.infer<typeof instanceStatusSchema>

export const instanceListQuerySchema = z.object({
  nodeId: z.string().trim().min(1).max(128).optional(),
  status: instanceStatusSchema.optional(),
  keyword: z.string().trim().min(1).max(256).optional(),
})
export type InstanceListQuery = z.infer<typeof instanceListQuerySchema>

/** 统计卡各状态计数（全量口径，不受 status 筛选影响） */
export const instanceStatusCountsSchema = z.object({
  total: z.number().int().nonnegative(),
  pendingInstall: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  stopped: z.number().int().nonnegative(),
  installing: z.number().int().nonnegative(),
  error: z.number().int().nonnegative(),
})
export type InstanceStatusCounts = z.infer<typeof instanceStatusCountsSchema>

/** 统计计数查询范围：跟随节点与关键词，刻意不含 status */
export const instanceStatusCountsQuerySchema = z.object({
  nodeId: z.string().trim().min(1).max(128).optional(),
  keyword: z.string().trim().min(1).max(256).optional(),
})
export type InstanceStatusCountsQuery = z.infer<typeof instanceStatusCountsQuerySchema>

const portSchema = z.number().int().min(1).max(65535)

// 可选路径字段：空字符串（含纯空白）视为未提供，避免表单提交空值被 min(1) 拒绝
const optionalPathSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).max(1024).optional(),
)

export const createInstanceBodySchema = z.object({
  nodeId: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(128),
  gameCode: z.string().trim().min(1).max(64),
  requestId: z.string().trim().min(1).max(128).optional(),
  installPath: optionalPathSchema,
  configPath: optionalPathSchema,
  queryPort: portSchema.optional(),
  gamePort: portSchema.optional(),
  rconPort: portSchema.optional(),
  autoStart: z.boolean().optional(),
  offlinePackagePath: optionalPathSchema,
})
export type CreateInstancePayload = z.infer<typeof createInstanceBodySchema>

export const instanceAutoStartBodySchema = z.object({
  id: instanceIdSchema,
  autoStart: z.boolean(),
})
export type InstanceAutoStartBody = z.infer<typeof instanceAutoStartBodySchema>

export const instanceActionBodySchema = z.object({
  id: instanceIdSchema,
  force: z.boolean().optional(),
  autoAllocatePorts: z.boolean().optional(),
  offlinePackagePath: optionalPathSchema,
})
export type InstanceActionBody = z.infer<typeof instanceActionBodySchema>

export const instanceIdsBodySchema = z.object({
  ids: z.array(instanceIdSchema).max(100).optional(),
})
export type InstanceIdsBody = z.infer<typeof instanceIdsBodySchema>

export const instanceInstallLogQuerySchema = z.object({
  id: instanceIdSchema,
  view: z.enum(['summary', 'raw']).default('raw'),
})

export const instanceRuntimeMetricsSchema = z.object({
  cpuUsageRate: z.number().nullable(),
  memoryMb: z.number().nullable(),
  uptimeSeconds: z.number().int().nonnegative().nullable(),
})
export type InstanceRuntimeMetrics = z.infer<typeof instanceRuntimeMetricsSchema>

export const instanceMetricsPayloadSchema = z.object({
  items: z.record(z.string(), instanceRuntimeMetricsSchema.nullable()),
  collectedAt: z.string(),
})
export type InstanceMetricsPayload = z.infer<typeof instanceMetricsPayloadSchema>

export const instanceUpdateStatusItemSchema = z.object({
  id: instanceIdSchema,
  name: z.string(),
  updateAvailable: z.boolean(),
  localBuildId: z.string().nullable(),
  remoteBuildId: z.string().nullable(),
  updateCheckedAt: z.string().nullable(),
  updateState: z.enum(['unchecked', 'current', 'available', 'unknown']).optional(),
  updateCheckError: z.string().nullable().optional(),
  message: z.string().optional(),
})
export type InstanceUpdateStatusItem = z.infer<typeof instanceUpdateStatusItemSchema>

export const instanceCheckUpdatesPayloadSchema = z.object({
  items: z.array(instanceUpdateStatusItemSchema),
  updateAvailableCount: z.number().int().nonnegative(),
})
export type InstanceCheckUpdatesPayload = z.infer<typeof instanceCheckUpdatesPayloadSchema>

export const instanceUpdateCheckJobPayloadSchema = z.object({
  checking: z.boolean(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  result: instanceCheckUpdatesPayloadSchema.nullable(),
  error: z.string().nullable(),
})
export type InstanceUpdateCheckJobPayload = z.infer<typeof instanceUpdateCheckJobPayloadSchema>

export const installableGameItemSchema = z.object({
  appId: z.string(),
  name: z.string(),
  steamcmdLoginMode: z.enum(['anonymous', 'account', 'account-fallback']).optional(),
})
export type InstallableGameItem = z.infer<typeof installableGameItemSchema>

export const instanceInstallLogSourceSchema = z.enum(['install_log', 'status_summary', 'empty'])
export type InstanceInstallLogSource = z.infer<typeof instanceInstallLogSourceSchema>

export const offlinePackageInspectBodySchema = z.object({
  packagePath: z.string().trim().min(1).max(1024),
})
export type OfflinePackageInspectBody = z.infer<typeof offlinePackageInspectBodySchema>

export const offlinePackageInspectResultSchema = z.object({
  packagePath: z.string(),
  fileName: z.string(),
  archiveSizeBytes: z.number().int().nonnegative(),
  schemaVersion: z.number().int().positive().nullable(),
  appId: z.string(),
  buildId: z.string().nullable(),
  gameVersion: z.string().nullable(),
  binaryPath: z.string(),
  packedAt: z.string().nullable(),
  includesSteamcmd: z.boolean(),
  includesRedist: z.boolean(),
  fileCount: z.number().int().nonnegative(),
  uncompressedSizeBytes: z.number().int().nonnegative(),
  hasManifest: z.boolean(),
})
export type OfflinePackageInspectResult = z.infer<typeof offlinePackageInspectResultSchema>

export const instanceInstallProgressSchema = z.object({
  phaseCode: z.enum(['prepare', 'steamcmd_image', 'source', 'backup', 'queue', 'connect', 'download', 'verify', 'stage', 'commit', 'finalize', 'runtime', 'copy', 'extract', 'retry', 'cancelling', 'complete']),
  taskId: z.string().optional(),
  kind: z.enum(['install', 'update']).optional(),
  runtimeMode: runtimeModeSchema.optional(),
  startedAt: z.string().optional(),
  phaseStartedAt: z.string().optional(),
  overallPercent: z.number().int().min(0).max(100).nullable().optional(),
  cleanupPending: z.boolean().optional(),
  readyToCommit: z.boolean().optional(),
  timings: z.record(z.string(), z.number().nonnegative()).optional(),
  bytes: z.record(z.string(), z.object({ completed: z.number().nonnegative(), total: z.number().nonnegative() })).optional(),
  phase: z.string(),
  percent: z.number().min(0).max(100).nullable(),
  updatedAt: z.string().nullable(),
  attempt: z.number().int().positive(),
  maxAttempts: z.number().int().positive(),
  retryAt: z.string().nullable(),
  status: z.enum(['running', 'success', 'failed', 'cancelled']),
  failure: z.object({ message: z.string(), advice: z.string(), code: z.string().optional(), phase: z.string().optional() }).nullable(),
  events: z.array(z.object({
    at: z.string(),
    level: z.enum(['info', 'warning', 'error']),
    message: z.string(),
  })),
})
export type InstanceInstallProgress = z.infer<typeof instanceInstallProgressSchema>

export const instanceInstallTaskSchema = instanceInstallProgressSchema.pick({
  taskId: true, kind: true, runtimeMode: true, startedAt: true, phaseStartedAt: true,
  overallPercent: true, phaseCode: true, phase: true, status: true, failure: true,
  attempt: true, maxAttempts: true, retryAt: true, updatedAt: true, cleanupPending: true,
})
export type InstanceInstallTask = z.infer<typeof instanceInstallTaskSchema>

export const instanceInstallLogPayloadSchema = z.object({
  content: z.string(),
  status: z.enum(['success', 'failed', 'cancelled', 'running', 'unknown']),
  updatedAt: z.string().nullable(),
  source: instanceInstallLogSourceSchema,
  phase: z.string().nullable().optional(),
  progress: instanceInstallProgressSchema.nullable().optional(),
  rawAvailable: z.boolean().optional(),
  rawTruncated: z.boolean().optional(),
})
export type InstanceInstallLogPayload = z.infer<typeof instanceInstallLogPayloadSchema>

export const instanceAllocatePortsPayloadSchema = z.object({
  gamePort: portSchema,
})
export type InstanceAllocatePortsPayload = z.infer<typeof instanceAllocatePortsPayloadSchema>

export const instancePortConflictDataSchema = z.object({
  conflictingPorts: z.array(portSchema).optional(),
  suggestedGamePort: portSchema.nullable().optional(),
  currentGamePort: portSchema.optional(),
})
export type InstancePortConflictData = z.infer<typeof instancePortConflictDataSchema>

export const instanceItemSchema = z.object({
  id: instanceIdSchema,
  nodeId: z.string(),
  name: z.string(),
  gameCode: z.string(),
  status: instanceStatusSchema,
  startup: instanceStartupSnapshotSchema.nullable().optional(),
  containerId: z.string().nullable(),
  installPath: z.string().nullable(),
  configPath: z.string().nullable(),
  queryPort: portSchema.nullable(),
  gamePort: portSchema.nullable(),
  rconPort: portSchema.nullable(),
  lastCommand: z.string().nullable(),
  lastError: z.string().nullable(),
  /** 最近一次失败的环节：install = 安装/更新，runtime = 启动或运行期；未知为 null */
  lastErrorPhase: z.enum(['install', 'runtime']).nullable(),
  /** 运行期警告（重启循环 / 退出原因 / 分片残留）；停止实例不清空，与 lastError 分开 */
  runtimeWarning: z.string().nullable(),
  /**
   * 本轮启动出现世界就绪标记的时刻（ISO）；尚未就绪或未运行为 null。
   *
   * 「运行时单元在跑」不等于「服务器能接客」：实例 running 而该字段为 null 时，
   * 界面上要说明世界还在加载，而不是只说「运行中」。
   */
  runtimeReadyAt: z.string().nullable(),
  /**
   * 未就绪/启动失败的归因：memory = 有内存不足的证据（据此给出增加缓存区的引导），
   * not_ready = 其它情形；无结论为 null。
   */
  runtimeFailureKind: z.enum(['memory', 'not_ready', 'memory_protection']).nullable(),
  /** 最近一次异常退出检测时间（ISO）；成功启动后清除 */
  unexpectedExitAt: z.string().nullable(),
  installLogStatus: z.enum(['running', 'success', 'failed', 'cancelled']).nullable(),
  installTaskId: z.string().nullable().optional(),
  installTask: instanceInstallTaskSchema.nullable().optional(),
  /** 整个安装任务的整数估算；阶段实际百分比在安装日志 progress.percent 中。 */
  installPercent: z.number().nullable(),
  installLogUpdatedAt: z.string().nullable(),
  updateAvailable: z.boolean(),
  localBuildId: z.string().nullable(),
  remoteBuildId: z.string().nullable(),
  updateCheckedAt: z.string().nullable(),
  updateState: z.enum(['unchecked', 'current', 'available', 'unknown']).optional(),
  updateCheckError: z.string().nullable().optional(),
  runtimeStartedAt: z.string().nullable(),
  autoStart: z.boolean().default(false),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type InstanceItem = z.infer<typeof instanceItemSchema>

/**
 * 「实例标识」：给**不是实例管理模块**的页面用的最小投影。
 *
 * 为什么单独一个 schema：房间/世界/玩家/Mod/备份/计划任务/成员这些页面要列出"我能管的实例"
 * （或给出目标实例下拉），但它们不需要安装路径、端口、节点这些信息。此前它们直接调
 * `/app/instance/list`（要求 `instance:read`），于是"看房间"被迫等于"能看实例管理"；
 * 现在它们走 `/app/instance/options`，只拿这里的字段，权限也只需要自己的那个读权限点。
 *
 * 字段恰好够用：`status/lastError/lastErrorPhase/lastCommand` 是
 * `getInstanceState()` 判定「安装失败 / 运行异常」的输入，`gameCode` 用于筛出本游戏的实例。
 */
export const instanceSummaryItemSchema = z.object({
  id: instanceIdSchema,
  name: z.string(),
  gameCode: z.string(),
  status: instanceStatusSchema,
  lastError: z.string().nullable(),
  lastErrorPhase: z.enum(['install', 'runtime']).nullable(),
  lastCommand: z.string().nullable(),
})
export type InstanceSummaryItem = z.infer<typeof instanceSummaryItemSchema>

/** 世界运行时状态查询（通过游戏内指令回读，仅运行中实例可用） */
export const instanceWorldStateQuerySchema = z.object({
  instanceId: instanceIdSchema,
  shard: z.enum(['master', 'caves']).optional(), worldId: worldIdSchema.optional(),
}).refine(body => !(body.shard && body.worldId), '不能同时指定世界与旧分片目标')
  .transform(body => ({ ...body, shard: body.worldId ? undefined : body.shard ?? 'master' as const }))
export type InstanceWorldStateQuery = z.infer<typeof instanceWorldStateQuerySchema>

export const instanceWorldStateSchema = z.object({
  instanceId: instanceIdSchema,
  /** 查询是否成功（指令已送达且日志回读到结果） */
  available: z.boolean(),
  /** 世界天数（0 起，展示层 +1） */
  cycles: z.number().int().nonnegative().nullable(),
  /** 季节（autumn/winter/spring/summer 或 Mod 自定义） */
  season: z.string().nullable(),
  /** 当前季节内的天数（0 起，展示层 +1） */
  daysInSeason: z.number().int().nonnegative().nullable(),
  /** 不可用原因说明（available=false 时给用户看的文案） */
  message: z.string().optional(),
})
export type InstanceWorldStateDto = z.infer<typeof instanceWorldStateSchema>
