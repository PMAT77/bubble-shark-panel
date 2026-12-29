import { z } from 'zod'

export const tunnelProtocolSchema = z.enum(['udp', 'tcp'])
export type TunnelProtocol = z.infer<typeof tunnelProtocolSchema>

export const tunnelRoleSchema = z.enum(['host', 'guest'])
export type TunnelRole = z.infer<typeof tunnelRoleSchema>

export const tunnelNetworkModeSchema = z.enum(['tun', 'no-tun'])
export type TunnelNetworkMode = z.infer<typeof tunnelNetworkModeSchema>

export const tunnelProviderKindSchema = z.enum(['mesh-vpn', 'port-tunnel'])
export type TunnelProviderKind = z.infer<typeof tunnelProviderKindSchema>

export const healthLightSchema = z.enum(['green', 'yellow', 'red', 'unknown'])
export type HealthLight = z.infer<typeof healthLightSchema>

export const instanceEndpointExposureSchema = z.enum(['primary', 'secondary', 'internal'])
export type InstanceEndpointExposure = z.infer<typeof instanceEndpointExposureSchema>

export const instancePortPurposeSchema = z.enum([
  'game',
  'steam-auth',
  'steam-master',
  'query',
  'rcon',
  'interconnect',
])
export type InstancePortPurpose = z.infer<typeof instancePortPurposeSchema>

/** 跨游戏通用实例端口定义（禁止硬编码 DST 的 master/caves 或 10999/11000） */
export const instanceEndpointPortSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  protocol: tunnelProtocolSchema,
  port: z.number().int().min(1).max(65535),
  exposure: instanceEndpointExposureSchema,
  scopeId: z.string().optional(),
  /** 端口业务角色（区分玩家游戏口与 Steam 辅助口） */
  portPurpose: instancePortPurposeSchema.optional(),
  /** 在逐端口转发（FRP）中是否默认勾选 */
  defaultForward: z.boolean().optional(),
  /** 多世界/跨分片场景下是否要求公网端口与本地端口一致 */
  requiresPortParity: z.boolean().optional(),
})
export type InstanceEndpointPort = z.infer<typeof instanceEndpointPortSchema>

export const instanceEndpointProbeResultSchema = instanceEndpointPortSchema.extend({
  listening: z.boolean(),
  source: z.enum(['socket', 'docker', 'unknown']),
})
export type InstanceEndpointProbeResult = z.infer<typeof instanceEndpointProbeResultSchema>

export const instanceConnectTemplateSchema = z.object({
  addressFormat: z.string(),
  consoleCommandTemplate: z.string().optional(),
  hasPassword: z.boolean(),
  primaryPort: z.number().int().min(1).max(65535).nullable(),
  primaryProtocol: tunnelProtocolSchema.nullable(),
  gameTag: z.string(),
})
export type InstanceConnectTemplate = z.infer<typeof instanceConnectTemplateSchema>

export const tunnelCheckActionSchema = z.object({
  kind: z.enum(['open-firewall-uac', 'copy-command', 'open-ai-diagnose', 'switch-mode', 'download-asset']),
  label: z.string().optional(),
  payload: z.string().optional(),
})
export type TunnelCheckAction = z.infer<typeof tunnelCheckActionSchema>

export const tunnelCheckItemSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  light: healthLightSchema,
  summary: z.string(),
  suggestion: z.string().optional(),
  action: tunnelCheckActionSchema.optional(),
})
export type TunnelCheckItem = z.infer<typeof tunnelCheckItemSchema>

export const tunnelHostMetaSchema = z.object({
  mode: z.enum(['tun', 'no-tun']),
  gameTag: z.string(),
  primaryPort: z.number().int().min(1).max(65535),
  extraPortCount: z.number().int().nonnegative().default(0),
})
export type TunnelHostMeta = z.infer<typeof tunnelHostMetaSchema>

