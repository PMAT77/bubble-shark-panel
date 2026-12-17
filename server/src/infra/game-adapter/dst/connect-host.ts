import { readBrandEnv } from '../../../../../shared/brand-env'
import https from 'node:https'
import os from 'node:os'

export type ConnectHostSource =
  | 'env'
  | 'cloud_metadata'
  | 'ip_echo'
  | 'interface_public'
  | 'interface_private'
  | 'placeholder'

export interface ResolvedConnectHost {
  host: string
  source: ConnectHostSource
  isPlaceholder: boolean
}

export const CONNECT_HOST_PLACEHOLDER = '<宿主机 IP>'

const CACHE_TTL_MS = 10 * 60 * 1000
const FAILURE_CACHE_TTL_MS = 2 * 60 * 1000
const METADATA_FETCH_TIMEOUT_MS = 1200
const ECHO_FETCH_TIMEOUT_MS = 1500

const IPV4_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/

type PublicIpDiscoveryResult = { ip: string, source: 'cloud_metadata' | 'ip_echo' }
interface ProbeRequestInit extends RequestInit {
  ipv4Only?: boolean
}
type FetchLike = (url: string, init?: ProbeRequestInit) => Promise<{ ok: boolean, text: () => Promise<string> }>

function getViaIpv4(url: string, signal?: AbortSignal | null): Promise<{ ok: boolean, text: () => Promise<string> }> {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { family: 4, signal: signal ?? undefined }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', chunk => chunks.push(Buffer.from(chunk)))
      response.on('error', reject)
      response.on('end', () => {
        const status = response.statusCode ?? 0
        resolve({
          ok: status >= 200 && status < 300,
          text: async () => Buffer.concat(chunks).toString('utf8'),
        })
      })
    })
    request.on('error', reject)
  })
}

function defaultFetch(url: string, init: ProbeRequestInit = {}) {
  if (init.ipv4Only) {
    return getViaIpv4(url, init.signal)
  }
  return fetch(url, init)
}

let cachedPublicIp: { result: PublicIpDiscoveryResult | null, expiresAt: number } | null = null
let inFlightDiscovery: Promise<PublicIpDiscoveryResult | null> | null = null
let cacheEpoch = 0
let fetchImpl: FetchLike = defaultFetch

/** 测试替身注入（仅测试使用） */
export function setDstConnectHostFetcherForTest(fn: FetchLike): void {
  fetchImpl = fn
}

/** 恢复默认 fetch 实现（仅测试使用） */
export function resetDstConnectHostFetcherForTest(): void {
  fetchImpl = defaultFetch
}

function isDesktopRuntimeMode(): boolean {
  return readBrandEnv('BSP_RUNTIME_MODE')?.trim().toLowerCase() === 'desktop'
}

function isAutoPublicIpProbeDisabled(): boolean {
  const raw = readBrandEnv('BSP_DST_AUTO_PUBLIC_IP')?.trim().toLowerCase()
  return raw === '0' || raw === 'false' || raw === 'off' || raw === 'no'
}

export function isPublicIpv4(ip: string): boolean {
  const trimmed = ip.trim()
  if (!IPV4_PATTERN.test(trimmed)) {
    return false
  }
  const parts = trimmed.split('.').map(part => Number.parseInt(part, 10))
  if (parts.some(part => part > 255)) {
    return false
  }
  const [a, b] = parts
  if (a === 10) {
    return false
  }
  if (a === 127) {
    return false
  }
  if (a === 169 && b === 254) {
    return false
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return false
  }
  if (a === 192 && b === 168) {
    return false
  }
  return true
}

function normalizePublicIpv4Candidate(raw: string): string | null {
  const trimmed = raw.trim().replace(/\r/g, '')
  const firstLine = trimmed.split('\n')[0]?.trim() ?? ''
  const match = firstLine.match(IPV4_PATTERN)
  if (!match) {
    return null
  }
  const ip = match[0]
  return isPublicIpv4(ip) ? ip : null
}

