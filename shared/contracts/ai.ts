import { z } from 'zod'

/** 支持的大模型接口协议 */
export const aiProtocolSchema = z.enum(['openai-compatible', 'anthropic', 'gemini'])
export type AiProtocol = z.infer<typeof aiProtocolSchema>

/** 支持的可选外部联网搜索引擎 */
export const aiSearchProviderSchema = z.enum(['none', 'tavily', 'bocha', 'brave', 'searxng'])
export type AiSearchProvider = z.infer<typeof aiSearchProviderSchema>

/** 本地离线诊断模式保留的模型 ID */
export const AI_LOCAL_PROFILE_ID = 'local'

/** 厂商预设模板 DTO */
export interface AiProviderPresetDto {
  id: string
  name: string
  protocol: AiProtocol
  defaultBaseUrl: string
  dockerBaseUrl?: string
  suggestedModels: string[]
  isFreeTierAvailable: boolean
  allowLocalAddressDefault: boolean
  useSystemProxyDefault: boolean
  docHint: string
}

/** 管理员可见的模型档案 DTO（绝不包含 apiKey 明文） */
export interface AiModelProfileDto {
  id: string
  name: string
  presetId: string
  protocol: AiProtocol
  baseUrl: string
  hasApiKey: boolean
  apiKeyMasked: string
  model: string
  allowLocalAddress: boolean
  useSystemProxy: boolean
  enableToolCalling: boolean
  temperature: number
  isDefault: boolean
  enabled: boolean
  createdAt: string
  updatedAt: string
}

/** 普通诊断用户可见的精简模型选项（不暴露 baseUrl 与密钥信息） */
export interface AiModelOptionDto {
  id: string
  name: string
  model: string
  protocol: AiProtocol
  isDefault: boolean
  supportsNativeWebSearch: boolean
}

/** 联网搜索配置 DTO（脱敏） */
export interface AiSearchConfigDto {
  provider: AiSearchProvider
  baseUrl: string
  hasApiKey: boolean
  apiKeyMasked: string
  allowLocalAddress: boolean
  useSystemProxy: boolean
  enabled: boolean
}

/** AI 诊断能力探测结果（供悬浮对话窗口消费） */
export interface AiCapabilitiesDto {
  runtimeMode: string
  models: AiModelOptionDto[]
  searchConfigured: boolean
  searchProviderLabel: string
  workshopOnlineSupported: boolean
}

export const saveAiModelProfileSchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  name: z.string().trim().min(1, '请填写档案名称').max(60),
  presetId: z.string().trim().max(40).default('custom'),
  protocol: aiProtocolSchema,
  baseUrl: z.string().trim().min(1, '请填写接口地址').max(500),
  apiKey: z.string().max(500).optional(),
  clearApiKey: z.boolean().optional(),
  model: z.string().trim().min(1, '请填写模型名称').max(160),
  allowLocalAddress: z.boolean().default(false),
  useSystemProxy: z.boolean().default(true),
  enableToolCalling: z.boolean().default(true),
  temperature: z.number().finite().min(0).max(2).default(0.2),
  isDefault: z.boolean().default(false),
  enabled: z.boolean().default(true),
})
export type SaveAiModelProfileInput = z.infer<typeof saveAiModelProfileSchema>

export const deleteAiModelProfileSchema = z.object({
  id: z.string().trim().min(1).max(80),
})

export const testAiModelProfileSchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  protocol: aiProtocolSchema.optional(),
  baseUrl: z.string().trim().max(500).optional(),
  apiKey: z.string().max(500).optional(),
  model: z.string().trim().max(160).optional(),
  allowLocalAddress: z.boolean().optional(),
  useSystemProxy: z.boolean().optional(),
})
export type TestAiModelProfileInput = z.infer<typeof testAiModelProfileSchema>

export interface AiTestResultDto {
  ok: boolean
  latencyMs: number
  message: string
  replyPreview?: string
}

export const fetchAiProviderModelsSchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  protocol: aiProtocolSchema.optional(),
  baseUrl: z.string().trim().max(500).optional(),
  apiKey: z.string().max(500).optional(),
  allowLocalAddress: z.boolean().optional(),
  useSystemProxy: z.boolean().optional(),
})
export type FetchAiProviderModelsInput = z.infer<typeof fetchAiProviderModelsSchema>

export interface AiProviderModelsResultDto {
  ok: boolean
  models: string[]
  message?: string
}

export const saveAiSearchConfigSchema = z.object({
  provider: aiSearchProviderSchema,
  baseUrl: z.string().trim().max(500).default(''),
  apiKey: z.string().max(500).optional(),
  clearApiKey: z.boolean().optional(),
  allowLocalAddress: z.boolean().default(false),
  useSystemProxy: z.boolean().default(true),
  enabled: z.boolean().default(false),
})
export type SaveAiSearchConfigInput = z.infer<typeof saveAiSearchConfigSchema>

export const testAiSearchConfigSchema = z.object({
  provider: aiSearchProviderSchema,
  baseUrl: z.string().trim().max(500).default(''),
  apiKey: z.string().max(500).optional(),
  allowLocalAddress: z.boolean().default(false),
  useSystemProxy: z.boolean().default(true),
  query: z.string().trim().min(1).max(120).default('Don\'t Starve Together dedicated server LUA ERROR'),
})

export interface AiSearchTestResultDto {
  ok: boolean
  latencyMs: number
  message: string
  resultCount: number
  sampleTitles?: string[]
}

/** 诊断严重度 */
export type AiDiagnosisSeverity = 'critical' | 'warning' | 'info'

