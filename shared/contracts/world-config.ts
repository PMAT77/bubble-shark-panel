import { z } from 'zod'
import { instanceIdSchema } from './instance-id'
import { worldDefinitionSchema, worldIdSchema, worldRuntimeViewSchema } from './world'
import { shardContainerStatusSchema, shardListSchema, shardWorldgenPresetSchema, worldOverridesSchema, worldSeedSchema } from './shard'

const port = z.number().int().min(1).max(65535)
export const worldConfigQuerySchema = z.object({ instanceId: instanceIdSchema })
export const worldTargetSchema = worldConfigQuerySchema.extend({ worldId: worldIdSchema })
export const worldConfigIssueSchema = z.object({
  file: z.enum(['leveldataoverride.lua', 'worldgenoverride.lua']),
  key: z.string().max(128).nullable(),
  reason: z.string(),
})
export type WorldConfigIssue = z.infer<typeof worldConfigIssueSchema>
export const worldConfigSchema = worldDefinitionSchema.extend({
  configured: z.boolean(), containerStatus: shardContainerStatusSchema,
  serverPort: port.nullable(), steamAuthPort: port.nullable(), steamMasterPort: port.nullable(),
  worldgenPreset: shardWorldgenPresetSchema.nullable(), overrides: z.record(z.string(), z.string()),
  configurationEditable: z.boolean(), configurationIssues: z.array(worldConfigIssueSchema),
  worldSeed: worldSeedSchema.nullable(), currentWorldSeed: worldSeedSchema.nullable(), worldGenerated: z.boolean(),
})
export type WorldConfig = z.infer<typeof worldConfigSchema>
export const worldConfigListSchema = worldConfigQuerySchema.extend({
  instanceName: z.string(), instanceStatus: z.string(), managed: z.boolean(), worlds: z.array(worldConfigSchema),
})
export type WorldConfigList = z.infer<typeof worldConfigListSchema>

export const managedWorldOverviewSchema = z.object({
  worlds: z.array(worldRuntimeViewSchema.omit({ state: true }).extend({
    containerStatus: shardContainerStatusSchema,
    serverPort: port.nullable(),
    worldgenPreset: z.string().nullable(),
    worldGenerated: z.boolean(),
    customized: z.boolean(),
  })),
})
export type ManagedWorldOverview = z.infer<typeof managedWorldOverviewSchema>
export const instanceWorldOverviewSchema = z.discriminatedUnion('source', [
  z.object({ source: z.literal('legacy'), data: shardListSchema }),
  z.object({ source: z.literal('manifest'), data: managedWorldOverviewSchema }),
])
export type InstanceWorldOverview = z.infer<typeof instanceWorldOverviewSchema>
export const worldConfigSaveSchema = worldTargetSchema.extend({
  worldgenPreset: shardWorldgenPresetSchema,
  serverPort: port.optional(), steamAuthPort: port.optional(), steamMasterPort: port.optional(),
  worldRuleOverrides: worldOverridesSchema.optional(), worldgenOverrides: worldOverridesSchema.optional(),
  worldSeed: worldSeedSchema.nullable().optional(),
}).strict().refine(body => [body.serverPort, body.steamAuthPort, body.steamMasterPort].every(value => value === undefined)
  || [body.serverPort, body.steamAuthPort, body.steamMasterPort].every(value => value !== undefined), '修改端口时必须提供三个端口')
export type WorldConfigSave = z.infer<typeof worldConfigSaveSchema>
export const worldSeedProbeSchema = worldTargetSchema.extend({
  available: z.boolean(), seed: worldSeedSchema.nullable(), recordedAt: z.string().nullable(), message: z.string().nullable(),
})
export type WorldSeedProbe = z.infer<typeof worldSeedProbeSchema>
