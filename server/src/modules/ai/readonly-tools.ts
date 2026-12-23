import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import type { AiChatContextOptions, AiCitationDto } from '../../../../shared/contracts/ai'
import { DEFAULT_AI_CONTEXT_OPTIONS } from '../../../../shared/contracts/ai'
import { resolveClusterPaths } from '../../infra/game-adapter/dst/cluster-service'
import { fetchWorkshopFileDetail } from '../../infra/game-adapter/dst/steam-workshop'
import { readInstanceWorldRegistry, resolveWorldDirectory } from '../../infra/game-adapter/dst/world-registry'
import type { DbAiSearchConfigRaw } from '../../shared/db/ai-repository'
import type { AiCollectedContext } from './context-collector'
import { readTailFileSafe } from './context-collector'
import { redactAiText } from './redactor'
import { executeAiWebSearch, isAiSearchConfigReady } from './web-search'

const MAX_TOOL_OUTPUT_CHARS = 10_000
const MAX_WEB_SEARCH_CALLS_PER_TURN = 2

export interface AiToolSchemaDefinition {
  name: string
  label: string
  description: string
  parameters: Record<string, unknown>
}

export interface AiToolExecutionResult {
  content: string
  ok: boolean
  summary: string
  citations: AiCitationDto[]
}

const getWorldLogSliceArgs = z.object({
  worldId: z.string().trim().min(1).max(64),
  keyword: z.string().trim().max(80).optional(),
  tailLines: z.number().int().min(10).max(200).default(120),
})

const getModDetailArgs = z.object({
  workshopId: z.string().trim().regex(/^\d{1,16}$/, 'workshopId 须为纯数字'),
})

const lookupWorkshopModOnlineArgs = z.object({
  workshopId: z.string().trim().regex(/^\d{1,16}$/, 'workshopId 须为纯数字'),
})

const webSearchArgs = z.object({
  query: z.string().trim().min(2).max(140),
})

export function buildAiReadonlyToolDefinitions(options: {
  webSearch: boolean
  searchConfig: DbAiSearchConfigRaw | null
}): AiToolSchemaDefinition[] {
  const defs: AiToolSchemaDefinition[] = [
    {
      name: 'get_world_log_slice',
      label: '读取世界日志切片',
      description: '只读读取指定世界（如 master / caves）的 server_log.txt 尾部或包含关键词的上下文。',
      parameters: {
        type: 'object',
        properties: {
          worldId: { type: 'string', description: '世界 ID，例如 master 或 caves' },
          keyword: { type: 'string', description: '可选筛选关键词，例如 LUA ERROR 或某 workshop ID' },
          tailLines: { type: 'integer', description: '返回行数（10–200，默认 120）' },
        },
        required: ['worldId'],
      },
    },
    {
      name: 'get_mod_detail',
      label: '查询 Mod 本地状态与配置',
      description: '只读查询指定 workshopId 在本实例的安装/启用/黑名单状态与 modoverrides 配置。',
      parameters: {
        type: 'object',
        properties: {
          workshopId: { type: 'string', description: '创意工坊 Mod ID（纯数字）' },
        },
        required: ['workshopId'],
      },
    },
    {
      name: 'get_cluster_and_world_config',
      label: '读取脱敏房间与世界配置',
      description: '只读读取脱敏后的 cluster.ini 与各世界 server.ini 核心字段（不含令牌与密码）。',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'get_host_and_port_health',
      label: '检查内存与端口状态',
      description: '只读查询宿主机可用内存、运行模式以及本实例端口冲突检查结果。',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  ]

  if (options.webSearch) {
    defs.push({
      name: 'lookup_workshop_mod_online',
      label: '在线查证 Steam 创意工坊',
      description: '联网查询指定 Steam 创意工坊 Mod 的最新更新时间、前置依赖、作者说明与标签。',
      parameters: {
        type: 'object',
        properties: {
          workshopId: { type: 'string', description: '创意工坊 Mod ID（纯数字）' },
        },
        required: ['workshopId'],
      },
    })
    if (isAiSearchConfigReady(options.searchConfig)) {
      defs.push({
        name: 'web_search',
        label: '全网检索故障资料',
        description: '联网搜索 Don\'t Starve Together 报错或 Mod 冲突解法（单轮最多调用 2 次）。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '精炼搜索词，建议附带 DST 或报错关键词' },
          },
          required: ['query'],
        },
      })
    }
  }
  return defs
}

