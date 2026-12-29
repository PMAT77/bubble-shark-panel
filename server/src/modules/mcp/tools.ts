import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ErrorCode } from '../../../../shared/constants/error-code'
import type { McpProfile, McpToolMeta } from '../../../../shared/contracts/api-token'
import {
  createBackupSummary,
  executeInstanceLifecycle,
  getHostMetricsSummary,
  getInstanceOverview,
  getRecentConsoleLogs,
  listBackupsSummary,
  listInstancesSummary,
  queryOperationAudit,
  sendSafeAnnouncement,
} from '../../domain/panel-capabilities'
import { resolveInstanceInstallPath } from '../../infra/game-adapter/dst/cluster-service'
import {
  getGameInstanceById,
  getInstanceModByWorkshopId,
  listGrantedInstanceIds,
  listScheduleTasks,
  updateInstanceModByWorkshopId,
} from '../../shared/db/index'
import { redactSensitiveText } from '../../shared/security/redactor'
import { collectAiDiagnosisContext } from '../ai/context-collector'
import { runLocalRulesDiagnosis } from '../ai/local-rules-engine'
import { AiReadonlyToolRunner } from '../ai/readonly-tools'
import { formatModBlacklistError, getBlacklistedWorkshopEntry } from '../mod/mod-blacklist-service'
import { syncInstanceModFilesFromDb } from '../mod/mod-file-sync-service'
import { checkInstanceModUpdates } from '../mod/mod-update-service'
import { runInstanceModAutoUpdate } from '../mod/mod-auto-update-service'
import { listInstanceMods } from '../../shared/db/index'
import { executePlayerKick, queryInstanceOnlineRoster } from '../player/index'
import { DB_BACKUP_INSTANCE_ID } from '../system/db-snapshot-service'
import type { AuthorizedContext } from '../system/auth'
import { resolveLocalDstInstance } from '../../shared/dst/local-dst-instance'

export const MCP_PROTOCOL_VERSION = '2025-03-26'
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-03-26', '2024-11-05'])

export const MCP_FORBIDDEN_ACTIONS: string[] = [
  '删除实例',
  '删除或恢复备份',
  '重置或回档世界',
  '读写任意宿主机或实例文件',
  '修改成员、角色或访问令牌',
  '检查或安装面板更新',
  '执行原始 Lua 或 Shell 指令',
]

export interface McpToolExecutionOutput {
  ok: boolean
  denied?: boolean
  text: string
  data?: unknown
}

interface McpToolDef {
  name: string
  description: string
  profile: McpProfile
  isWrite: boolean
  requiredPermission: string | readonly string[]
  requiresAllInstances?: boolean
  inputSchema: Record<string, unknown>
  execute: (params: {
    app: FastifyInstance
    auth: AuthorizedContext
    allowedInstanceIds: Set<string>
    args: unknown
  }) => Promise<McpToolExecutionOutput>
}

const instanceIdArg = z.object({
  instanceId: z.string().trim().min(1, '请提供 instanceId'),
})

const optionalInstanceIdArg = z.object({
  instanceId: z.string().trim().min(1).optional(),
})

const worldLogsArg = z.object({
  instanceId: z.string().trim().min(1),
  worldId: z.string().trim().min(1).max(64).default('master'),
  keyword: z.string().trim().max(80).optional(),
  tailLines: z.number().int().min(10).max(200).default(120),
})

const recentConsoleArg = z.object({
  instanceId: z.string().trim().min(1),
  lines: z.number().int().min(1).max(500).default(100),
})

const modDetailArg = z.object({
  instanceId: z.string().trim().min(1),
  workshopId: z.string().trim().regex(/^\d{1,16}$/, 'workshopId 须为纯数字'),
})

const auditArg = z.object({
  account: z.string().trim().max(80).optional(),
  limit: z.number().int().min(1).max(200).default(50),
})

const announcementArg = z.object({
  instanceId: z.string().trim().min(1),
  message: z.string().trim().min(1).max(300),
})

const createBackupArg = z.object({
  instanceId: z.string().trim().min(1),
  note: z.string().trim().max(200).optional(),
})

const toggleModArg = z.object({
  instanceId: z.string().trim().min(1),
  workshopId: z.string().trim().regex(/^\d{1,16}$/, 'workshopId 须为纯数字'),
  enabled: z.boolean(),
})