async function fetchTextWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = ECHO_FETCH_TIMEOUT_MS,
  parentSignal?: AbortSignal,
): Promise<string | null> {
  if (parentSignal?.aborted) {
    return null
  }
  const controller = new AbortController()
  const onParentAbort = () => controller.abort()
  parentSignal?.addEventListener('abort', onParentAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
    })
    if (!response.ok) {
      return null
    }
    return await response.text()
  }
  catch {
    return null
  }
  finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', onParentAbort)
  }
}

interface IpProbe {
  url: string
  init?: ProbeRequestInit
}

const CLOUD_METADATA_PROBES: IpProbe[] = [
  { url: 'http://169.254.169.254/latest/meta-data/public-ipv4' },
  { url: 'http://100.100.100.200/latest/meta-data/eipv4' },
  { url: 'http://100.100.100.200/latest/meta-data/public-ipv4' },
  { url: 'http://metadata.tencentyun.com/latest/meta-data/public-ipv4' },
  {
    url: 'http://metadata.google.internal/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip',
    init: { headers: { 'Metadata-Flavor': 'Google' } },
  },
  {
    url: 'http://169.254.169.254/metadata/instance/network/interface/0/ipv4/ipAddress/0/publicIpAddress?api-version=2021-02-01&format=text',
    init: { headers: { Metadata: 'true' } },
  },
  { url: 'http://169.254.169.254/metadata/v1/interfaces/public/0/ipv4/address' },
]

const IP_ECHO_URLS = [
  'https://api.ipify.org?format=text',
  'https://ifconfig.me/ip',
  'https://icanhazip.com',
]

/** 并行竞速探测公网 IPv4，首个合法响应立即返回并中止其余未完成请求 */
function raceValidIpProbes(probes: IpProbe[], timeoutMs: number): Promise<string | null> {
  if (probes.length === 0) {
    return Promise.resolve(null)
  }
  return new Promise((resolve) => {
    const sharedController = new AbortController()
    let settled = false
    let remaining = probes.length

    for (const probe of probes) {
      void fetchTextWithTimeout(probe.url, probe.init, timeoutMs, sharedController.signal)
        .then((body) => {
          if (settled) {
            return
          }
          const ip = body ? normalizePublicIpv4Candidate(body) : null
          if (ip) {
            settled = true
            sharedController.abort()
            resolve(ip)
            return
          }
          remaining -= 1
          if (remaining === 0) {
            settled = true
            resolve(null)
          }
        })
        .catch(() => {
          if (settled) {
            return
          }
          remaining -= 1
          if (remaining === 0) {
            settled = true
            resolve(null)
          }
        })
    }
  })
}

async function probeCloudMetadata(): Promise<string | null> {
  return raceValidIpProbes(CLOUD_METADATA_PROBES, METADATA_FETCH_TIMEOUT_MS)
}

async function probeIpEchoServices(): Promise<string | null> {
  return raceValidIpProbes(IP_ECHO_URLS.map(url => ({ url, init: { ipv4Only: true } })), ECHO_FETCH_TIMEOUT_MS)
}

async function discoverPublicIpv4(): Promise<PublicIpDiscoveryResult | null> {
  const now = Date.now()
  if (cachedPublicIp && cachedPublicIp.expiresAt > now) {
    return cachedPublicIp.result
  }
  if (inFlightDiscovery) {
    return inFlightDiscovery
  }
  const epoch = cacheEpoch
  const promise = (async (): Promise<PublicIpDiscoveryResult | null> => {
    // 桌面端跑在个人 PC 上，跳过云元数据探测以免平白等待超时；Linux 模式保留优先云元数据
    if (!isDesktopRuntimeMode()) {
      const fromMetadata = await probeCloudMetadata()
      if (fromMetadata) {
        const result: PublicIpDiscoveryResult = { ip: fromMetadata, source: 'cloud_metadata' }
        if (epoch === cacheEpoch) {
          cachedPublicIp = { result, expiresAt: Date.now() + CACHE_TTL_MS }
        }
        return result
      }
    }
    const fromEcho = await probeIpEchoServices()
    if (fromEcho) {
      const result: PublicIpDiscoveryResult = { ip: fromEcho, source: 'ip_echo' }
      if (epoch === cacheEpoch) {
        cachedPublicIp = { result, expiresAt: Date.now() + CACHE_TTL_MS }
      }
      return result
    }
    if (epoch === cacheEpoch) {
      cachedPublicIp = { result: null, expiresAt: Date.now() + FAILURE_CACHE_TTL_MS }
    }
    return null
  })()
  inFlightDiscovery = promise
  try {
    return await promise
  }
  finally {
    if (inFlightDiscovery === promise) {
      inFlightDiscovery = null
    }
  }
}