function truncateToolOutput(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text
  return `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n…（工具输出已截断）`
}

function stripSensitiveIniLines(raw: string): string {
  return raw
    .split(/\r?\n/)
    .filter(line => !/^\s*(?:cluster_token|cluster_password|server_password|password)\s*=/i.test(line))
    .join('\n')
}

export class AiReadonlyToolRunner {
  private readonly ctx: AiCollectedContext
  private readonly contextOptions: AiChatContextOptions
  private readonly webSearchAllowed: boolean
  private readonly searchConfig: DbAiSearchConfigRaw | null
  private webSearchCalls = 0

  constructor(params: {
    ctx: AiCollectedContext
    contextOptions?: Partial<AiChatContextOptions>
    webSearch: boolean
    searchConfig: DbAiSearchConfigRaw | null
  }) {
    this.ctx = params.ctx
    this.contextOptions = {
      ...DEFAULT_AI_CONTEXT_OPTIONS,
      ...params.contextOptions,
    }
    this.webSearchAllowed = params.webSearch
    this.searchConfig = params.searchConfig
  }

  private redact(text: string): string {
    return redactAiText(text, {
      installPath: this.ctx.installPath,
      redactPlayerIds: this.contextOptions.redactPlayerIds,
      redactPaths: this.contextOptions.redactPaths,
      redactPublicIps: this.contextOptions.redactPublicIps,
    }).text
  }

