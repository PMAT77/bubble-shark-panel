import dns from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import type { Socket } from 'node:net'

export interface DnsLookupEntry {
  address: string
  family: number
}

export type DnsLookupFn = (hostname: string) => Promise<DnsLookupEntry[]>

export class UrlGuardError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UrlGuardError'
  }
}

function defaultDnsLookup(hostname: string): Promise<DnsLookupEntry[]> {
  return dns.lookup(hostname, { all: true, verbatim: true })
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const nums = parts.map((part) => {
    if (!/^\d+$/.test(part)) return -1
    const n = Number(part)
    return n >= 0 && n <= 255 ? n : -1
  })
  if (nums.some(n => n < 0)) return null
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
}

function unwrapIpv4MappedIpv6(ip: string): string | null {
  const lower = ip.toLowerCase()
  const mappedDotted = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mappedDotted) return mappedDotted[1]!
  const mappedHex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  if (mappedHex) {
    const hi = Number.parseInt(mappedHex[1]!, 16)
    const lo = Number.parseInt(mappedHex[2]!, 16)
    return `${(hi >> 8) & 0xFF}.${hi & 0xFF}.${(lo >> 8) & 0xFF}.${lo & 0xFF}`
  }
  return null
}

/** 云元数据地址（无论任何开关都必须硬拦截） */
export function isCloudMetadataIp(rawIp: string): boolean {
  const trimmed = rawIp.trim().replace(/^\[|\]$/g, '').toLowerCase()
  const mapped = unwrapIpv4MappedIpv6(trimmed)
  const ip = mapped ?? trimmed
  const v4 = parseIpv4Octets(ip)
  if (v4) {
    const [a, b, c, d] = v4
    // 链路本地与 AWS/GCP/Azure 元数据段 169.254.0.0/16
    if (a === 169 && b === 254) return true
    // 阿里云元数据 100.100.100.200
    if (a === 100 && b === 100 && c === 100 && d === 200) return true
    return false
  }
  if (ip === 'fd00:ec2::254') return true
  if (ip.startsWith('fe80:')) return true
  return false
}

/** 回环、私网或链路本地地址 */
export function isLocalOrPrivateIp(rawIp: string): boolean {
  const trimmed = rawIp.trim().replace(/^\[|\]$/g, '').toLowerCase()
  const mapped = unwrapIpv4MappedIpv6(trimmed)
  const ip = mapped ?? trimmed
  const v4 = parseIpv4Octets(ip)
  if (v4) {
    const [a, b] = v4
    if (a === 0 || a === 127 || a === 10) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  if (ip === '::1' || ip === '::') return true
  if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) return true
  return false
}

export function isLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, '')
  return (
    lower === 'localhost'
    || lower.endsWith('.localhost')
    || lower === 'host.docker.internal'
    || lower.endsWith('.local')
  )
}

function isBlockedMetadataHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, '')
  return lower === 'metadata.google.internal' || lower === 'metadata.goog'
}

export interface AssertSafeTargetUrlOptions {
  allowLocalAddress: boolean
  dnsLookup?: DnsLookupFn
  /** 仅允许 https（默认同时允许 http/https） */
  httpsOnly?: boolean
  /** 可选域名白名单（精确匹配或子域匹配） */
  allowedHosts?: readonly string[]
  /** 自定义内网拦截提示语（保持不同业务模块原有文案） */
  localAddressMessage?: string
  /** 自定义 DNS 解析到内网时的提示语 */
  dnsLocalAddressMessage?: (hostname: string) => string
  /** 可选错误工厂（供模块维持各自 Error 子类兼容） */
  createError?: (message: string) => Error
}

function hostMatchesAllowlist(hostname: string, allowedHosts: readonly string[]): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, '')
  return allowedHosts.some((raw) => {
    const entry = raw.trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '')
    if (!entry) return false
    return lower === entry || lower.endsWith(`.${entry}`)
  })
}