const kickPlayerArg = z.object({
  instanceId: z.string().trim().min(1),
  kuId: z.string().trim().min(1).max(128),
  worldId: z.string().trim().min(1).max(64).optional(),
})

const checkModUpdatesArg = z.object({
  instanceId: z.string().trim().min(1),
  force: z.boolean().optional(),
})

const triggerModUpdateArg = z.object({
  instanceId: z.string().trim().min(1),
  workshopIds: z.array(z.string().trim().regex(/^\d{1,16}$/)).max(128).optional(),
  restartWhenEmpty: z.boolean().optional(),
})

function hasRequiredPermission(auth: AuthorizedContext, required: string | readonly string[]): boolean {
  const granted = new Set(auth.permissions)
  if (Array.isArray(required)) {
    return required.some(perm => granted.has(perm))
  }
  return granted.has(required as string)
}

function redactPayloadText(value: unknown, installPath?: string | null): string {
  const raw = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  return redactSensitiveText(raw, {
    installPath,
    redactPlayerIds: true,
    redactPaths: true,
    redactPublicIps: true,
  }).text
}

function formatJsonResult(data: unknown, installPath?: string | null): McpToolExecutionOutput {
  return {
    ok: true,
    data,
    text: redactPayloadText(data, installPath),
  }
}

function deniedResult(message: string): McpToolExecutionOutput {
  return {
    ok: false,
    denied: true,
    text: `${ErrorCode.MCP_TOOL_FORBIDDEN}: ${message}`,
  }
}

function failResult(message: string): McpToolExecutionOutput {
  return {
    ok: false,
    text: redactSensitiveText(message).text,
  }
}

function assertInstanceAllowed(instanceId: string, allowedInstanceIds: Set<string>): boolean {
  return allowedInstanceIds.has(instanceId)
}

function operatorLabel(auth: AuthorizedContext): string {
  return auth.pat ? `${auth.user.account} [PAT:${auth.pat.name}]` : auth.user.account
}

function redactAuditParams(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactSensitiveText(value).text
  }
  if (Array.isArray(value)) {
    return value.map(item => redactAuditParams(item))
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactAuditParams(val)
    }
    return out
  }
  return value
}

async function computeAllowedInstanceIds(auth: AuthorizedContext): Promise<Set<string>> {
  const granted = await listGrantedInstanceIds(auth.user.id)
  if (auth.pat?.instanceScope === 'selected') {
    const scoped = new Set(auth.pat.instanceIds)
    return new Set(granted.filter(id => scoped.has(id)))
  }
  return new Set(granted)
}