export const tunnelPeerMetricSchema = z.object({
  peerId: z.string(),
  hostname: z.string(),
  virtualIp: z.string(),
  routeKind: z.enum(['p2p', 'relay', 'unknown']),
  latencyMs: z.number().nullable(),
  packetLossPct: z.number().nullable(),
  natType: z.string().optional(),
  tunnelProto: z.string().optional(),
  rxBytesText: z.string().optional(),
  txBytesText: z.string().optional(),
  isHost: z.boolean().optional(),
  proxyTargetIp: z.string().nullable().optional(),
  hostMeta: tunnelHostMetaSchema.nullable().optional(),
})
export type TunnelPeerMetric = z.infer<typeof tunnelPeerMetricSchema>

/** 二期 FRP 预留：端口映射状态条目 */
export const tunnelPortMappingSchema = z.object({
  portId: z.string(),
  protocol: tunnelProtocolSchema,
  localPort: z.number().int().min(1).max(65535),
  remoteAddress: z.string(),
  healthy: z.boolean(),
})
export type TunnelPortMapping = z.infer<typeof tunnelPortMappingSchema>

export const tunnelAssetStatusSchema = z.object({
  profileId: z.string(),
  version: z.string(),
  platformArch: z.string(),
  ready: z.boolean(),
  sha256Verified: z.boolean(),
  downloading: z.boolean(),
  progressPercent: z.number().min(0).max(100),
  downloadedBytes: z.number().nonnegative(),
  totalBytes: z.number().nullable(),
  speedBytesPerSec: z.number().nullable().optional(),
  sourceLabel: z.string().nullable().optional(),
  error: z.string().nullable(),
  assetDir: z.string().optional(),
  archiveFormat: z.enum(['zip', 'tar.gz']).optional(),
  archiveFileName: z.string().optional(),
})
export type TunnelAssetStatus = z.infer<typeof tunnelAssetStatusSchema>

export const tunnelGuestConnectionSchema = z.object({
  roomCodeFormatted: z.string().nullable(),
  hostPeerId: z.string().nullable(),
  hostHostname: z.string().nullable(),
  hostConnectIp: z.string().nullable(),
  hostPort: z.number().int().nullable(),
  gameTag: z.string().nullable(),
  routeKind: z.enum(['p2p', 'relay', 'unknown']),
  latencyMs: z.number().nullable(),
  packetLossPct: z.number().nullable(),
  localForwardPort: z.number().int().nullable(),
  directCommand: z.string().nullable(),
  directAddress: z.string().nullable(),
})
export type TunnelGuestConnection = z.infer<typeof tunnelGuestConnectionSchema>

export const tunnelDiagnosisHintSchema = z.object({
  level: z.enum(['ok', 'network_issue', 'check_compute_or_mod']),
  message: z.string(),
})
export type TunnelDiagnosisHint = z.infer<typeof tunnelDiagnosisHintSchema>

export const tunnelConfigPayloadSchema = z.object({
  latencyFirst: z.boolean().default(true),
  disableP2p: z.boolean().default(false),
  preferredMode: tunnelNetworkModeSchema.default('no-tun'),
  customPeers: z.array(z.string().trim().min(1).max(240)).max(12).default([]),
  customSubnetOctet: z.number().int().min(1).max(253).nullable().default(null),
})
export type TunnelConfigPayload = z.infer<typeof tunnelConfigPayloadSchema>

export const tunnelStatusSnapshotSchema = z.object({
  providerId: z.string(),
  providerKind: tunnelProviderKindSchema,
  pluginInstalled: z.boolean(),
  pluginEnabled: z.boolean(),
  pluginState: z.string().nullable(),
  running: z.boolean(),
  role: tunnelRoleSchema.nullable(),
  mode: tunnelNetworkModeSchema,
  virtualIp: z.string().nullable(),
  connectIp: z.string().nullable(),
  natType: z.string().nullable(),
  natLabel: z.string().nullable(),
  roomCodePreview: z.string().nullable(),
  isCustomNodes: z.boolean(),
  config: tunnelConfigPayloadSchema,
  runtimeMode: z.string(),
  tunAvailable: z.boolean(),
  asset: tunnelAssetStatusSchema,
  checks: z.array(tunnelCheckItemSchema),
  peers: z.array(tunnelPeerMetricSchema),
  mappings: z.array(tunnelPortMappingSchema).optional(),
  guestConnection: tunnelGuestConnectionSchema.nullable().optional(),
  diagnosisHint: tunnelDiagnosisHintSchema.nullable().optional(),
  lastError: z.string().nullable().optional(),
  updatedAt: z.string(),
})
export type TunnelStatusSnapshot = z.infer<typeof tunnelStatusSnapshotSchema>