/** Node 18+ 使用字符串 family；旧版/部分类型定义可能为数字 4 */
function isNetworkInterfaceIpv4(family: string | number): boolean {
  return family === 'IPv4' || family === 4
}

function listInterfaceIpv4Candidates(): { publicIps: string[], privateIps: string[] } {
  const publicIps: string[] = []
  const privateIps: string[] = []
  for (const entries of Object.values(os.networkInterfaces())) {
    if (!entries) {
      continue
    }
    for (const entry of entries) {
      const isIpv4 = isNetworkInterfaceIpv4(entry.family)
      if (!isIpv4 || entry.internal) {
        continue
      }
      const ip = entry.address.trim()
      if (!ip || ip.startsWith('169.254.')) {
        continue
      }
      if (isPublicIpv4(ip)) {
        publicIps.push(ip)
      }
      else {
        privateIps.push(ip)
      }
    }
  }
  const privateScore = (ip: string) => {
    if (ip.startsWith('192.168.')) {
      return 0
    }
    if (ip.startsWith('10.')) {
      return 1
    }
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) {
      return 2
    }
    return 3
  }
  privateIps.sort((a, b) => privateScore(a) - privateScore(b))
  return { publicIps, privateIps }
}

/** 清除缓存（测试用） */
export function clearDstConnectHostCache(): void {
  cacheEpoch += 1
  cachedPublicIp = null
  inFlightDiscovery = null
}

function isLikelyContainerBridgeIp(ip: string): boolean {
  return /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
}

/** 宿主机局域网 IPv4（供与公网地址并列展示；排除面板容器内 Docker 网桥地址） */
export function resolveLanConnectHost(): string | null {
  const { privateIps } = listInterfaceIpv4Candidates()
  return privateIps.find(ip => !isLikelyContainerBridgeIp(ip)) ?? null
}

/** 从网卡公网候选选取进服地址；无私网回退（局域网见 resolveLanConnectHost） */
export function pickConnectHostFromInterfacePublicIps(publicIps: string[]): ResolvedConnectHost {
  if (publicIps[0]) {
    return { host: publicIps[0], source: 'interface_public', isPlaceholder: false }
  }
  return { host: CONNECT_HOST_PLACEHOLDER, source: 'placeholder', isPlaceholder: true }
}

/**
 * 解析玩家用于 c_connect 的公网/对外宿主机地址：云环境优先公网 IP（元数据 / 出站探测），其次网卡公网；不回落局域网。
 */
export async function resolveDstConnectHost(): Promise<ResolvedConnectHost> {
  const fromEnv = readBrandEnv('BSP_DST_CONNECT_HOST')?.trim()
  if (fromEnv) {
    return { host: fromEnv, source: 'env', isPlaceholder: false }
  }

  if (!isAutoPublicIpProbeDisabled()) {
    const discovered = await discoverPublicIpv4()
    if (discovered) {
      return {
        host: discovered.ip,
        source: discovered.source,
        isPlaceholder: false,
      }
    }
  }

  const { publicIps } = listInterfaceIpv4Candidates()
  return pickConnectHostFromInterfacePublicIps(publicIps)
}

export function connectHostSourceLabel(source: ConnectHostSource): string {
  switch (source) {
    case 'env':
      return '手动配置'
    case 'cloud_metadata':
      return '云厂商元数据'
    case 'ip_echo':
      return '出站 IP 探测'
    case 'interface_public':
      return '网卡公网地址'
    case 'interface_private':
      return '网卡局域网地址'
    case 'placeholder':
      return '未探测到'
  }
}
