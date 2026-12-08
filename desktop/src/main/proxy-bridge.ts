import { session } from 'electron'

export interface ResolvedProxyInfo {
  enabled: boolean
  httpProxy: string
  httpsProxy: string
  noProxy: string
  detectedProxy: string | null
}

const DEFAULT_NO_PROXY = '127.0.0.1,localhost,::1'
const PROBE_URL = 'https://api.steampowered.com'

function normalizeProxyToken(token: string): { url: string, label: string } | null {
  const parts = token.trim().split(/\s+/)
  if (parts.length < 2) {
    return null
  }
  const scheme = parts[0]!.toUpperCase()
  const hostPort = parts[1]!.trim()
  if (!hostPort || hostPort === 'DIRECT') {
    return null
  }
  if (scheme === 'PROXY' || scheme === 'HTTP') {
    const url = hostPort.includes('://') ? hostPort : `http://${hostPort}`
    return { url, label: url }
  }
  if (scheme === 'HTTPS') {
    const url = hostPort.includes('://') ? hostPort : `https://${hostPort}`
    return { url, label: url }
  }
  if (scheme === 'SOCKS5' || scheme === 'SOCKS4' || scheme === 'SOCKS') {
    const protocol = scheme === 'SOCKS4' ? 'socks4' : 'socks5'
    const url = hostPort.includes('://') ? hostPort : `${protocol}://${hostPort}`
    return { url, label: url }
  }
  return null
}

/**
 * 解析 Chromium / Electron resolveProxy 返回的字符串（例如：
 * "PROXY 127.0.0.1:7890; DIRECT"、"SOCKS5 127.0.0.1:7891" 或 "DIRECT"）。
 */
export function parseElectronProxyString(rawProxyString: string): { httpProxy: string, httpsProxy: string, detectedProxy: string | null } {
  const raw = rawProxyString.trim()
  if (!raw || raw.toUpperCase() === 'DIRECT') {
    return { httpProxy: '', httpsProxy: '', detectedProxy: null }
  }
  const entries = raw.split(';')
  for (const entry of entries) {
    const normalized = normalizeProxyToken(entry)
    if (normalized) {
      return {
        httpProxy: normalized.url,
        httpsProxy: normalized.url,
        detectedProxy: normalized.label,
      }
    }
  }
  return { httpProxy: '', httpsProxy: '', detectedProxy: null }
}

export class SystemProxyBridge {
  private followSystem: boolean
  private lastSignature = ''
  private timer: NodeJS.Timeout | null = null
  private lastDetectedProxy: string | null = null

  constructor(initialFollowSystem = true) {
    this.followSystem = initialFollowSystem
  }

  setFollowSystem(follow: boolean): void {
    this.followSystem = follow
  }

  getFollowSystem(): boolean {
    return this.followSystem
  }

  async resolveCurrent(): Promise<ResolvedProxyInfo> {
    let raw = 'DIRECT'
    try {
      raw = await session.defaultSession.resolveProxy(PROBE_URL)
    }
    catch {
      raw = 'DIRECT'
    }
    const parsed = parseElectronProxyString(raw)
    this.lastDetectedProxy = parsed.detectedProxy
    if (!this.followSystem || !parsed.detectedProxy) {
      return {
        enabled: false,
        httpProxy: '',
        httpsProxy: '',
        noProxy: DEFAULT_NO_PROXY,
        detectedProxy: parsed.detectedProxy,
      }
    }
    return {
      enabled: true,
      httpProxy: parsed.httpProxy,
      httpsProxy: parsed.httpsProxy,
      noProxy: DEFAULT_NO_PROXY,
      detectedProxy: parsed.detectedProxy,
    }
  }

  startPolling(onChanged: (info: ResolvedProxyInfo) => void, intervalMs = 15_000): void {
    this.stopPolling()
    this.timer = setInterval(async () => {
      const current = await this.resolveCurrent()
      const sig = `${current.enabled}|${current.httpProxy}|${current.httpsProxy}`
      if (sig !== this.lastSignature) {
        this.lastSignature = sig
        onChanged(current)
      }
    }, intervalMs)
    this.timer.unref?.()
  }

  stopPolling(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  getLastDetectedProxy(): string | null {
    return this.lastDetectedProxy
  }
}