export const tunnelSharePayloadSchema = z.object({
  format: z.enum(['room-code', 'invite-code']),
  code: z.string(),
  formattedCode: z.string(),
  beginnerInviteText: z.string(),
  roomName: z.string().nullable(),
  virtualIp: z.string().nullable(),
  connectIp: z.string().nullable(),
  primaryPort: z.number().int().nullable(),
  directCommand: z.string().nullable(),
  isCustomNodes: z.boolean(),
  nativeEasyTier: z.object({
    networkName: z.string(),
    networkSecret: z.string(),
    peers: z.array(z.string()),
    virtualIp: z.string().nullable(),
    connectIp: z.string().nullable(),
    port: z.number().int().nullable(),
  }),
})
export type TunnelSharePayload = z.infer<typeof tunnelSharePayloadSchema>

export const instanceChannelEasyTierSchema = z.object({
  enabled: z.boolean(),
  running: z.boolean(),
  role: tunnelRoleSchema.nullable(),
  mode: tunnelNetworkModeSchema,
  virtualIp: z.string().nullable(),
  directAddress: z.string().nullable(),
  directCommand: z.string().nullable(),
})
export type InstanceChannelEasyTier = z.infer<typeof instanceChannelEasyTierSchema>

export const instanceChannelFrpMappingSchema = z.object({
  portId: z.string(),
  label: z.string(),
  protocol: tunnelProtocolSchema,
  localPort: z.number().int().min(1).max(65535),
  remotePort: z.number().int().min(1).max(65535),
  remoteAddress: z.string(),
  status: z.enum(['running', 'starting', 'error', 'stopped']),
  parityMismatch: z.boolean(),
})
export type InstanceChannelFrpMapping = z.infer<typeof instanceChannelFrpMappingSchema>

export const instanceChannelFrpSchema = z.object({
  enabled: z.boolean(),
  running: z.boolean(),
  mapped: z.boolean(),
  serverAddr: z.string().nullable(),
  healthyCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
  portParityWarning: z.boolean(),
  directAddress: z.string().nullable(),
  directCommand: z.string().nullable(),
  mappings: z.array(instanceChannelFrpMappingSchema),
})
export type InstanceChannelFrp = z.infer<typeof instanceChannelFrpSchema>

export const instanceTunnelInfoSchema = z.object({
  instanceId: z.string(),
  instanceName: z.string(),
  gameCode: z.string(),
  gameTag: z.string(),
  running: z.boolean(),
  pluginEnabled: z.boolean(),
  tunnelRunning: z.boolean(),
  tunnelRole: tunnelRoleSchema.nullable(),
  tunnelMode: tunnelNetworkModeSchema,
  connectIp: z.string().nullable(),
  virtualIp: z.string().nullable(),
  endpoints: z.array(instanceEndpointProbeResultSchema),
  directAddress: z.string().nullable(),
  directCommand: z.string().nullable(),
  hasPassword: z.boolean(),
  /** 任意联机通道插件是否启用（EasyTier 或 FRP） */
  anyPluginEnabled: z.boolean().optional(),
  /** 多通道聚合摘要（保留上方旧字段 100% 兼容） */
  channels: z.object({
    easytier: instanceChannelEasyTierSchema.optional(),
    frp: instanceChannelFrpSchema.optional(),
  }).optional(),
})
export type InstanceTunnelInfo = z.infer<typeof instanceTunnelInfoSchema>