const MCP_TOOLS: readonly McpToolDef[] = [
  // ── 只读诊断工具（13 项）─────────────────────────────────────────────────
  {
    name: 'list_instances',
    description: '只读列出当前令牌有权访问的 DST 实例摘要（不含敏感路径与凭据）。',
    profile: 'readonly',
    isWrite: false,
    requiredPermission: 'instance:read',
    inputSchema: { type: 'object', properties: {} },
    execute: async ({ allowedInstanceIds }) => {
      const items = (await listInstancesSummary()).filter(item => allowedInstanceIds.has(item.id))
      return formatJsonResult({ instances: items })
    },
  },
  {
    name: 'get_instance_overview',
    description: '只读获取指定实例的运行状态、端口与失败归因摘要。',
    profile: 'readonly',
    isWrite: false,
    requiredPermission: 'instance:read',
    inputSchema: {
      type: 'object',
      properties: { instanceId: { type: 'string', description: '实例 ID' } },
      required: ['instanceId'],
    },
    execute: async ({ allowedInstanceIds, args }) => {
      const parsed = instanceIdArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效：请提供有效的 instanceId')
      if (!assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const overview = await getInstanceOverview(parsed.data.instanceId)
      if (!overview) return failResult('实例不存在')
      return formatJsonResult(overview)
    },
  },
  {
    name: 'get_world_logs',
    description: '只读读取指定世界的 server_log.txt 尾部或关键词上下文（已强制脱敏）。',
    profile: 'readonly',
    isWrite: false,
    requiredPermission: 'instance.console:read',
    inputSchema: {
      type: 'object',
      properties: {
        instanceId: { type: 'string', description: '实例 ID' },
        worldId: { type: 'string', description: '世界 ID（默认 master）' },
        keyword: { type: 'string', description: '可选筛选关键词' },
        tailLines: { type: 'integer', description: '行数（10-200，默认 120）' },
      },
      required: ['instanceId'],
    },
    execute: async ({ allowedInstanceIds, args }) => {
      const parsed = worldLogsArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效')
      if (!assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const ctx = await collectAiDiagnosisContext(parsed.data.instanceId, {
        includeLogs: false,
        includeMods: false,
        includeConfig: false,
      })
      if (!ctx) return failResult('实例不存在')
      const runner = new AiReadonlyToolRunner({ ctx, webSearch: false, searchConfig: null })
      const res = await runner.execute('get_world_log_slice', {
        worldId: parsed.data.worldId,
        keyword: parsed.data.keyword,
        tailLines: parsed.data.tailLines,
      })
      return {
        ok: res.ok,
        text: redactPayloadText(res.content, ctx.installPath),
      }
    },
  },
  {
    name: 'get_recent_console_logs',
    description: '只读获取指定实例最近的面板内存控制台日志（已强制脱敏）。',
    profile: 'readonly',
    isWrite: false,
    requiredPermission: 'instance.console:read',
    inputSchema: {
      type: 'object',
      properties: {
        instanceId: { type: 'string', description: '实例 ID' },
        lines: { type: 'integer', description: '返回行数（1-500，默认 100）' },
      },
      required: ['instanceId'],
    },
    execute: async ({ allowedInstanceIds, args }) => {
      const parsed = recentConsoleArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效')
      if (!assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const instance = await getGameInstanceById(parsed.data.instanceId)
      if (!instance) return failResult('实例不存在')
      const result = await getRecentConsoleLogs(parsed.data.instanceId, parsed.data.lines)
      if (!result.ok) return failResult(result.message)
      return formatJsonResult(result, resolveInstanceInstallPath(instance))
    },
  },
  {
    name: 'get_cluster_and_world_config',
    description: '只读读取脱敏后的 cluster.ini 与各世界 server.ini 核心配置（绝不含令牌与密码）。',
    profile: 'readonly',
    isWrite: false,
    requiredPermission: ['room:read', 'world:read'],
    inputSchema: {
      type: 'object',
      properties: { instanceId: { type: 'string', description: '实例 ID' } },
      required: ['instanceId'],
    },
    execute: async ({ allowedInstanceIds, args }) => {
      const parsed = instanceIdArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效')
      if (!assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const ctx = await collectAiDiagnosisContext(parsed.data.instanceId, {
        includeLogs: false,
        includeMods: false,
        includeConfig: true,
      })
      if (!ctx) return failResult('实例不存在')
      const runner = new AiReadonlyToolRunner({ ctx, webSearch: false, searchConfig: null })
      const res = await runner.execute('get_cluster_and_world_config', {})
      return {
        ok: res.ok,
        text: redactPayloadText(res.content, ctx.installPath),
      }
    },
  },
  {
    name: 'list_instance_mods',
    description: '只读列出指定实例订阅的 Mod 清单、启用状态、加载顺序与黑名单命中情况。',
    profile: 'readonly',
    isWrite: false,
    requiredPermission: 'mod:read',
    inputSchema: {
      type: 'object',
      properties: { instanceId: { type: 'string', description: '实例 ID' } },
      required: ['instanceId'],
    },
    execute: async ({ allowedInstanceIds, args }) => {
      const parsed = instanceIdArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效')
      if (!assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const ctx = await collectAiDiagnosisContext(parsed.data.instanceId, {
        includeLogs: false,
        includeMods: true,
        includeConfig: false,
      })
      if (!ctx) return failResult('实例不存在')
      return formatJsonResult({ instanceId: parsed.data.instanceId, mods: ctx.mods }, ctx.installPath)
    },
  },
  {
    name: 'get_mod_detail',
    description: '只读查询单个创意工坊 Mod 在指定实例的安装状态与 modoverrides 配置片段。',
    profile: 'readonly',
    isWrite: false,
    requiredPermission: 'mod:read',
    inputSchema: {
      type: 'object',
      properties: {
        instanceId: { type: 'string', description: '实例 ID' },
        workshopId: { type: 'string', description: '创意工坊纯数字 ID' },
      },
      required: ['instanceId', 'workshopId'],
    },
    execute: async ({ allowedInstanceIds, args }) => {
      const parsed = modDetailArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效：workshopId 须为纯数字')
      if (!assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const ctx = await collectAiDiagnosisContext(parsed.data.instanceId, {
        includeLogs: false,
        includeMods: true,
        includeConfig: false,
      })
      if (!ctx) return failResult('实例不存在')
      const runner = new AiReadonlyToolRunner({ ctx, webSearch: false, searchConfig: null })
      const res = await runner.execute('get_mod_detail', { workshopId: parsed.data.workshopId })
      return {
        ok: res.ok,
        text: redactPayloadText(res.content, ctx.installPath),
      }
    },
  },
  {
    name: 'list_online_players',
    description: '只读查询指定实例当前各分片在线玩家（只读令牌会自动隐藏玩家 KU_ ID）。',
    profile: 'readonly',
    isWrite: false,
    requiredPermission: 'player:read',
    inputSchema: {
      type: 'object',
      properties: { instanceId: { type: 'string', description: '实例 ID' } },
      required: ['instanceId'],
    },
    execute: async ({ auth, allowedInstanceIds, args }) => {
      const parsed = instanceIdArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效')
      if (!assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const resolved = await resolveLocalDstInstance(parsed.data.instanceId, { id: 'mcp-players' } as never)
      if (!resolved.ok) return failResult(resolved.error.error || '实例不可用')
      const roster = await queryInstanceOnlineRoster(resolved.instance)
      const allowRawPlayerId = auth.pat?.mcpProfile === 'safe-ops' && hasRequiredPermission(auth, 'player:kick')
      if (allowRawPlayerId) {
        return {
          ok: true,
          data: roster,
          text: redactSensitiveText(JSON.stringify(roster, null, 2), {
            installPath: resolved.instance.installPath,
            redactPlayerIds: false,
            redactPaths: true,
            redactPublicIps: true,
          }).text,
        }
      }
      return formatJsonResult(roster, resolved.instance.installPath)
    },
  },
  {
    name: 'list_backups',
    description: '只读查询有权访问实例的备份列表（不返回宿主机绝对路径）。',
    profile: 'readonly',
    isWrite: false,
    requiredPermission: 'backup:read',
    inputSchema: {
      type: 'object',
      properties: { instanceId: { type: 'string', description: '可选实例 ID' } },
    },
    execute: async ({ allowedInstanceIds, args }) => {
      const parsed = optionalInstanceIdArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效')
      if (parsed.data.instanceId && !assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const rows = await listBackupsSummary(parsed.data.instanceId)
      const safeRows = rows
        .filter(item => allowedInstanceIds.has(item.instanceId))
        .map(({ filePath: _hiddenPath, ...rest }) => rest)
      return formatJsonResult({ backups: safeRows })
    },
  },
  {
    name: 'list_schedules',
    description: '只读查询计划任务列表。',
    profile: 'readonly',
    isWrite: false,
    requiredPermission: 'schedule:read',
    inputSchema: {
      type: 'object',
      properties: { instanceId: { type: 'string', description: '可选实例 ID' } },
    },
    execute: async ({ auth, allowedInstanceIds, args }) => {
      const parsed = optionalInstanceIdArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效')
      if (parsed.data.instanceId && !assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const all = await listScheduleTasks(parsed.data.instanceId)
      const allowGlobal = auth.pat?.instanceScope !== 'selected' && hasRequiredPermission(auth, 'settings:write')
      const items = all.filter(task => (allowGlobal && task.instanceId === DB_BACKUP_INSTANCE_ID) || allowedInstanceIds.has(task.instanceId))
      return formatJsonResult({ schedules: items })
    },
  },
  {
    name: 'get_host_metrics',
    description: '只读获取宿主机 CPU、内存与磁盘使用摘要。',
    profile: 'readonly',
    isWrite: false,
    requiredPermission: 'console.monitor:read',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => {
      return formatJsonResult(getHostMetricsSummary())
    },
  },
  {
    name: 'run_local_diagnostics',
    description: '基于面板本地规则对指定实例执行一键健康体检与报错归因（已强制脱敏）。',
    profile: 'readonly',
    isWrite: false,
    requiredPermission: 'instance:read',
    inputSchema: {
      type: 'object',
      properties: { instanceId: { type: 'string', description: '实例 ID' } },
      required: ['instanceId'],
    },
    execute: async ({ allowedInstanceIds, args }) => {
      const parsed = instanceIdArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效')
      if (!assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const ctx = await collectAiDiagnosisContext(parsed.data.instanceId, {
        includeLogs: true,
        includeMods: true,
        includeConfig: true,
      })
      if (!ctx) return failResult('实例不存在')
      const report = runLocalRulesDiagnosis(ctx)
      return formatJsonResult(report, ctx.installPath)
    },
  },
  {
    name: 'get_operation_audit',
    description: '只读查询面板操作审计记录（仅限全实例范围令牌，不暴露宿主机路径）。',
    profile: 'readonly',
    isWrite: false,
    requiredPermission: 'audit:read',
    requiresAllInstances: true,
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: '可选账号筛选' },
        limit: { type: 'integer', description: '返回条数（1-200，默认 50）' },
      },
    },
    execute: async ({ args }) => {
      const parsed = auditArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效')
      const result = queryOperationAudit({ account: parsed.data.account, limit: parsed.data.limit })
      const records = result.records.map(record => ({
        ...record,
        params: redactAuditParams(record.params),
      }))
      return formatJsonResult({ records })
    },
  },

  // ── 安全运维工具（7 项，仅 safe-ops 档位）────────────────────────────────
  {
    name: 'start_instance',
    description: '启动指定实例（被内存保护锁定的实例会被强制拒绝）。',
    profile: 'safe-ops',
    isWrite: true,
    requiredPermission: 'instance:lifecycle',
    inputSchema: {
      type: 'object',
      properties: { instanceId: { type: 'string', description: '实例 ID' } },
      required: ['instanceId'],
    },
    execute: async ({ app, allowedInstanceIds, args }) => {
      const parsed = instanceIdArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效')
      if (!assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const res = await executeInstanceLifecycle(app, parsed.data.instanceId, 'start')
      return res.ok ? formatJsonResult(res) : failResult(res.message)
    },
  },
  {
    name: 'stop_instance',
    description: '安全停止指定实例。',
    profile: 'safe-ops',
    isWrite: true,
    requiredPermission: 'instance:lifecycle',
    inputSchema: {
      type: 'object',
      properties: { instanceId: { type: 'string', description: '实例 ID' } },
      required: ['instanceId'],
    },
    execute: async ({ app, allowedInstanceIds, args }) => {
      const parsed = instanceIdArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效')
      if (!assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const res = await executeInstanceLifecycle(app, parsed.data.instanceId, 'stop')
      return res.ok ? formatJsonResult(res) : failResult(res.message)
    },
  },
  {
    name: 'restart_instance',
    description: '重启指定实例（被内存保护锁定的实例会被强制拒绝）。',
    profile: 'safe-ops',
    isWrite: true,
    requiredPermission: 'instance:lifecycle',
    inputSchema: {
      type: 'object',
      properties: { instanceId: { type: 'string', description: '实例 ID' } },
      required: ['instanceId'],
    },
    execute: async ({ app, allowedInstanceIds, args }) => {
      const parsed = instanceIdArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效')
      if (!assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const res = await executeInstanceLifecycle(app, parsed.data.instanceId, 'restart')
      return res.ok ? formatJsonResult(res) : failResult(res.message)
    },
  },
  {
    name: 'send_game_announcement',
    description: '向运行中实例发送安全转义后的全服公告（禁止原始 Lua 指令）。',
    profile: 'safe-ops',
    isWrite: true,
    requiredPermission: 'maintenance:write',
    inputSchema: {
      type: 'object',
      properties: {
        instanceId: { type: 'string', description: '实例 ID' },
        message: { type: 'string', description: '公告正文（最多 300 字符）' },
      },
      required: ['instanceId', 'message'],
    },
    execute: async ({ allowedInstanceIds, args }) => {
      const parsed = announcementArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效：请提供 instanceId 与 1-300 字公告内容')
      if (!assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const res = await sendSafeAnnouncement(parsed.data.instanceId, parsed.data.message)
      return res.ok ? formatJsonResult(res) : failResult(res.message)
    },
  },
  {
    name: 'create_backup',
    description: '为指定实例手动创建一次存档备份（不提供删除或恢复备份）。',
    profile: 'safe-ops',
    isWrite: true,
    requiredPermission: 'backup:create',
    inputSchema: {
      type: 'object',
      properties: {
        instanceId: { type: 'string', description: '实例 ID' },
        note: { type: 'string', description: '可选备份备注（最多 200 字）' },
      },
      required: ['instanceId'],
    },
    execute: async ({ auth, allowedInstanceIds, args }) => {
      const parsed = createBackupArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效')
      if (!assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const res = await createBackupSummary({
        instanceId: parsed.data.instanceId,
        note: parsed.data.note,
        createdBy: operatorLabel(auth),
      })
      return res.ok ? formatJsonResult(res) : failResult(res.message ?? '创建备份失败')
    },
  },
  {
    name: 'toggle_instance_mod',
    description: '启用或禁用指定实例中已下载就绪的 Mod 并同步配置（命中全局黑名单时拒绝启用）。',
    profile: 'safe-ops',
    isWrite: true,
    requiredPermission: 'mod:toggle',
    inputSchema: {
      type: 'object',
      properties: {
        instanceId: { type: 'string', description: '实例 ID' },
        workshopId: { type: 'string', description: '创意工坊纯数字 ID' },
        enabled: { type: 'boolean', description: 'true 启用，false 禁用' },
      },
      required: ['instanceId', 'workshopId', 'enabled'],
    },
    execute: async ({ allowedInstanceIds, args }) => {
      const parsed = toggleModArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效')
      if (!assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const instance = await getGameInstanceById(parsed.data.instanceId)
      if (!instance) return failResult('实例不存在')
      const mod = await getInstanceModByWorkshopId(parsed.data.instanceId, parsed.data.workshopId)
      if (!mod) return failResult('Mod 不存在')
      if (mod.installStatus !== 'ready') return failResult('Mod 尚未下载完成，无法切换开关')
      if (parsed.data.enabled) {
        const blacklisted = await getBlacklistedWorkshopEntry(parsed.data.workshopId)
        if (blacklisted) return failResult(formatModBlacklistError(blacklisted))
      }
      const updated = await updateInstanceModByWorkshopId(parsed.data.instanceId, parsed.data.workshopId, {
        enabled: parsed.data.enabled,
      })
      if (!updated) return failResult('Mod 状态更新失败')
      await syncInstanceModFilesFromDb(parsed.data.instanceId, resolveInstanceInstallPath(instance))
      return formatJsonResult({
        saved: true,
        instanceId: parsed.data.instanceId,
        workshopId: parsed.data.workshopId,
        enabled: updated.enabled,
      })
    },
  },
  {
    name: 'kick_player',
    description: '将指定玩家踢出运行中的 DST 房间并复查结果（仅 safe-ops 档位可用）。',
    profile: 'safe-ops',
    isWrite: true,
    requiredPermission: 'player:kick',
    inputSchema: {
      type: 'object',
      properties: {
        instanceId: { type: 'string', description: '实例 ID' },
        kuId: { type: 'string', description: '玩家 ID' },
        worldId: { type: 'string', description: '可选指定世界 ID' },
      },
      required: ['instanceId', 'kuId'],
    },
    execute: async ({ app, allowedInstanceIds, args }) => {
      const parsed = kickPlayerArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效')
      if (!assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const res = await executePlayerKick({
        instanceId: parsed.data.instanceId,
        kuId: parsed.data.kuId,
        requestedWorld: parsed.data.worldId,
        logger: app.log,
      })
      return res.ok ? formatJsonResult(res) : failResult(res.message)
    },
  },
  {
    name: 'check_instance_mod_updates',
    description: '只读检查指定 DST 实例已订阅 Mod 是否有工坊新版本，并返回钉版状态。',
    profile: 'readonly',
    isWrite: false,
    requiredPermission: 'mod:read',
    inputSchema: {
      type: 'object',
      properties: {
        instanceId: { type: 'string', description: '实例 ID' },
        force: { type: 'boolean', description: '是否强制忽略缓存向 Steam 重查（默认 false）' },
      },
      required: ['instanceId'],
    },
    execute: async ({ allowedInstanceIds, args }) => {
      const parsed = checkModUpdatesArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效')
      if (!assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const instance = await getGameInstanceById(parsed.data.instanceId)
      if (!instance) return failResult('实例不存在')
      const installPath = resolveInstanceInstallPath(instance)
      if (!installPath) return failResult('实例安装目录未就绪')
      const outcome = await checkInstanceModUpdates({
        instanceId: instance.id,
        installPath,
        force: parsed.data.force === true,
      })
      const mods = await listInstanceMods(instance.id)
      const pinnedById = new Map(mods.map(mod => [mod.workshopId, Boolean(mod.pinned)]))
      return formatJsonResult({
        instanceId: outcome.instanceId,
        checkedAt: outcome.checkedAt,
        upstreamOk: outcome.upstreamOk,
        message: outcome.message,
        summary: outcome.summary,
        items: outcome.items.map(item => ({
          ...item,
          pinned: pinnedById.get(item.workshopId) ?? false,
        })),
      }, installPath)
    },
  },
  {
    name: 'trigger_instance_mod_update',
    description: '安全触发一次指定 DST 实例的 Mod 检查与下载更新（自动跳过钉版与黑名单，运行中仅在确认无人时重启生效；仅 safe-ops 档位可用）。',
    profile: 'safe-ops',
    isWrite: true,
    requiredPermission: 'mod:install',
    inputSchema: {
      type: 'object',
      properties: {
        instanceId: { type: 'string', description: '实例 ID' },
        workshopIds: { type: 'array', items: { type: 'string' }, description: '可选仅更新指定工坊 ID 列表' },
        restartWhenEmpty: { type: 'boolean', description: '下载完成后无人时是否自动重启生效（默认 true）' },
      },
      required: ['instanceId'],
    },
    execute: async ({ app, allowedInstanceIds, args }) => {
      const parsed = triggerModUpdateArg.safeParse(args ?? {})
      if (!parsed.success) return failResult('参数无效')
      if (!assertInstanceAllowed(parsed.data.instanceId, allowedInstanceIds)) {
        return deniedResult('没有该实例的访问权限')
      }
      const res = await runInstanceModAutoUpdate(app, parsed.data.instanceId, {
        trigger: 'mcp',
        forceCheck: true,
        workshopIds: parsed.data.workshopIds,
        restartWhenEmpty: parsed.data.restartWhenEmpty,
      })
      return formatJsonResult({
        outcome: res.outcome,
        message: res.message,
        updatedWorkshopIds: res.updatedWorkshopIds,
        skippedPinnedIds: res.skippedPinnedIds,
        status: res.state.status,
      })
    },
  },
]

const TOOL_BY_NAME = new Map(MCP_TOOLS.map(tool => [tool.name, tool]))

export function listMcpToolsMeta(): { readonlyTools: McpToolMeta[], safeOpsTools: McpToolMeta[] } {
  const readonlyTools: McpToolMeta[] = []
  const safeOpsTools: McpToolMeta[] = []
  for (const tool of MCP_TOOLS) {
    const meta: McpToolMeta = {
      name: tool.name,
      description: tool.description,
      profile: tool.profile,
    }
    if (tool.profile === 'readonly') readonlyTools.push(meta)
    else safeOpsTools.push(meta)
  }
  return { readonlyTools, safeOpsTools }
}

function canUseTool(tool: McpToolDef, auth: AuthorizedContext): boolean {
  const profile = auth.pat?.mcpProfile ?? 'readonly'
  if (tool.profile === 'safe-ops' && profile !== 'safe-ops') {
    return false
  }
  if (tool.requiresAllInstances && auth.pat?.instanceScope === 'selected') {
    return false
  }
  return hasRequiredPermission(auth, tool.requiredPermission)
}

export function listVisibleMcpTools(auth: AuthorizedContext): Array<{
  name: string
  description: string
  inputSchema: Record<string, unknown>
}> {
  return MCP_TOOLS
    .filter(tool => canUseTool(tool, auth))
    .map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }))
}

export function isMcpWriteTool(name: string): boolean {
  const tool = TOOL_BY_NAME.get(name)
  return tool ? tool.isWrite : true
}

export async function invokeMcpTool(params: {
  app: FastifyInstance
  auth: AuthorizedContext
  name: string
  args: unknown
}): Promise<McpToolExecutionOutput & { isWrite: boolean }> {
  const tool = TOOL_BY_NAME.get(params.name)
  if (!tool) {
    return {
      ...deniedResult(`工具 ${params.name} 未注册或被永久禁止`),
      isWrite: true,
    }
  }
  if (!canUseTool(tool, params.auth)) {
    return {
      ...deniedResult(`当前令牌档位或权限无权调用 ${params.name}`),
      isWrite: tool.isWrite,
    }
  }
  const allowedInstanceIds = await computeAllowedInstanceIds(params.auth)
  const output = await tool.execute({
    app: params.app,
    auth: params.auth,
    allowedInstanceIds,
    args: params.args,
  })
  return {
    ...output,
    isWrite: tool.isWrite,
  }
}
