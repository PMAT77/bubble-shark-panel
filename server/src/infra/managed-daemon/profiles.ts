import { createHash } from 'node:crypto'
import { z } from 'zod'

export interface ManagedDaemonPlatformAsset {
  archiveFileName: string
  /** 压缩包格式；缺省按 archiveFileName 后缀推断 */
  archiveFormat?: 'zip' | 'tar.gz'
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
export const FRPC_VERSION = 'v0.72.1'
const FRPC_RELEASE_NUM = FRPC_VERSION.replace(/^v/, '')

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

export interface FrpcWebServerConfig {
  port: number
  user: string
  password: string
}

const FRPC_SERVER_ADDR_RE = /^[A-Za-z0-9.:[\]-]{1,253}$/
const FRPC_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/
const FRPC_USER_RE = /^[A-Za-z0-9_.-]{0,64}$/
const FRPC_META_KEY_RE = /^[A-Za-z0-9_.-]{1,48}$/
const DEFAULT_BLOCKED_FORWARD_PORTS = new Set<number>([22, 3389])

export const frpcProxySpecSchema = z.object({
  name: z.string().regex(FRPC_NAME_RE, '代理名称仅允许字母、数字、下划线、点或连字符'),
  type: z.enum(['udp', 'tcp']),
  localPort: z.number().int().min(1).max(65535),
  remotePort: z.number().int().min(1).max(65535),
  instanceId: z.string().trim().min(1).max(128).optional(),
  portId: z.string().trim().min(1).max(128).optional(),
}).strict()
export type FrpcProxySpec = z.infer<typeof frpcProxySpecSchema>

export const frpcStartConfigSchema = z.object({
  serverAddr: z.string().trim().regex(FRPC_SERVER_ADDR_RE, '服务端地址格式不合法'),
  serverPort: z.number().int().min(1).max(65535).default(7000),
  authToken: z.string().max(256).default(''),
  protocol: z.enum(['tcp', 'quic', 'kcp']).default('tcp'),
  tlsEnable: z.boolean().default(true),
  user: z.string().trim().regex(FRPC_USER_RE, 'user 前缀仅允许字母、数字、下划线、点或连字符').default(''),
  metadatas: z.record(
    z.string().regex(FRPC_META_KEY_RE, 'metadata 键名不合法'),
    z.string().max(128),
  ).refine(obj => Object.keys(obj).length <= 16, 'metadatas 最多支持 16 项').default({}),
  proxies: z.array(frpcProxySpecSchema).min(1, '至少需要勾选一条游戏端口映射').max(64),
})
export type FrpcStartConfig = z.infer<typeof frpcStartConfigSchema>

/** 规范化计算 FRP 公共连接参数指纹（仅 SHA-256，不含明文 authToken），用于判定是否需重启而非热重载 */
export function computeFrpcConnectionFingerprint(
  config: Pick<FrpcStartConfig, 'serverAddr' | 'serverPort' | 'authToken' | 'protocol' | 'tlsEnable' | 'user' | 'metadatas'>,
): string {
  const sortedMeta = Object.keys(config.metadatas ?? {})
    .sort()
    .map(key => [key, config.metadatas[key]])
  const canonical = JSON.stringify({
    serverAddr: config.serverAddr.trim().toLowerCase(),
    serverPort: config.serverPort,
    authToken: config.authToken,
    protocol: config.protocol,
    tlsEnable: config.tlsEnable,
    user: config.user.trim(),
    metadatas: sortedMeta,
  })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/**
 * 将强类型 FRP 配置渲染为受控 UTF-8 无 BOM TOML。
 *
 * 宿主级安全硬护栏：
 * 1. `localIP` 硬编码为 `127.0.0.1`（Schema 拒绝入参）；
 * 2. 每条代理 `(type, localPort)` 必须命中 `allowedPorts`（当前托管游戏实例对外端口集合）且不在黑名单；
 * 3. 仅允许 `udp` / `tcp` 代理类型，拒绝一切插件块与未知字段；
 * 4. 始终注入 `127.0.0.1` 动态 `[webServer]` 与随机 Basic Auth 凭据。
 */
export function renderFrpcToml(
  config: FrpcStartConfig,
  webServer: FrpcWebServerConfig,
  options: { allowedPorts: ReadonlySet<string>, blockedPorts?: ReadonlySet<number> },
): string {
  const parsed = frpcStartConfigSchema.parse(config)
  if (!Number.isInteger(webServer.port) || webServer.port < 1024 || webServer.port > 65535) {
    throw new Error('无效的 frpc 本地管理端口')
  }
  if (!webServer.user.trim() || !webServer.password.trim()) {
    throw new Error('缺少 frpc 本地管理凭据')
  }

  const blocked = options.blockedPorts ?? DEFAULT_BLOCKED_FORWARD_PORTS
  const seenNames = new Set<string>()
  const seenRemote = new Set<string>()

  for (const proxy of parsed.proxies) {
    if (blocked.has(proxy.localPort) || DEFAULT_BLOCKED_FORWARD_PORTS.has(proxy.localPort)) {
      throw new Error(`安全限制：禁止穿透系统或面板端口 ${proxy.localPort}`)
    }
    const portKey = `${proxy.type}:${proxy.localPort}`
    if (!options.allowedPorts.has(portKey)) {
      throw new Error(`安全限制：本地端口 ${proxy.type.toUpperCase()} ${proxy.localPort} 不属于面板托管的游戏实例对外端口`)
    }
    if (seenNames.has(proxy.name)) {
      throw new Error(`代理名称重复：${proxy.name}`)
    }
    seenNames.add(proxy.name)
    const remoteKey = `${proxy.type}:${proxy.remotePort}`
    if (seenRemote.has(remoteKey)) {
      throw new Error(`远程端口冲突：同一协议下不可重复映射 ${proxy.type.toUpperCase()} ${proxy.remotePort}`)
    }
    seenRemote.add(remoteKey)
  }

  const lines: string[] = [
    `serverAddr = "${escapeTomlString(parsed.serverAddr)}"`,
    `serverPort = ${parsed.serverPort}`,
    'loginFailExit = false',
  ]
  if (parsed.user) {
    lines.push(`user = "${escapeTomlString(parsed.user)}"`)
  }
  lines.push('')
  lines.push('[auth]')
  lines.push('method = "token"')
  lines.push(`token = "${escapeTomlString(parsed.authToken)}"`)

  lines.push('')
  lines.push('[transport]')
  lines.push(`protocol = "${parsed.protocol}"`)
  lines.push('')
  lines.push('[transport.tls]')
  lines.push(`enable = ${parsed.tlsEnable ? 'true' : 'false'}`)

  const metaEntries = Object.entries(parsed.metadatas)
  if (metaEntries.length > 0) {
    lines.push('')
    lines.push('[metadatas]')
    for (const [key, value] of metaEntries.sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`${key} = "${escapeTomlString(value)}"`)
    }
  }

  lines.push('')
  lines.push('[webServer]')
  lines.push('addr = "127.0.0.1"')
  lines.push(`port = ${webServer.port}`)
  lines.push(`user = "${escapeTomlString(webServer.user)}"`)
  lines.push(`password = "${escapeTomlString(webServer.password)}"`)

  for (const proxy of parsed.proxies) {
    lines.push('')
    lines.push('[[proxies]]')
    lines.push(`name = "${escapeTomlString(proxy.name)}"`)
    lines.push(`type = "${proxy.type}"`)
    lines.push('localIP = "127.0.0.1"')
    lines.push(`localPort = ${proxy.localPort}`)
    lines.push(`remotePort = ${proxy.remotePort}`)
  }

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
    label: 'FRP 内网穿透客户端',
    status: 'active',
    version: FRPC_VERSION,
    platforms: {
      'win32-x64': {
        archiveFileName: `frp_${FRPC_RELEASE_NUM}_windows_amd64.zip`,
        archiveFormat: 'zip',
        archiveSha256: 'a84999c49c57a6a984b294b569b4432529a526d3772e213da21eb8a2802f4e25',
        downloadUrls: [
          `https://gh-proxy.com/https://github.com/fatedier/frp/releases/download/${FRPC_VERSION}/frp_${FRPC_RELEASE_NUM}_windows_amd64.zip`,
          `https://ghfast.top/https://github.com/fatedier/frp/releases/download/${FRPC_VERSION}/frp_${FRPC_RELEASE_NUM}_windows_amd64.zip`,
          `https://ghproxy.com/https://github.com/fatedier/frp/releases/download/${FRPC_VERSION}/frp_${FRPC_RELEASE_NUM}_windows_amd64.zip`,
          `https://github.com/fatedier/frp/releases/download/${FRPC_VERSION}/frp_${FRPC_RELEASE_NUM}_windows_amd64.zip`,
        ],
        allowedFiles: {
          'frpc.exe': '2963409d1b4cdc60b00b36993fae695b2de2c5bebeafec6fdafc7b2c57094583',
        },
        coreBinary: 'frpc.exe',
        cliBinary: 'frpc.exe',
      },
      'linux-x64': {
        archiveFileName: `frp_${FRPC_RELEASE_NUM}_linux_amd64.tar.gz`,
        archiveFormat: 'tar.gz',
        archiveSha256: '2cd1ea94ad059d457d52a74a5346fa7807ed196187405e834f5547df20ee4394',
        downloadUrls: [
          `https://gh-proxy.com/https://github.com/fatedier/frp/releases/download/${FRPC_VERSION}/frp_${FRPC_RELEASE_NUM}_linux_amd64.tar.gz`,
          `https://ghfast.top/https://github.com/fatedier/frp/releases/download/${FRPC_VERSION}/frp_${FRPC_RELEASE_NUM}_linux_amd64.tar.gz`,
          `https://ghproxy.com/https://github.com/fatedier/frp/releases/download/${FRPC_VERSION}/frp_${FRPC_RELEASE_NUM}_linux_amd64.tar.gz`,
          `https://github.com/fatedier/frp/releases/download/${FRPC_VERSION}/frp_${FRPC_RELEASE_NUM}_linux_amd64.tar.gz`,
        ],
        allowedFiles: {
          frpc: 'ff9b49e525437cd048a449eeb05cceef0e0242048772ce264d96aa71c7049542',
        },
        coreBinary: 'frpc',
        cliBinary: 'frpc',
      },
      'linux-arm64': {
        archiveFileName: `frp_${FRPC_RELEASE_NUM}_linux_arm64.tar.gz`,
        archiveFormat: 'tar.gz',
        archiveSha256: '3e871c34999cc25a20078fe3ccd3e58c6bdd339abe7a07320c5431cb08f0ce2d',
        downloadUrls: [
          `https://gh-proxy.com/https://github.com/fatedier/frp/releases/download/${FRPC_VERSION}/frp_${FRPC_RELEASE_NUM}_linux_arm64.tar.gz`,
          `https://ghfast.top/https://github.com/fatedier/frp/releases/download/${FRPC_VERSION}/frp_${FRPC_RELEASE_NUM}_linux_arm64.tar.gz`,
          `https://ghproxy.com/https://github.com/fatedier/frp/releases/download/${FRPC_VERSION}/frp_${FRPC_RELEASE_NUM}_linux_arm64.tar.gz`,
          `https://github.com/fatedier/frp/releases/download/${FRPC_VERSION}/frp_${FRPC_RELEASE_NUM}_linux_arm64.tar.gz`,
        ],
        allowedFiles: {
          frpc: '2c191a30884ff935a076814e2948b5684d33cdcf0f5d8f5d826b6468c24adb35',
        },
        coreBinary: 'frpc',
        cliBinary: 'frpc',
      },
    },
  },
}

export function getManagedDaemonProfile(profileId: string): ManagedDaemonProfile | null {
  return MANAGED_DAEMON_PROFILES[profileId] ?? null
}

export function getCurrentPlatformArchKey(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return `${platform}-${arch}`
}
