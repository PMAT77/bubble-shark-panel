import { z } from 'zod'
import {
  healthLightSchema,
  instanceConnectTemplateSchema,
  instanceEndpointProbeResultSchema,
  tunnelAssetStatusSchema,
  tunnelCheckItemSchema,
  tunnelProtocolSchema,
} from './tunnel'

export const frpTransportProtocolSchema = z.enum(['tcp', 'quic', 'kcp'])
export type FrpTransportProtocol = z.infer<typeof frpTransportProtocolSchema>

export const frpRuntimeProxyStatusSchema = z.enum(['running', 'starting', 'error', 'stopped'])
export type FrpRuntimeProxyStatus = z.infer<typeof frpRuntimeProxyStatusSchema>

const FRP_SERVER_ADDR_RE = /^[A-Za-z0-9.:[\]-]{1,253}$/
const FRP_USER_RE = /^[A-Za-z0-9_.-]{0,64}$/
const FRP_META_KEY_RE = /^[A-Za-z0-9_.-]{1,48}$/

/** 提交至后端的 FRP 服务端连接配置（authToken 留空且未传 clearAuthToken 时保留原值） */
export const frpConfigPayloadSchema = z.object({
  serverAddr: z.string().trim().max(253).refine(val => val === '' || FRP_SERVER_ADDR_RE.test(val), '服务端地址格式不合法'),
  serverPort: z.number().int().min(1).max(65535).default(7000),
  authToken: z.string().max(256).optional(),
  clearAuthToken: z.boolean().optional(),
  protocol: frpTransportProtocolSchema.default('tcp'),
  tlsEnable: z.boolean().default(true),
  user: z.string().trim().regex(FRP_USER_RE, 'user 前缀仅允许字母、数字、下划线、点或连字符').default(''),
  metadatas: z.record(
    z.string().regex(FRP_META_KEY_RE, 'metadata 键名不合法'),
    z.string().max(128),
  ).refine(obj => Object.keys(obj).length <= 16, 'metadatas 最多支持 16 项').default({}),
  applyImmediately: z.boolean().optional(),
})
export type FrpConfigPayload = z.infer<typeof frpConfigPayloadSchema>

/** 回显给前端的脱敏配置（绝不包含明文 authToken） */
export const frpConfigViewSchema = z.object({
  serverAddr: z.string(),
  serverPort: z.number().int().min(1).max(65535),
  tokenConfigured: z.boolean(),
  protocol: frpTransportProtocolSchema,
  tlsEnable: z.boolean(),
  user: z.string(),
  metadatas: z.record(z.string(), z.string()),
})
export type FrpConfigView = z.infer<typeof frpConfigViewSchema>

export const frpProxyMappingInputSchema = z.object({
  instanceId: z.string().trim().min(1).max(128),
  portId: z.string().trim().min(1).max(128),
  protocol: tunnelProtocolSchema,
  localPort: z.number().int().min(1).max(65535),
  remotePort: z.number().int().min(1).max(65535),
  enabled: z.boolean(),
})
export type FrpProxyMappingInput = z.infer<typeof frpProxyMappingInputSchema>

export const frpProxiesSavePayloadSchema = z.object({
  proxies: z.array(frpProxyMappingInputSchema).max(64),
})
export type FrpProxiesSavePayload = z.infer<typeof frpProxiesSavePayloadSchema>

export const frpProxyMappingStatusSchema = frpProxyMappingInputSchema.extend({
  proxyName: z.string(),
  instanceName: z.string(),
  portLabel: z.string(),
  requiresPortParity: z.boolean(),
  parityMismatch: z.boolean(),
  runtimeStatus: frpRuntimeProxyStatusSchema,
  runtimeError: z.string().nullable(),
  remoteAddress: z.string().nullable(),
  directAddress: z.string().nullable(),
  directCommand: z.string().nullable(),
})
export type FrpProxyMappingStatus = z.infer<typeof frpProxyMappingStatusSchema>