export async function assertSafeTargetUrl(
  rawUrl: string,
  options: AssertSafeTargetUrlOptions,
): Promise<URL> {
  const makeError = options.createError ?? (msg => new UrlGuardError(msg))
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  }
  catch {
    throw makeError('接口地址格式无效，请输入完整的 http:// 或 https:// 地址')
  }

  if (options.httpsOnly ? parsed.protocol !== 'https:' : (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    throw makeError(options.httpsOnly ? '仅支持 https:// 协议' : '仅支持 http:// 或 https:// 协议')
  }
  if (parsed.username || parsed.password) {
    throw makeError('接口地址中不允许嵌入账号密码')
  }

  const rawHost = parsed.hostname.replace(/^\[|\]$/g, '').trim()
  if (!rawHost) {
    throw makeError('接口地址缺少主机名')
  }
  if (isBlockedMetadataHostname(rawHost)) {
    throw makeError('安全策略已拦截云元数据地址')
  }
  if (options.allowedHosts && options.allowedHosts.length > 0 && !hostMatchesAllowlist(rawHost, options.allowedHosts)) {
    throw makeError(`目标域名 ${rawHost} 不在允许的出网白名单内`)
  }

  const localMsg = options.localAddressMessage ?? '默认禁止访问本地或内网地址'
  const dnsLocalMsg = options.dnsLocalAddressMessage ?? ((host: string) => `域名 ${host} 解析到了内网或回环地址，已拦截`)

  const ipVersion = net.isIP(rawHost)
  if (ipVersion > 0) {
    if (isCloudMetadataIp(rawHost)) {
      throw makeError('安全策略已拦截云元数据/链路本地地址')
    }
    if (!options.allowLocalAddress && isLocalOrPrivateIp(rawHost)) {
      throw makeError(localMsg)
    }
    return parsed
  }

  if (!options.allowLocalAddress && isLocalHostname(rawHost)) {
    throw makeError(localMsg)
  }

  const lookup = options.dnsLookup ?? defaultDnsLookup
  let entries: DnsLookupEntry[] = []
  try {
    entries = await lookup(rawHost)
  }
  catch {
    // 解析失败时交给后续网络层返回更直接的连接错误，但仍拒绝非白名单字面量
    return parsed
  }
  for (const entry of entries) {
    if (isCloudMetadataIp(entry.address)) {
      throw makeError(`域名 ${rawHost} 解析到了受保护的云元数据地址，已拦截`)
    }
    if (!options.allowLocalAddress && isLocalOrPrivateIp(entry.address)) {
      throw makeError(dnsLocalMsg(rawHost))
    }
  }
  return parsed
}

const DEFAULT_PROXY_ENV_KEYS = [
  'BSP_AI_HTTPS_PROXY',
  'BSP_AI_HTTP_PROXY',
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'BSP_STEAM_HTTPS_PROXY',
] as const

const DEFAULT_NO_PROXY_ENV_KEYS = ['BSP_AI_NO_PROXY', 'NO_PROXY', 'no_proxy'] as const

