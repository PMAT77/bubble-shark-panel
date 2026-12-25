import { z } from 'zod'

export interface ManagedDaemonPlatformAsset {
  archiveFileName: string
  archiveSha256: string
  downloadUrls: readonly string[]
  /** 压缩包内允许提取的白名单文件（basename → 期望 SHA-256） */
  allowedFiles: Readonly<Record<string, string>>
  coreBinary: string
  cliBinary: string
}

export interface ManagedDaemonProfile {
  id: 'easytier' | 'frpc'
  label: string
  status: 'active' | 'planned'
  version: string
  platforms: Partial<Record<string, ManagedDaemonPlatformAsset>>
}

export const EASYTIER_VERSION = 'v2.7.2'

/** 默认公共引导节点池（索引对应 12 位房间码 header 中的 poolIdx） */
export const EASYTIER_PUBLIC_PEER_POOLS: readonly (readonly string[])[] = [
  ['tcp://public.easytier.top:11010'],
  ['tcp://public.easytier.cn:11010'],
]

export const easyTierPortForwardSpecSchema = z.object({
  bindAddr: z.string().regex(/^127\.0\.0\.1:\d{1,5}$/),
  dstAddr: z.string().regex(/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/),
  proto: z.enum(['udp', 'tcp']),
})

export const easyTierStartConfigSchema = z.object({
  instanceName: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/).default('bsp-easytier'),
  hostname: z.string().regex(/^[A-Za-z0-9_.-]{1,63}$/).default('bsp-node'),
  ipv4: z.string().regex(/^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/).optional(),
  dhcp: z.boolean().default(false),
  networkName: z.string().min(1).max(128),
  networkSecret: z.string().min(1).max(256),
  peers: z.array(z.string().trim().min(1).max(256)).min(1).max(16),
  listeners: z.array(z.string().trim().min(1).max(128)).max(8).default([]),
  noTun: z.boolean().default(true),
  useSmoltcp: z.boolean().default(true),
  latencyFirst: z.boolean().default(true),
  disableP2p: z.boolean().default(false),
  proxyNetworks: z.array(z.string().regex(/^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/)).max(16).default([]),
  portForwards: z.array(easyTierPortForwardSpecSchema).max(32).default([]),
  rpcPort: z.number().int().min(1024).max(65535).optional(),
})
export type EasyTierStartConfig = z.infer<typeof easyTierStartConfigSchema>

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n\0]/g, '')
}