/** 严格只读的前端建议操作白名单 */
export const aiSuggestedActionSchema = z.object({
  type: z.enum([
    'navigate_console',
    'navigate_mods',
    'navigate_room',
    'navigate_worlds',
    'navigate_backups',
    'copy_command',
  ]),
  label: z.string(),
  instanceId: z.string().optional(),
  workshopId: z.string().optional(),
  worldId: z.string().optional(),
  command: z.string().optional(),
})
export type AiSuggestedAction = z.infer<typeof aiSuggestedActionSchema>

export interface AiDiagnosisFinding {
  ruleId: string
  severity: AiDiagnosisSeverity
  category: 'login' | 'mod' | 'lua' | 'world' | 'port' | 'memory' | 'status'
  title: string
  summary: string
  evidence: string[]
  workshopId?: string
  worldId?: string
  steps: string[]
  actions: AiSuggestedAction[]
}

export interface AiRedactionStats {
  secrets: number
  playerIds: number
  paths: number
  ips: number
}

export interface AiContextSummary {
  instanceId: string
  instanceName: string
  status: string
  runtimeMode: string
  worldCount: number
  logLinesCount: number
  modCount: number
  enabledModCount: number
  includeLogs: boolean
  includeMods: boolean
  includeConfig: boolean
  redaction: AiRedactionStats
}

export type AiLocalQueryIntent = 'full_check' | 'topic_match' | 'unrecognized_chat'

export interface AiLocalDiagnosisReport {
  instanceId: string
  instanceName: string
  generatedAt: string
  healthStatus: 'healthy' | 'warning' | 'error'
  summary: string
  findings: AiDiagnosisFinding[]
  contextSummary: AiContextSummary
  queryIntent?: AiLocalQueryIntent
  matchedTopicLabel?: string
  otherFindingsCount?: number
}

export interface AiCitationDto {
  title: string
  url: string
  source: 'workshop' | 'web' | 'native'
}

export interface AiToolTraceDto {
  name: string
  label: string
  status: 'running' | 'ok' | 'error'
  summary: string
}

export const aiChatContextOptionsSchema = z.object({
  includeLogs: z.boolean().default(true),
  includeMods: z.boolean().default(true),
  includeConfig: z.boolean().default(true),
  redactPlayerIds: z.boolean().default(true),
  redactPaths: z.boolean().default(true),
  redactPublicIps: z.boolean().default(true),
})
export type AiChatContextOptions = z.infer<typeof aiChatContextOptionsSchema>

export const DEFAULT_AI_CONTEXT_OPTIONS: AiChatContextOptions = {
  includeLogs: true,
  includeMods: true,
  includeConfig: true,
  redactPlayerIds: true,
  redactPaths: true,
  redactPublicIps: true,
}

export const aiDiagnoseLocalRequestSchema = z.object({
  instanceId: z.string().trim().min(1).max(120),
  message: z.string().trim().max(4000).optional(),
  contextOptions: aiChatContextOptionsSchema.optional(),
})

export const aiChatStreamRequestSchema = z.object({
  instanceId: z.string().trim().min(1).max(120),
  sessionId: z.string().trim().min(1).max(80).optional(),
  profileId: z.string().trim().min(1).max(80).default(AI_LOCAL_PROFILE_ID),
  message: z.string().trim().min(1, '请输入诊断问题').max(4000),
  webSearch: z.boolean().default(false),
  thinking: z.boolean().default(false),
  explicitContext: z.boolean().default(false),
  contextOptions: aiChatContextOptionsSchema.optional(),
})
export type AiChatStreamRequest = z.infer<typeof aiChatStreamRequestSchema>

export const aiSessionsQuerySchema = z.object({
  instanceId: z.string().trim().min(1).max(120),
})

export const aiSessionMessagesQuerySchema = z.object({
  instanceId: z.string().trim().min(1).max(120),
  sessionId: z.string().trim().min(1).max(80),
})

export const aiDeleteSessionSchema = z.object({
  instanceId: z.string().trim().min(1).max(120),
  sessionId: z.string().trim().min(1).max(80),
})

export interface AiChatSessionDto {
  id: string
  instanceId: string
  title: string
  mode: 'local' | 'llm'
  profileId: string | null
  createdAt: string
  updatedAt: string
}

export interface AiChatMessageMetaDto {
  mode?: 'local' | 'llm'
  modelLabel?: string
  thinking?: string
  tools?: AiToolTraceDto[]
  citations?: AiCitationDto[]
  report?: AiLocalDiagnosisReport
  suggestions?: AiSuggestedAction[]
  contextSummary?: AiContextSummary
  notices?: string[]
  durationMs?: number
}

export interface AiChatMessageDto {
  id: string
  sessionId: string
  role: 'user' | 'assistant'
  content: string
  meta?: AiChatMessageMetaDto
  createdAt: string
}

/** POST SSE 流式事件契约 */
export type AiStreamEvent =
  | { type: 'meta'; data: { sessionId: string; userMessageId: string; mode: 'local' | 'llm'; modelLabel: string; webSearch: boolean } }
  | { type: 'context'; data: AiContextSummary }
  | { type: 'report'; data: AiLocalDiagnosisReport }
  | { type: 'tool_start'; data: { id: string; name: string; label: string } }
  | { type: 'tool_end'; data: { id: string; name: string; label: string; status: 'ok' | 'error'; summary: string } }
  | { type: 'thinking'; data: { text: string } }
  | { type: 'delta'; data: { text: string } }
  | { type: 'citations'; data: { items: AiCitationDto[] } }
  | { type: 'suggestions'; data: { items: AiSuggestedAction[] } }
  | { type: 'notice'; data: { text: string } }
  | { type: 'done'; data: { sessionId: string; messageId: string; durationMs: number } }
  | { type: 'error'; data: { message: string; code?: string } }
