import { z } from 'zod'
import { worldDirectorySchema, worldIdSchema, worldKindSchema, worldRegistryQuerySchema } from './world'
import { shardWorldgenPresetSchema, worldSeedSchema } from './shard'

export const worldAddSchema = worldRegistryQuerySchema.extend({
  requestId: z.string().uuid(),
  displayName: z.string().trim().min(1).max(128).regex(/^[^\x00-\x1f\x7f]+$/),
  kind: worldKindSchema,
  preset: shardWorldgenPresetSchema,
  templateId: z.string().trim().min(1).max(128).nullable().optional(),
  seed: worldSeedSchema.nullable().optional(),
}).strict()
export const worldAdoptSchema = worldRegistryQuerySchema.extend({ directory: worldDirectorySchema }).strict()
export const worldEnabledSchema = worldRegistryQuerySchema.extend({ worldId: worldIdSchema, enabled: z.boolean() }).strict()
export type WorldChange = { action: 'add', input: z.infer<typeof worldAddSchema> }
  | { action: 'adopt', input: z.infer<typeof worldAdoptSchema> }
  | { action: 'enabled', input: z.infer<typeof worldEnabledSchema> }

const portalKey = z.string().regex(/^[a-zA-Z0-9_.-]{1,80}$/)
export const portalSchema = z.object({
  id: portalKey, prefab: portalKey, destination: portalKey.nullable(), receives: portalKey.nullable(),
  automatic: z.boolean(), available: z.boolean(), active: z.boolean(),
  x: z.number().int().optional(), z: z.number().int().optional(),
})
export const portalSnapshotSchema = z.object({
  gameId: portalKey, session: portalKey, portals: z.array(portalSchema).max(512),
})
export type WorldPortal = z.infer<typeof portalSchema>
export type PortalSnapshot = z.infer<typeof portalSnapshotSchema>
export interface WorldPortalList {
  worlds: Array<{ worldId: string, displayName: string, live: boolean, message: string | null, snapshot: PortalSnapshot | null }>
}
export const portalEndpointSchema = z.object({
  worldId: worldIdSchema, id: portalKey, session: portalKey,
  destination: portalKey.nullable(), receives: portalKey.nullable(), automatic: z.boolean(),
}).strict()
export type PortalEndpoint = z.infer<typeof portalEndpointSchema>
export const portalPairSchema = worldRegistryQuerySchema.extend({ from: portalEndpointSchema, to: portalEndpointSchema }).strict()
  .refine(body => body.from.worldId !== body.to.worldId, '请选择不同世界的两个入口')
export type PortalPair = z.infer<typeof portalPairSchema>
export const portalUnpairSchema = portalPairSchema
export type PortalUnpair = z.infer<typeof portalUnpairSchema>