/** 校验节点 URI 协议白名单，拒绝非法控制字符与注入 */
export function isValidEasyTierPeerUri(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 240) return false
  if (/[\r\n\0\s"']/.test(trimmed)) return false
  return /^(?:tcp|udp|ws|wss|wg|quic):\/\/[^\s]+$/i.test(trimmed)
}

/** 将强类型配置渲染为受控 EasyTier TOML 配置文件（密钥绝不出现在进程 argv） */
export function renderEasyTierToml(config: EasyTierStartConfig): string {
  const parsed = easyTierStartConfigSchema.parse(config)
  for (const peer of parsed.peers) {
    if (!isValidEasyTierPeerUri(peer)) {
      throw new Error(`无效的 EasyTier 节点地址：${peer}`)
    }
  }
  const lines: string[] = [
    `instance_name = "${escapeTomlString(parsed.instanceName)}"`,
    `hostname = "${escapeTomlString(parsed.hostname)}"`,
  ]
  if (parsed.dhcp) {
    lines.push('dhcp = true')
  }
  else if (parsed.ipv4) {
    lines.push(`ipv4 = "${escapeTomlString(parsed.ipv4)}"`)
  }
  if (parsed.listeners.length > 0) {
    lines.push(`listeners = [${parsed.listeners.map(item => `"${escapeTomlString(item)}"`).join(', ')}]`)
  }
  else {
    lines.push('listeners = []')
  }
  lines.push('')
  lines.push('[network_identity]')
  lines.push(`network_name = "${escapeTomlString(parsed.networkName)}"`)
  lines.push(`network_secret = "${escapeTomlString(parsed.networkSecret)}"`)

  for (const peer of parsed.peers) {
    lines.push('')
    lines.push('[[peer]]')
    lines.push(`uri = "${escapeTomlString(peer)}"`)
  }

  for (const cidr of parsed.proxyNetworks) {
    lines.push('')
    lines.push('[[proxy_network]]')
    lines.push(`cidr = "${escapeTomlString(cidr)}"`)
  }

  for (const fwd of parsed.portForwards) {
    lines.push('')
    lines.push('[[port_forward]]')
    lines.push(`bind_addr = "${escapeTomlString(fwd.bindAddr)}"`)
    lines.push(`dst_addr = "${escapeTomlString(fwd.dstAddr)}"`)
    lines.push(`proto = "${fwd.proto}"`)
  }

  lines.push('')
  lines.push('[flags]')
  lines.push(`no_tun = ${parsed.noTun ? 'true' : 'false'}`)
  lines.push(`use_smoltcp = ${parsed.useSmoltcp ? 'true' : 'false'}`)
  lines.push(`latency_first = ${parsed.latencyFirst ? 'true' : 'false'}`)
  lines.push(`disable_p2p = ${parsed.disableP2p ? 'true' : 'false'}`)
  lines.push('bind_device = false')
  lines.push('')
  return lines.join('\n')
}

export const MANAGED_DAEMON_PROFILES: Readonly<Record<string, ManagedDaemonProfile>> = {
  easytier: {
    id: 'easytier',
    label: 'EasyTier 异地组网引擎',
    status: 'active',
    version: EASYTIER_VERSION,
    platforms: {
      'win32-x64': {
        archiveFileName: `easytier-windows-x86_64-${EASYTIER_VERSION}.zip`,
        archiveSha256: 'db80fa6721df18cd2a11df9a9ee5061fc39d6ce2ffca005f213eb2b5d9c8bc95',
        downloadUrls: [
          `https://gh-proxy.com/https://github.com/EasyTier/EasyTier/releases/download/${EASYTIER_VERSION}/easytier-windows-x86_64-${EASYTIER_VERSION}.zip`,
          `https://ghfast.top/https://github.com/EasyTier/EasyTier/releases/download/${EASYTIER_VERSION}/easytier-windows-x86_64-${EASYTIER_VERSION}.zip`,
          `https://ghproxy.com/https://github.com/EasyTier/EasyTier/releases/download/${EASYTIER_VERSION}/easytier-windows-x86_64-${EASYTIER_VERSION}.zip`,
          `https://github.com/EasyTier/EasyTier/releases/download/${EASYTIER_VERSION}/easytier-windows-x86_64-${EASYTIER_VERSION}.zip`,
        ],
        allowedFiles: {
          'easytier-core.exe': 'e0b4c1fdb1041e179235451ad6433d691e4b2978e87e8c762db48cb7baa747a9',
          'easytier-cli.exe': '2fe5d84768fa6e9942715310306f6759fc108a8f7715a446ac9e75eb6d3ac611',
          'wintun.dll': 'e5da8447dc2c320edc0fc52fa01885c103de8c118481f683643cacc3220dafce',
          'Packet.dll': 'c7c03a87eac7243ccbe331554624b18803010b740e311fc8cfddb573096eacac',
          'WinDivert64.sys': '8da085332782708d8767bcace5327a6ec7283c17cfb85e40b03cd2323a90ddc2',
        },
        coreBinary: 'easytier-core.exe',
        cliBinary: 'easytier-cli.exe',
      },
      'linux-x64': {
        archiveFileName: `easytier-linux-x86_64-${EASYTIER_VERSION}.zip`,
        archiveSha256: '5778924eea15fc83f5019cbc26f578bb7d20e9e597c9306244d3561304b1329f',
        downloadUrls: [
          `https://gh-proxy.com/https://github.com/EasyTier/EasyTier/releases/download/${EASYTIER_VERSION}/easytier-linux-x86_64-${EASYTIER_VERSION}.zip`,
          `https://ghfast.top/https://github.com/EasyTier/EasyTier/releases/download/${EASYTIER_VERSION}/easytier-linux-x86_64-${EASYTIER_VERSION}.zip`,
          `https://ghproxy.com/https://github.com/EasyTier/EasyTier/releases/download/${EASYTIER_VERSION}/easytier-linux-x86_64-${EASYTIER_VERSION}.zip`,
          `https://github.com/EasyTier/EasyTier/releases/download/${EASYTIER_VERSION}/easytier-linux-x86_64-${EASYTIER_VERSION}.zip`,
        ],
        allowedFiles: {
          'easytier-core': 'f49cfa5474989eddae1bff258846437fc9cee2b5d0ea5dbe0343e63c36aa9366',
          'easytier-cli': '04c8b19a8c3058b09d6abbf2b4fdc08f8b17ad75e2b8b256a4e8d9df7bbee6b6',
        },
        coreBinary: 'easytier-core',
        cliBinary: 'easytier-cli',
      },
    },
  },
  frpc: {
    id: 'frpc',
    label: 'FRP 内网穿透客户端（二期预留）',
    status: 'planned',
    version: 'planned',
    platforms: {},
  },
}

export function getManagedDaemonProfile(profileId: string): ManagedDaemonProfile | null {
  return MANAGED_DAEMON_PROFILES[profileId] ?? null
}

export function getCurrentPlatformArchKey(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return `${platform}-${arch}`
}
