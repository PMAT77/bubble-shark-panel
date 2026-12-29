import { z } from 'zod'
import type { PermissionKey } from '../constants/permissions'

export const mcpProfileSchema = z.enum(['readonly', 'safe-ops'])
export type McpProfile = z.infer<typeof mcpProfileSchema>

export const apiTokenInstanceScopeSchema = z.enum(['all', 'selected'])
export type ApiTokenInstanceScope = z.infer<typeof apiTokenInstanceScopeSchema>

/** 只读诊断令牌默认作用域（强制脱敏，无任何写能力） */
export const MCP_READONLY_SCOPES: readonly PermissionKey[] = [
  'console.monitor:read',
  'instance:read',
  'instance.console:read',
  'room:read',
  'world:read',
  'player:read',
  'mod:read',
  'backup:read',
  'schedule:read',
  'audit:read',
]

/** 安全运维令牌默认作用域（在只读基础上追加有限白名单动作，仍永久禁用高危/毁灭性操作） */
export const MCP_SAFE_OPS_SCOPES: readonly PermissionKey[] = [
  ...MCP_READONLY_SCOPES,
  'instance:lifecycle',
  'maintenance:write',
  'backup:create',
  'mod:toggle',
  'mod:install',
  'player:kick',
]

export const apiTokenItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  tokenPrefix: z.string(),
  mcpProfile: mcpProfileSchema,
  scopes: z.array(z.string()),
  instanceScope: apiTokenInstanceScopeSchema,
  instanceIds: z.array(z.string()),
  expiresAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  lastUsedIp: z.string().nullable(),
  revokedAt: z.string().nullable(),
  createdAt: z.string(),
})
export type ApiTokenItem = z.infer<typeof apiTokenItemSchema>

export const createApiTokenRequestSchema = z.object({
  name: z.string().trim().min(1, '请填写令牌名称').max(64, '令牌名称不能超过 64 个字符'),
  mcpProfile: mcpProfileSchema.default('readonly'),
  instanceScope: apiTokenInstanceScopeSchema.default('all'),
  instanceIds: z.array(z.string().trim().min(1)).max(200).default([]),
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
})
export type CreateApiTokenRequest = z.infer<typeof createApiTokenRequestSchema>

export const createApiTokenResponseSchema = z.object({
  token: apiTokenItemSchema,
  rawToken: z.string(),
})
export type CreateApiTokenResponse = z.infer<typeof createApiTokenResponseSchema>

export const mcpToolMetaSchema = z.object({
  name: z.string(),
  description: z.string(),
  profile: mcpProfileSchema,
})
export type McpToolMeta = z.infer<typeof mcpToolMetaSchema>

export const mcpConnectionInfoSchema = z.object({
  endpointPath: z.literal('/mcp'),
  protocolVersion: z.string(),
  readonlyTools: z.array(mcpToolMetaSchema),
  safeOpsTools: z.array(mcpToolMetaSchema),
  forbiddenActions: z.array(z.string()),
})
export type McpConnectionInfo = z.infer<typeof mcpConnectionInfoSchema>