function shouldBypassProxy(hostname: string, env: Record<string, string | undefined>, noProxyKeys: readonly string[]): boolean {
  const lower = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (isLocalHostname(lower)) return true
  if (net.isIP(lower) > 0 && isLocalOrPrivateIp(lower)) return true
  for (const key of noProxyKeys) {
    const entries = (env[key] ?? '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean)
    for (const entry of entries) {
      if (entry === '*') return true
      const bare = entry.startsWith('.') ? entry.slice(1) : entry
      if (lower === bare || lower.endsWith(`.${bare}`)) return true
    }
  }
  return false
}

export function resolveOutboundProxyUrl(
  targetHostname: string,
  env: Record<string, string | undefined> = process.env,
  proxyKeys: readonly string[] = DEFAULT_PROXY_ENV_KEYS,
  noProxyKeys: readonly string[] = DEFAULT_NO_PROXY_ENV_KEYS,
): string | null {
  if (shouldBypassProxy(targetHostname, env, noProxyKeys)) return null
  for (const key of proxyKeys) {
    const raw = env[key]?.trim()
    if (!raw) continue
    const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`
    try {
      const parsed = new URL(normalized)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.toString()
      }
    }
    catch {
      continue
    }
  }
  return null
}

export interface SafeHttpResponse {
  ok: boolean
  status: number
  statusText: string
  headers: Headers
  body: ReadableStream<Uint8Array> | null
  text(): Promise<string>
  json<T = unknown>(): Promise<T>
  cancel(): Promise<void>
}

export interface SafeHttpRequestInit {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD'
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
  timeoutMs?: number
  allowLocalAddress: boolean
  useSystemProxy: boolean
  httpsOnly?: boolean
  allowedHosts?: readonly string[]
  dnsLookup?: DnsLookupFn
  localAddressMessage?: string
  dnsLocalAddressMessage?: (hostname: string) => string
  createError?: (message: string) => Error
}

function combineSignals(userSignal: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal
  cleanup: () => void
} {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('请求上游超时')), timeoutMs)
  timer.unref?.()
  const onAbort = () => controller.abort(userSignal?.reason)
  if (userSignal) {
    if (userSignal.aborted) controller.abort(userSignal.reason)
    else userSignal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      userSignal?.removeEventListener('abort', onAbort)
    },
  }
}

function toNodeHeaders(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers()
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item)
    }
    else if (typeof value === 'string') {
      headers.set(key, value)
    }
  }
  return headers
}

async function openProxyConnectTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  signal: AbortSignal,
): Promise<Socket> {
  return await new Promise<Socket>((resolve, reject) => {
    const proxyIsHttps = proxyUrl.protocol === 'https:'
    const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : (proxyIsHttps ? 443 : 80)
    const connectHeaders: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
    }
    if (proxyUrl.username || proxyUrl.password) {
      const auth = Buffer.from(
        `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
      ).toString('base64')
      connectHeaders['Proxy-Authorization'] = `Basic ${auth}`
    }
    const requester = proxyIsHttps ? https.request : http.request
    const req = requester({
      hostname: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: connectHeaders,
    })

    const onAbort = () => {
      req.destroy(new Error('请求已取消'))
      reject(new Error('请求已取消'))
    }
    if (signal.aborted) {
      reject(new Error('请求已取消'))
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })

    req.once('connect', (res, socket) => {
      signal.removeEventListener('abort', onAbort)
      if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
        resolve(socket)
      }
      else {
        socket.destroy()
        reject(new Error(`HTTP 代理 CONNECT 失败（HTTP ${res.statusCode ?? 0}）`))
      }
    })
    req.once('error', (error) => {
      signal.removeEventListener('abort', onAbort)
      reject(error)
    })
    req.end()
  })
}

