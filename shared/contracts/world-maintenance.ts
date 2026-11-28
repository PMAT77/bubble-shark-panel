import { z } from 'zod'
import { instanceIdSchema } from './instance-id'
import { shardIdSchema, worldSeedSchema } from './shard'
import { worldIdSchema, worldRuntimeViewSchema } from './world'

const base = z.object({ instanceId: instanceIdSchema, requestId: z.string().uuid(), backupBefore: z.boolean().default(true) })
const confirmName = z.string().trim().min(1).max(128)
const sessionId = z.string().regex(/^[A-Fa-f0-9]{16}$/)
const snapshotId = z.number().int().min(1).max(9999999999)
export const maintenanceSnapshotSchema = z.object({ worldId: worldIdSchema, sessionId, snapshotId })
export const maintenanceSavePointSchema = z.object({
  id: z.string().uuid(), savedAt: z.string(), primaryWorldId: worldIdSchema,
  worlds: z.array(maintenanceSnapshotSchema).min(1).max(128),
})
export type MaintenanceSavePoint = z.infer<typeof maintenanceSavePointSchema>
export interface ManagedMaintenanceOptions {
  worlds: Pick<z.infer<typeof worldRuntimeViewSchema>, 'id' | 'displayName' | 'role' | 'kind' | 'enabled'>[]
  points: (MaintenanceSavePoint & { unavailableReason: string | null })[]
}
export const worldMaintenancePayloadSchema = z.discriminatedUnion('action', [
  base.extend({ action: z.literal('save') }),
  base.extend({ action: z.literal('rollback'), sessionId, cavesSessionId: sessionId.nullable().optional(), snapshotId, pointId: z.string().uuid().optional() }).strict(),
  base.extend({ action: z.literal('reset'), confirmName, worldId: worldIdSchema.optional() }).strict(),
  base.extend({ action: z.literal('regenerate'), confirmName, shard: shardIdSchema.optional(), worldId: worldIdSchema.optional(), worldSeed: worldSeedSchema.nullable() }).strict(),
]).superRefine((payload, ctx) => {
  if (payload.action === 'regenerate' && !!payload.shard === !!payload.worldId) ctx.addIssue({ code: 'custom', message: '请选择一个世界目标' })
  if (payload.action === 'rollback' && payload.pointId && payload.cavesSessionId !== undefined) ctx.addIssue({ code: 'custom', message: '整房间存档点不能与旧洞穴会话混用' })
})
export type WorldMaintenancePayload = z.infer<typeof worldMaintenancePayloadSchema>
export const worldMaintenanceQuerySchema = z.object({ instanceId: instanceIdSchema, operationId: z.string().uuid().optional() })
export const worldMaintenanceContinueSchema = z.object({ instanceId: instanceIdSchema, operationId: z.string().uuid(), withoutBackup: z.boolean() })
export const worldMaintenanceOperationSchema = z.object({
  id: z.string().uuid(),
  requestId: z.string().uuid(),
  instanceId: instanceIdSchema,
  action: z.enum(['save', 'rollback', 'reset', 'regenerate']),
  scope: z.enum(['cluster', 'shard']),
  shards: z.array(shardIdSchema),
  worldIds: z.array(worldIdSchema).min(1).max(128).optional(),
  targetPoint: maintenanceSavePointSchema.optional(),
  state: z.enum(['running', 'awaiting_confirmation', 'completed', 'failed', 'unknown', 'cancelled']),
  phase: z.enum(['preparing', 'saving', 'backing_up', 'applying_config', 'executing', 'starting', 'verifying', 'finished']),
  startedAt: z.string(),
  updatedAt: z.string(),
  deadlineAt: z.string().nullable(),
  confirmationExpiresAt: z.string().nullable(),
  backupId: z.string().nullable(),
  backupWarning: z.string().nullable(),
  backupSkipped: z.boolean(),
  message: z.string().nullable(),
  canContinue: z.boolean(),
  targetSnapshotId: z.number().nullable(),
  targetWorldDay: z.number().nullable(),
})
export type WorldMaintenanceOperation = z.infer<typeof worldMaintenanceOperationSchema>
export type WorldMaintenanceAction = WorldMaintenanceOperation['action']