export const frpSelectableInstanceSchema = z.object({
  instanceId: z.string(),
  instanceName: z.string(),
  gameCode: z.string(),
  gameTag: z.string(),
  status: z.string(),
  endpoints: z.array(instanceEndpointProbeResultSchema),
  connectTemplate: instanceConnectTemplateSchema,
  directAddress: z.string().nullable(),
  directCommand: z.string().nullable(),
})
export type FrpSelectableInstance = z.infer<typeof frpSelectableInstanceSchema>

export const frpStatusSnapshotSchema = z.object({
  providerId: z.string(),
  providerKind: z.literal('port-tunnel'),
  pluginInstalled: z.boolean(),
  pluginEnabled: z.boolean(),
  pluginState: z.string().nullable(),
  running: z.boolean(),
  config: frpConfigViewSchema,
  configDirtyNeedsRestart: z.boolean(),
  serverReachable: z.boolean().nullable(),
  serverRttMs: z.number().nullable(),
  runtimeMode: z.string(),
  asset: tunnelAssetStatusSchema,
  checks: z.array(tunnelCheckItemSchema),
  instances: z.array(frpSelectableInstanceSchema),
  proxies: z.array(frpProxyMappingStatusSchema),
  lastError: z.string().nullable().optional(),
  reloaded: z.boolean().optional(),
  restarted: z.boolean().optional(),
  requiresRestart: z.boolean().optional(),
  updatedAt: z.string(),
})
export type FrpStatusSnapshot = z.infer<typeof frpStatusSnapshotSchema>

export const frpTomlParseRequestSchema = z.object({
  rawToml: z.string().min(1, '请粘贴 frpc.toml 内容').max(64 * 1024, '配置文本超过 64 KiB 上限'),
})
export type FrpTomlParseRequest = z.infer<typeof frpTomlParseRequestSchema>

export const frpTomlProxyHintSchema = z.object({
  name: z.string(),
  type: tunnelProtocolSchema,
  remotePort: z.number().int().min(1).max(65535),
})
export type FrpTomlProxyHint = z.infer<typeof frpTomlProxyHintSchema>

export const frpTomlParseResultSchema = z.object({
  extracted: z.object({
    serverAddr: z.string().optional(),
    serverPort: z.number().int().min(1).max(65535).optional(),
    authToken: z.string().optional(),
    protocol: frpTransportProtocolSchema.optional(),
    tlsEnable: z.boolean().optional(),
    user: z.string().optional(),
    metadatas: z.record(z.string(), z.string()).optional(),
    proxyHints: z.array(frpTomlProxyHintSchema),
  }),
  ignoredKeys: z.array(z.string()),
  warnings: z.array(z.string()),
})
export type FrpTomlParseResult = z.infer<typeof frpTomlParseResultSchema>

export const frpsWizardRequestSchema = z.object({
  serverAddr: z.string().trim().max(253).optional(),
  bindPort: z.number().int().min(1).max(65535).default(7000),
  protocol: frpTransportProtocolSchema.default('tcp'),
  tlsOnly: z.boolean().default(true),
})
export type FrpsWizardRequest = z.infer<typeof frpsWizardRequestSchema>

export const frpsFirewallPortSchema = z.object({
  protocol: tunnelProtocolSchema,
  port: z.number().int().min(1).max(65535),
  purpose: z.string(),
})
export type FrpsFirewallPort = z.infer<typeof frpsFirewallPortSchema>

export const frpsWizardResultSchema = z.object({
  version: z.string(),
  serverAddr: z.string(),
  bindPort: z.number().int(),
  protocol: frpTransportProtocolSchema,
  tlsOnly: z.boolean(),
  generatedToken: z.string(),
  frpsToml: z.string(),
  dockerCommand: z.string(),
  binaryScript: z.string(),
  firewallPorts: z.array(frpsFirewallPortSchema),
})
export type FrpsWizardResult = z.infer<typeof frpsWizardResultSchema>

export const frpCheckLightSchema = healthLightSchema