async function requestViaHttpProxy(
  target: URL,
  proxyRaw: string,
  init: SafeHttpRequestInit,
  signal: AbortSignal,
  cleanup: () => void,
): Promise<SafeHttpResponse> {
  const makeError = init.createError ?? (msg => new UrlGuardError(msg))
  const proxyUrl = new URL(proxyRaw)
  const isHttps = target.protocol === 'https:'
  const targetPort = target.port ? Number(target.port) : (isHttps ? 443 : 80)

  let tunnelSocket: Socket | null = null
  try {
    if (isHttps) {
      tunnelSocket = await openProxyConnectTunnel(proxyUrl, target.hostname, targetPort, signal)
    }

    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const headers: Record<string, string> = {
        Host: target.host,
        ...init.headers,
      }
      if (init.body !== undefined) {
        headers['Content-Length'] = String(Buffer.byteLength(init.body, 'utf8'))
      }

      let req: http.ClientRequest
      if (isHttps && tunnelSocket) {
        const tlsSocket = tls.connect({
          socket: tunnelSocket,
          servername: target.hostname,
        })
        req = https.request({
          hostname: target.hostname,
          port: targetPort,
          method: init.method,
          path: `${target.pathname}${target.search}`,
          headers,
          createConnection: () => tlsSocket,
        })
      }
      else {
        const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : (proxyUrl.protocol === 'https:' ? 443 : 80)
        if (proxyUrl.username || proxyUrl.password) {
          const auth = Buffer.from(
            `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
          ).toString('base64')
          headers['Proxy-Authorization'] = `Basic ${auth}`
        }
        const requester = proxyUrl.protocol === 'https:' ? https.request : http.request
        req = requester({
          hostname: proxyUrl.hostname,
          port: proxyPort,
          method: init.method,
          path: target.toString(),
          headers,
        })
      }

      const onAbort = () => {
        req.destroy(new Error('请求已取消'))
      }
      if (signal.aborted) {
        req.destroy(new Error('请求已取消'))
        reject(new Error('请求已取消'))
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      req.once('response', (incoming) => {
        signal.removeEventListener('abort', onAbort)
        resolve(incoming)
      })
      req.once('error', (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      })
      if (init.body !== undefined) req.write(init.body, 'utf8')
      req.end()
    })

    const status = res.statusCode ?? 0
    // 禁止重定向，防 SSRF 跳转绕过
    if (status >= 300 && status < 400) {
      res.destroy()
      cleanup()
      throw makeError(`上游返回重定向（HTTP ${status}），出于安全策略已拦截`)
    }

    const onStreamAbort = () => {
      res.destroy(new Error('请求已取消'))
    }
    signal.addEventListener('abort', onStreamAbort, { once: true })

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        res.on('data', (chunk: Buffer | Uint8Array) => {
          controller.enqueue(new Uint8Array(chunk))
        })
        res.once('end', () => {
          signal.removeEventListener('abort', onStreamAbort)
          cleanup()
          controller.close()
        })
        res.once('error', (err) => {
          signal.removeEventListener('abort', onStreamAbort)
          cleanup()
          controller.error(err)
        })
      },
      cancel() {
        signal.removeEventListener('abort', onStreamAbort)
        cleanup()
        res.destroy()
      },
    })

    const readText = async () => {
      const reader = body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          chunks.push(value)
          total += value.byteLength
        }
      }
      finally {
        reader.releaseLock()
      }
      const merged = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
      }
      return new TextDecoder().decode(merged)
    }

    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: res.statusMessage ?? '',
      headers: toNodeHeaders(res.headers),
      body,
      text: readText,
      json: async <T>() => JSON.parse(await readText()) as T,
      cancel: async () => {
        signal.removeEventListener('abort', onStreamAbort)
        cleanup()
        res.destroy()
      },
    }
  }
  catch (error) {
    tunnelSocket?.destroy()
    cleanup()
    throw error
  }
}

/** 统一安全的出站 HTTP 请求入口（SSRF 防护 + 禁重定向 + 零依赖代理隧道） */
export async function safeHttpRequest(rawUrl: string, init: SafeHttpRequestInit): Promise<SafeHttpResponse> {
  const target = await assertSafeTargetUrl(rawUrl, init)
  const { signal, cleanup } = combineSignals(init.signal, init.timeoutMs ?? 90_000)
  const proxyUrl = init.useSystemProxy ? resolveOutboundProxyUrl(target.hostname) : null

  if (proxyUrl) {
    return await requestViaHttpProxy(target, proxyUrl, init, signal, cleanup)
  }

  try {
    const response = await globalThis.fetch(target.toString(), {
      method: init.method,
      headers: init.headers,
      body: init.body,
      signal,
      redirect: 'error',
    })
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      body: response.body,
      text: async () => {
        try {
          return await response.text()
        }
        finally {
          cleanup()
        }
      },
      json: async <T>() => {
        try {
          return await response.json() as T
        }
        finally {
          cleanup()
        }
      },
      cancel: async () => {
        cleanup()
        await response.body?.cancel()
      },
    }
  }
  catch (error) {
    cleanup()
    throw error
  }
}