  async execute(name: string, rawArgs: unknown): Promise<AiToolExecutionResult> {
    try {
      switch (name) {
        case 'get_world_log_slice': {
          const parsed = getWorldLogSliceArgs.safeParse(rawArgs ?? {})
          if (!parsed.success) {
            return { ok: false, summary: '参数无效', content: '参数无效：请提供有效的 worldId', citations: [] }
          }
          const registry = readInstanceWorldRegistry(this.ctx.instance.id, this.ctx.installPath)
          const targetWorld = registry.worlds.find(w => w.id === parsed.data.worldId)
          if (!targetWorld) {
            return {
              ok: false,
              summary: `未找到世界 ${parsed.data.worldId}`,
              content: `未找到世界 ${parsed.data.worldId}，可用世界：${registry.worlds.map(w => w.id).join(', ')}`,
              citations: [],
            }
          }
          const logPath = path.join(resolveWorldDirectory(this.ctx.installPath, targetWorld), 'server_log.txt')
          if (!fs.existsSync(logPath)) {
            return { ok: true, summary: '日志文件尚不存在', content: '该世界尚未生成 server_log.txt', citations: [] }
          }
          const tail = readTailFileSafe(logPath, 256 * 1024) ?? ''
          const lines = tail.split(/\r?\n/)
          let output: string
          if (parsed.data.keyword) {
            const kw = parsed.data.keyword.toLowerCase()
            const hitSet = new Set<number>()
            for (let i = 0; i < lines.length; i += 1) {
              if ((lines[i] ?? '').toLowerCase().includes(kw)) {
                for (let j = Math.max(0, i - 3); j <= Math.min(lines.length - 1, i + 8); j += 1) {
                  hitSet.add(j)
                }
              }
            }
            const picked = [...hitSet].sort((a, b) => a - b).slice(-parsed.data.tailLines)
            output = picked.length > 0
              ? picked.map(i => lines[i] ?? '').join('\n')
              : `未在最近日志中命中关键词「${parsed.data.keyword}」`
          }
          else {
            output = lines.slice(-parsed.data.tailLines).join('\n')
          }
          return {
            ok: true,
            summary: `读取 ${targetWorld.displayName} ${output.split(/\r?\n/).length} 行`,
            content: truncateToolOutput(this.redact(output)),
            citations: [],
          }
        }

        case 'get_mod_detail': {
          const parsed = getModDetailArgs.safeParse(rawArgs ?? {})
          if (!parsed.success) {
            return { ok: false, summary: 'workshopId 无效', content: '参数无效：workshopId 须为纯数字', citations: [] }
          }
          const mod = this.ctx.mods.find(item => item.workshopId === parsed.data.workshopId)
          const blacklist = this.ctx.blacklistedMap.get(parsed.data.workshopId)
          const lines: string[] = [
            `Mod ID: ${parsed.data.workshopId}`,
            mod
              ? `本地记录: 「${mod.name}」 enabled=${mod.enabled} loadOrder=${mod.loadOrder} installStatus=${mod.installStatus} stale=${mod.loadedCopyStale} err=${mod.installError ?? '无'}`
              : '本地记录: 未在本实例订阅列表中找到',
            blacklist
              ? `黑名单: 命中（原因：${blacklist.reason || '未填写'}）`
              : '黑名单: 未命中',
          ]
          // 尝试读取 master modoverrides.lua 中的相关配置片段
          try {
            const registry = readInstanceWorldRegistry(this.ctx.instance.id, this.ctx.installPath)
            const master = registry.worlds.find(w => w.role === 'master') ?? registry.worlds[0]
            if (master) {
              const overridesPath = path.join(resolveWorldDirectory(this.ctx.installPath, master), 'modoverrides.lua')
              if (fs.existsSync(overridesPath)) {
                const rawOverrides = fs.readFileSync(overridesPath, 'utf8')
                const marker = `workshop-${parsed.data.workshopId}`
                const idx = rawOverrides.indexOf(marker)
                if (idx >= 0) {
                  lines.push(`modoverrides.lua 片段:\n${rawOverrides.slice(Math.max(0, idx - 20), idx + 1200)}`)
                }
              }
            }
          }
          catch {
            // 忽略配置文件读取失败
          }
          return {
            ok: true,
            summary: mod ? `已读取 ${mod.name}` : `未订阅 ${parsed.data.workshopId}`,
            content: truncateToolOutput(this.redact(lines.join('\n'))),
            citations: [],
          }
        }

        case 'get_cluster_and_world_config': {
          const parts: string[] = []
          try {
            const { clusterIniPath } = resolveClusterPaths(this.ctx.installPath)
            if (fs.existsSync(clusterIniPath)) {
              parts.push(`[cluster.ini（已脱敏）]\n${stripSensitiveIniLines(fs.readFileSync(clusterIniPath, 'utf8'))}`)
            }
            const registry = readInstanceWorldRegistry(this.ctx.instance.id, this.ctx.installPath)
            for (const world of registry.worlds.slice(0, 8)) {
              const iniPath = path.join(resolveWorldDirectory(this.ctx.installPath, world), 'server.ini')
              if (fs.existsSync(iniPath)) {
                parts.push(`[${world.id}/server.ini]\n${stripSensitiveIniLines(fs.readFileSync(iniPath, 'utf8'))}`)
              }
            }
          }
          catch {
            // 忽略读异常
          }
          const content = parts.length > 0 ? this.redact(parts.join('\n\n')) : '暂无可读取的配置文件'
          return {
            ok: true,
            summary: `已读取 ${parts.length} 份配置`,
            content: truncateToolOutput(content),
            citations: [],
          }
        }

        case 'get_host_and_port_health': {
          const mem = this.ctx.hostMemory
          const report = [
            `运行模式: ${this.ctx.runtimeMode}`,
            `实例状态: ${this.ctx.instance.status}`,
            `主端口: ${this.ctx.instance.gamePort ?? '未分配'}`,
            `同节点运行中实例端口重叠: ${this.ctx.overlappingPorts.length > 0 ? this.ctx.overlappingPorts.join(', ') : '无'}`,
            `宿主机 UDP 端口占用: ${this.ctx.runtimeMode === 'docker' || this.ctx.instance.status === 'running' ? '当前模式跳过试绑以避免误报' : (this.ctx.hostPortConflicts.length > 0 ? this.ctx.hostPortConflicts.join(', ') : '无')}`,
            `宿主机内存: 总计 ${mem?.totalMb ?? '未知'} MiB / 可用 ${mem?.availableMb ?? '未知'} MiB / Swap 剩余 ${mem?.swapFreeMb ?? '未知'} MiB`,
            `估算规划内存下界: ${this.ctx.estimatedRequiredMemoryMb} MiB（基于 ${this.ctx.summary.enabledModCount} 个启用 Mod）`,
          ].join('\n')
          return {
            ok: true,
            summary: '已刷新资源与端口状态',
            content: report,
            citations: [],
          }
        }

        case 'lookup_workshop_mod_online': {
          if (!this.webSearchAllowed) {
            return { ok: false, summary: '未开启联网', content: '当前未开启联网搜索，无法查询 Steam 工坊', citations: [] }
          }
          const parsed = lookupWorkshopModOnlineArgs.safeParse(rawArgs ?? {})
          if (!parsed.success) {
            return { ok: false, summary: 'workshopId 无效', content: '参数无效：workshopId 须为纯数字', citations: [] }
          }
          const detail = await fetchWorkshopFileDetail(parsed.data.workshopId)
          const title = detail.title || `workshop-${parsed.data.workshopId}`
          const desc = (detail.description ?? '').replace(/\s+/g, ' ').slice(0, 1000)
          const text = [
            `工坊标题: ${title}`,
            `工坊地址: ${detail.detailUrl}`,
            `更新时间: ${detail.updatedAt ?? '未知'}`,
            `作者: ${detail.creatorName ?? '未知'}`,
            `标签: ${(detail.tags ?? []).join(', ') || '无'}`,
            `简介摘要: ${desc || '无'}`,
          ].join('\n')
          return {
            ok: true,
            summary: `已查询工坊：${title}`,
            content: truncateToolOutput(this.redact(text)),
            citations: [{
              title: `Steam 工坊 · ${title}`,
              url: detail.detailUrl,
              source: 'workshop',
            }],
          }
        }

        case 'web_search': {
          if (!this.webSearchAllowed || !this.searchConfig || !isAiSearchConfigReady(this.searchConfig)) {
            return { ok: false, summary: '联网搜索未启用', content: '未开启联网或未配置外部搜索引擎', citations: [] }
          }
          if (this.webSearchCalls >= MAX_WEB_SEARCH_CALLS_PER_TURN) {
            return { ok: false, summary: '已达单轮搜索上限', content: '本轮全网搜索次数已达上限（2 次），请基于已有资料给出结论', citations: [] }
          }
          const parsed = webSearchArgs.safeParse(rawArgs ?? {})
          if (!parsed.success) {
            return { ok: false, summary: '搜索词无效', content: '请提供 2–140 字的搜索词', citations: [] }
          }
          this.webSearchCalls += 1
          const results = await executeAiWebSearch(parsed.data.query, this.searchConfig)
          if (results.length === 0) {
            return { ok: true, summary: '无搜索结果', content: `未检索到与「${parsed.data.query}」相关的结果`, citations: [] }
          }
          const formatted = results
            .map((item, idx) => `${idx + 1}. ${item.title}\n   URL: ${item.url}\n   摘要: ${item.snippet}`)
            .join('\n')
          return {
            ok: true,
            summary: `检索到 ${results.length} 条结果`,
            content: truncateToolOutput(this.redact(formatted)),
            citations: results.map(item => ({
              title: item.title,
              url: item.url,
              source: 'web' as const,
            })),
          }
        }

        default:
          return { ok: false, summary: '未知工具', content: `未注册的只读工具：${name}`, citations: [] }
      }
    }
    catch (error) {
      const msg = error instanceof Error ? error.message : '工具执行失败'
      return {
        ok: false,
        summary: msg.slice(0, 60),
        content: this.redact(`工具执行失败：${msg}`),
        citations: [],
      }
    }
  }
}
