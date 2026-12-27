import { z } from 'zod'
import { WORLD_CONFIG_KEYS } from '../constants/world-config-keys'
import { clusterGameModeSchema } from './cluster'
import {
  cavesWorldgenPresetSchema,
  masterWorldgenPresetSchema,
  shardWorldgenPresetSchema,
  worldOverridesSchema,
} from './shard'
import { worldKindSchema } from './world'

export const WORLD_TEMPLATE_MAX_CUSTOM = 200
export const WORLD_TEMPLATE_MAX_IMPORT_BATCH = 50
export const WORLD_TEMPLATE_MAX_LUA_BYTES = 512 * 1024

export const worldTemplateSourceSchema = z.enum(['official', 'custom'])
export type WorldTemplateSource = z.infer<typeof worldTemplateSourceSchema>

export const worldTemplateIdSchema = z.string().trim().min(1).max(128)
export const worldTemplateNameSchema = z.string().trim().min(1, '模板名称不能为空').max(64, '模板名称最多 64 个字符')
export const worldTemplateDescriptionSchema = z.string().trim().max(240, '模板说明最多 240 个字符').default('')

export const worldTemplateDtoSchema = z.object({
  id: worldTemplateIdSchema,
  source: worldTemplateSourceSchema,
  name: worldTemplateNameSchema,
  description: z.string().max(240),
  worldKind: worldKindSchema,
  worldgenPreset: shardWorldgenPresetSchema,
  ruleOverrides: worldOverridesSchema,
  worldgenOverrides: worldOverridesSchema,
  recommendedGameMode: clusterGameModeSchema.nullable(),
  ruleCount: z.number().int().min(0),
  worldgenCount: z.number().int().min(0),
  createdBy: z.string().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
})
export type WorldTemplateDto = z.infer<typeof worldTemplateDtoSchema>

export const worldTemplateListQuerySchema = z.object({
  worldKind: worldKindSchema.optional(),
})
export type WorldTemplateListQuery = z.infer<typeof worldTemplateListQuerySchema>

export const worldTemplateListResponseSchema = z.object({
  official: z.array(worldTemplateDtoSchema),
  custom: z.array(worldTemplateDtoSchema),
})
export type WorldTemplateListResponse = z.infer<typeof worldTemplateListResponseSchema>

function refineWorldTemplateFields(
  value: {
    worldKind: 'surface' | 'caves'
    worldgenPreset: string
    ruleOverrides: Record<string, string>
    worldgenOverrides: Record<string, string>
  },
  ctx: z.RefinementCtx,
) {
  const presetOk = value.worldKind === 'surface'
    ? masterWorldgenPresetSchema.safeParse(value.worldgenPreset).success
    : cavesWorldgenPresetSchema.safeParse(value.worldgenPreset).success
  if (!presetOk) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['worldgenPreset'],
      message: '地图生成预设与世界类型不匹配',
    })
  }
  const allowedRules = new Set<string>(WORLD_CONFIG_KEYS[value.worldKind].rules)
  for (const key of Object.keys(value.ruleOverrides)) {
    if (!allowedRules.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ruleOverrides', key],
        message: `世界规则项「${key}」不属于当前世界类型`,
      })
      break
    }
  }
  const allowedWorldgen = new Set<string>(WORLD_CONFIG_KEYS[value.worldKind].worldgen)
  for (const key of Object.keys(value.worldgenOverrides)) {
    if (!allowedWorldgen.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['worldgenOverrides', key],
        message: `世界生成项「${key}」不属于当前世界类型`,
      })
      break
    }
  }
}

const worldTemplateBaseBodySchema = z.object({
  name: worldTemplateNameSchema,
  description: worldTemplateDescriptionSchema.optional().default(''),
  worldKind: worldKindSchema,
  worldgenPreset: shardWorldgenPresetSchema,
  ruleOverrides: worldOverridesSchema.optional().default({}),
  worldgenOverrides: worldOverridesSchema.optional().default({}),
})

export const worldTemplateCreatePayloadSchema = worldTemplateBaseBodySchema.superRefine(refineWorldTemplateFields)
export type WorldTemplateCreatePayload = z.infer<typeof worldTemplateCreatePayloadSchema>

export const worldTemplateUpdatePayloadSchema = worldTemplateBaseBodySchema.superRefine(refineWorldTemplateFields)
export type WorldTemplateUpdatePayload = z.infer<typeof worldTemplateUpdatePayloadSchema>

export const worldTemplateParseLuaPayloadSchema = z.object({
  content: z.string().min(1, 'Lua 内容不能为空').max(WORLD_TEMPLATE_MAX_LUA_BYTES, 'Lua 文件超过 512 KiB 上限'),
  worldKind: worldKindSchema.optional(),
})
export type WorldTemplateParseLuaPayload = z.infer<typeof worldTemplateParseLuaPayloadSchema>

export const worldTemplateParseLuaResultSchema = z.object({
  detectedWorldKind: worldKindSchema.nullable(),
  resolvedWorldKind: worldKindSchema,
  worldgenPreset: shardWorldgenPresetSchema,
  ruleOverrides: worldOverridesSchema,
  worldgenOverrides: worldOverridesSchema,
  ignoredKeys: z.array(z.string()),
  warnings: z.array(z.string()),
})
export type WorldTemplateParseLuaResult = z.infer<typeof worldTemplateParseLuaResultSchema>

export const worldTemplateImportConflictStrategySchema = z.enum(['rename', 'overwrite', 'skip'])
export type WorldTemplateImportConflictStrategy = z.infer<typeof worldTemplateImportConflictStrategySchema>

export const worldTemplateExportItemSchema = worldTemplateBaseBodySchema.superRefine(refineWorldTemplateFields)
export type WorldTemplateExportItem = z.infer<typeof worldTemplateExportItemSchema>

export const worldTemplateExportBundleSchema = z.object({
  format: z.literal('bsp-world-template'),
  version: z.literal(1),
  exportedAt: z.string(),
  templates: z.array(worldTemplateExportItemSchema).min(1).max(WORLD_TEMPLATE_MAX_CUSTOM),
})
export type WorldTemplateExportBundle = z.infer<typeof worldTemplateExportBundleSchema>

export const worldTemplateImportPayloadSchema = z.object({
  conflictStrategy: worldTemplateImportConflictStrategySchema.default('rename'),
  templates: z.array(worldTemplateExportItemSchema).min(1, '至少需要一条模板').max(WORLD_TEMPLATE_MAX_IMPORT_BATCH, `单次最多导入 ${WORLD_TEMPLATE_MAX_IMPORT_BATCH} 条模板`),
})
export type WorldTemplateImportPayload = z.infer<typeof worldTemplateImportPayloadSchema>

export const worldTemplateImportResultSchema = z.object({
  imported: z.array(worldTemplateDtoSchema),
  overwritten: z.array(worldTemplateDtoSchema),
  skipped: z.array(z.object({ name: z.string(), worldKind: worldKindSchema, reason: z.string() })),
})
export type WorldTemplateImportResult = z.infer<typeof worldTemplateImportResultSchema>
