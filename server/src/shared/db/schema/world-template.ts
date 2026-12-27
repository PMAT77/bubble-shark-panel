import { index, sqliteTable, text } from 'drizzle-orm/sqlite-core'

/** 全局共享的世界规则与生成预设模板库 */
export const worldTemplates = sqliteTable('world_templates', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  worldKind: text('world_kind').notNull(),
  worldgenPreset: text('worldgen_preset').notNull(),
  ruleOverridesJson: text('rule_overrides_json').notNull().default('{}'),
  worldgenOverridesJson: text('worldgen_overrides_json').notNull().default('{}'),
  createdBy: text('created_by').notNull().default(''),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, table => [
  index('world_templates_kind_updated_idx').on(table.worldKind, table.updatedAt),
])
