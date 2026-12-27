import { z } from 'zod'
import { instanceIdSchema } from './instance-id'

/** 面板标识只用于定位世界和命名运行资源，不是游戏的 SHARD.id。 */
export const worldIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/, '世界标识无效')
export type WorldId = z.infer<typeof worldIdSchema>
export const worldDirectorySchema = z.string().min(1).max(128).refine(value =>
  value === value.trim() && !value.startsWith('.') && !value.startsWith('-') && !/[\\/:\x00-\x1f\x7f]/.test(value), '世界目录必须是集群内的单层目录名')
export const worldKindSchema = z.enum(['surface', 'caves'])
export type WorldKind = z.infer<typeof worldKindSchema>
export const worldRoleSchema = z.enum(['master', 'secondary'])
export const worldDefinitionSchema = z.object({
  id: worldIdSchema,
  directory: worldDirectorySchema,
  displayName: z.string().trim().min(1).max(128),
  kind: worldKindSchema,
  role: worldRoleSchema,
  enabled: z.boolean(),
  resources: z.object({
    memoryMb: z.number().int().nonnegative().refine(value => value === 0 || value >= 6).nullable().optional(),
    readyWaitSec: z.number().int().positive().optional(),
  }).strict().optional(),
}).strict()
export type WorldDefinition = z.infer<typeof worldDefinitionSchema>

/** 仅限制元数据大小，不表示宿主机可同时运行这么多世界。 */
export const WORLD_MANIFEST_MAX_ENTRIES = 128
export const worldManifestSchema = z.object({
  version: z.literal(1),
  worlds: z.array(worldDefinitionSchema).min(1).max(WORLD_MANIFEST_MAX_ENTRIES),
}).strict().superRefine(({ worlds }, context) => {
  if (worlds.filter(world => world.role === 'master').length !== 1) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['worlds'], message: '集群必须恰好有一个主世界' })
  }
  const ids = new Set<string>()
  const directories = new Set<string>()
  worlds.forEach((world, index) => {
    const issue = (message: string) => context.addIssue({ code: z.ZodIssueCode.custom, path: ['worlds', index], message })
    if (ids.has(world.id) || directories.has(world.directory)) issue('世界标识与目录不能重复')
    ids.add(world.id); directories.add(world.directory)
    if (world.role === 'master' && !world.enabled) issue('主世界不能停用')
    if ((world.id === 'master' || world.directory === 'Master')
      && !(world.id === 'master' && world.directory === 'Master' && world.role === 'master' && world.kind === 'surface')) issue('主世界的历史标识与目录不能重用')
    if ((world.id === 'caves' || world.directory === 'Caves')
      && !(world.id === 'caves' && world.directory === 'Caves' && world.role === 'secondary' && world.kind === 'caves')) issue('洞穴的历史标识与目录不能重用')
  })
})
export type WorldManifest = z.infer<typeof worldManifestSchema>

export const worldViewSchema = worldDefinitionSchema.extend({
  configured: z.boolean(),
  gameShardId: z.string().nullable(),
  worldgenPreset: z.string().nullable(),
  issues: z.array(z.string()),
})
export const worldRegistryQuerySchema = z.object({ instanceId: instanceIdSchema })
export const worldRegistrySchema = z.object({
  instanceId: instanceIdSchema,
  source: z.enum(['legacy', 'manifest']),
  worlds: z.array(worldViewSchema),
  unmanaged: z.array(z.object({
    directory: z.string(),
    displayName: z.string(),
    kind: worldKindSchema.nullable(),
    isMaster: z.boolean().nullable(),
    gameShardId: z.string().nullable(),
    issues: z.array(z.string()),
  })),
})
export type WorldRegistryDto = z.infer<typeof worldRegistrySchema>

/** 运行时探测失败必须保留 unknown，不能等同于 stopped。 */
export const worldRuntimeViewSchema = worldDefinitionSchema.pick({ id: true, displayName: true, kind: true, role: true, enabled: true }).extend({
  configured: z.boolean(),
  state: z.enum(['running', 'stopped', 'unknown']),
})
export type WorldRuntimeView = z.infer<typeof worldRuntimeViewSchema>
