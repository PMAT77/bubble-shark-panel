import { index, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core'

/** 面板级自定义 AI 模型档案（api_key 仅服务端读取，对外接口永不明文返回） */
export const aiModelProfiles = sqliteTable('ai_model_profiles', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  presetId: text('preset_id').notNull().default('custom'),
  protocol: text('protocol').notNull(),
  baseUrl: text('base_url').notNull(),
  apiKey: text('api_key').notNull().default(''),
  model: text('model').notNull(),
  allowLocalAddress: integer('allow_local_address').notNull().default(0),
  useSystemProxy: integer('use_system_proxy').notNull().default(1),
  enableToolCalling: integer('enable_tool_calling').notNull().default(1),
  temperature: real('temperature').notNull().default(0.2),
  isDefault: integer('is_default').notNull().default(0),
  enabled: integer('enabled').notNull().default(1),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

/** AI 诊断会话（按 userId + instanceId 严格隔离） */
export const aiChatSessions = sqliteTable('ai_chat_sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  instanceId: text('instance_id').notNull(),
  title: text('title').notNull(),
  mode: text('mode').notNull().default('local'),
  profileId: text('profile_id'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, table => [
  index('idx_ai_chat_sessions_owner').on(table.userId, table.instanceId, table.updatedAt),
  index('idx_ai_chat_sessions_instance').on(table.instanceId),
])

/** AI 诊断消息记录 */
export const aiChatMessages = sqliteTable('ai_chat_messages', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  role: text('role').notNull(),
  content: text('content').notNull(),
  metaJson: text('meta_json').notNull().default('{}'),
  createdAt: text('created_at').notNull(),
}, table => [
  index('idx_ai_chat_messages_session').on(table.sessionId, table.createdAt),
])
