import { z } from 'zod'
import { instanceIdSchema } from './instance-id'
import { worldIdSchema, worldRuntimeViewSchema } from './world'

export { instanceIdSchema }

export const instanceConsoleCommandShardSchema = z.enum(['master', 'caves'])
export type InstanceConsoleCommandShard = z.infer<typeof instanceConsoleCommandShardSchema>

export const instanceConsoleLogFilterSchema = z.enum(['all', 'game', 'panel'])
export type InstanceConsoleLogFilter = z.infer<typeof instanceConsoleLogFilterSchema>

export const instanceConsoleLogStreamSchema = z.enum(['stdout', 'stderr', 'system'])
export type InstanceConsoleLogStream = z.infer<typeof instanceConsoleLogStreamSchema>

export const instanceConsoleLogShardSchema = z.enum(['master', 'caves'])
export type InstanceConsoleLogShard = z.infer<typeof instanceConsoleLogShardSchema>

export const instanceConsoleLogLineSchema = z.object({
  id: z.number().int().nonnegative(),
  stream: instanceConsoleLogStreamSchema,
  text: z.string(),
  at: z.string(),
  shard: instanceConsoleLogShardSchema.nullable().optional(),
  worldId: worldIdSchema.optional(),
})
export type InstanceConsoleLogLineDto = z.infer<typeof instanceConsoleLogLineSchema>

export const instanceConsoleShardStatusSchema = z.object({
  masterRunning: z.boolean(),
  cavesConfigured: z.boolean(),
  cavesRunning: z.boolean(),
})
export type InstanceConsoleShardStatus = z.infer<typeof instanceConsoleShardStatusSchema>

/** 直连命令展示档位：公网 / 本机 / 局域网 */
export const instanceConnectModeSchema = z.enum(['public', 'local', 'lan'])
export type InstanceConnectMode = z.infer<typeof instanceConnectModeSchema>

export const instanceConnectInfoSchema = z.object({
  running: z.boolean(),
  command: z.string(),
  localCommand: z.string(),
  lanCommand: z.string().nullable(),
  host: z.string(),
  port: z.number().int().min(1).max(65535),
  /** 直连进服需玩家侧放行的 UDP 端口：主世界三个；已生成洞穴分片时追加洞穴三个 */
  udpPorts: z.array(z.number().int().min(1).max(65535)),
  roomName: z.string(),
  networkMode: z.enum(['offline', 'lan_only', 'public']),
  networkModeLabel: z.string(),
  hasPassword: z.boolean(),
  hostSourceLabel: z.string(),
  isPlaceholder: z.boolean(),
  /** 面板推荐的默认展示档位：出站 IP 探测结果在本机/容器环境下往往不可直连 */
  preferredMode: instanceConnectModeSchema,
  hints: z.array(z.string()),
  consoleShards: instanceConsoleShardStatusSchema,
  consoleWorlds: z.array(worldRuntimeViewSchema).optional(),
})
export type InstanceConnectInfoDto = z.infer<typeof instanceConnectInfoSchema>

export const instanceConsoleLogsPayloadSchema = z.object({
  lines: z.array(instanceConsoleLogLineSchema),
  running: z.boolean(),
})
export type InstanceConsoleLogsPayload = z.infer<typeof instanceConsoleLogsPayloadSchema>

export const consoleInstanceQuerySchema = z.object({
  instanceId: instanceIdSchema,
})

export const consoleLogsQuerySchema = consoleInstanceQuerySchema.extend({
  afterId: z.coerce.number().int().min(0).default(0),
  stream: instanceConsoleLogFilterSchema.default('all'),
})

export const consoleCommandBodySchema = consoleInstanceQuerySchema.extend({
  command: z.string().trim().min(1).max(4096),
  shard: instanceConsoleCommandShardSchema.optional(),
  worldId: worldIdSchema.optional(),
}).refine(body => !(body.shard && body.worldId), '不能同时指定世界与旧分片目标')
  .transform(body => ({ ...body, shard: body.worldId ? undefined : body.shard ?? 'master' as const }))

export const consoleExecuteWorldStatusSchema = z.enum(['ok', 'error', 'sent', 'timeout'])
export type ConsoleExecuteWorldStatus = z.infer<typeof consoleExecuteWorldStatusSchema>

export const consoleExecuteWorldResultSchema = z.object({
  worldId: z.string(),
  worldName: z.string(),
  status: consoleExecuteWorldStatusSchema,
  output: z.string(),
  rawError: z.string().nullable(),
  friendlyMessage: z.string(),
  durationMs: z.number().int().nonnegative(),
})
export type ConsoleExecuteWorldResultDto = z.infer<typeof consoleExecuteWorldResultSchema>

export const consoleExecuteBodySchema = consoleInstanceQuerySchema.extend({
  command: z.string().trim().min(1).max(4096),
  shard: instanceConsoleCommandShardSchema.optional(),
  worldId: worldIdSchema.optional(),
  worldIds: z.array(worldIdSchema).min(1).max(32).optional(),
  targetAllRunning: z.boolean().optional(),
  timeoutMs: z.coerce.number().int().min(500).max(5000).default(2500),
}).refine((body) => {
  const count = [
    body.shard !== undefined,
    body.worldId !== undefined,
    body.worldIds !== undefined,
    body.targetAllRunning === true,
  ].filter(Boolean).length
  return count <= 1
}, '目标世界参数不能同时指定多个')
  .transform(body => ({
    ...body,
    shard: (body.worldId || body.worldIds || body.targetAllRunning) ? undefined : body.shard ?? 'master' as const,
  }))
export type ConsoleExecuteBody = z.input<typeof consoleExecuteBodySchema>

export const consoleExecuteResponseSchema = z.object({
  command: z.string(),
  wrapped: z.boolean(),
  results: z.array(consoleExecuteWorldResultSchema),
})
export type ConsoleExecuteResponseDto = z.infer<typeof consoleExecuteResponseSchema>

export const consoleStreamTicketRequestSchema = consoleInstanceQuerySchema

export const consoleStreamTicketSchema = z.object({
  ticket: z.string().min(1),
  expiresAt: z.string().datetime({ offset: true }),
})
export type InstanceConsoleStreamTicketDto = z.infer<typeof consoleStreamTicketSchema>

export const consoleStreamQuerySchema = consoleInstanceQuerySchema.extend({
  streamTicket: z.string().trim().min(1),
})

/** 落盘的历史日志（面板重启后仍可查看与下载） */
export const consoleLogHistorySchema = z.object({
  instanceId: instanceIdSchema,
  /** 是否已经存在日志文件；从未运行过时为 false */
  available: z.boolean(),
  /** 末尾若干行（不含轮转掉的历史文件） */
  content: z.string(),
})
export type ConsoleLogHistoryDto = z.infer<typeof consoleLogHistorySchema>
