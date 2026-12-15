import { sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const systemSettings = sqliteTable('system_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at').notNull(),
})

/** 全局禁用 Mod 黑名单（跨实例阻止订阅、启用与本地导入） */
export const globalModBlacklist = sqliteTable('global_mod_blacklist', {
  workshopId: text('workshop_id').primaryKey(),
  modName: text('mod_name'),
  reason: text('reason').notNull().default(''),
  createdBy: text('created_by').notNull().default(''),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})
