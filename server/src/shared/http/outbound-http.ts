import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import type { Socket } from 'node:net'
import { resolveSteamProxyConfig, type SteamProxyConfig } from '../../infra/game-adapter/dst/steam-http'

const KLEI_PROXY_ENV_KEYS = [
  'BSP_KLEI_HTTPS_PROXY',
  'BSP_KLEI_HTTP_PROXY',
] as const

const ALWAYS_BYPASS = ['localhost', '127.0.0.1', '::1', '0.0.0.0', 'host.docker.internal']
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024

export interface OutboundHttpRequestOptions {
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  timeoutMs: number
  maxBytes?: number
  proxy?: SteamProxyConfig | null
}

export interface OutboundHttpResponse {
  status: number
  headers: { get: (name: string) => string | null }
  buffer: Buffer
}

export type OutboundHttpFetcher = (
  url: string,
  options: OutboundHttpRequestOptions,
) => Promise<OutboundHttpResponse>

function normalizeProxyUrl(raw: string): string | null {
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.hostname ? parsed.toString() : null
  }
  catch {
    return null
  }
}

export function resolveOutboundProxyConfig(
  env: Record<string, string | undefined> = process.env,
): SteamProxyConfig | null {
  for (const key of KLEI_PROXY_ENV_KEYS) {
    const raw = env[key]?.trim()
    if (!raw) continue
    const normalized = normalizeProxyUrl(raw)
    if (normalized) {
      return { url: normalized, bypass: [...ALWAYS_BYPASS], source: key }
    }
  }
  return resolveSteamProxyConfig(env)
}

function shouldBypassProxy(config: SteamProxyConfig, targetHost: string): boolean {
  const host = targetHost.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return false
  return config.bypass.some(entry => entry && (host === entry || host.endsWith(`.${entry}`)))
}

function openConnectTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: string,
  timeoutMs: number,
): Promise<{ socket: Socket, destroy: () => void }> {
  return new Promise((resolve, reject) => {
    const proxyPort = proxyUrl.port || (proxyUrl.protocol === 'https:' ? '443' : '80')
    const requestModule = proxyUrl.protocol === 'https:' ? https : http
    let settled = false
    let connected: Socket | null = null

    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      connected?.destroy()
      reject(error)
    }

    const headers: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
      'Proxy-Connection': 'Keep-Alive',
    }
    if (proxyUrl.username || proxyUrl.password) {
      const credentials = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(credentials).toString('base64')}`
    }

    const req = requestModule.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: timeoutMs,
    })

    const timer = setTimeout(() => {
      req.destroy()
      fail(new Error('通过代理连接上游超时'))
    }, timeoutMs)

    req.once('connect', (res, socket: Socket) => {
      connected = socket
      if (settled) {
        socket.destroy()
        return
      }
      if (res.statusCode !== 200) {
        socket.destroy()
        fail(new Error(`代理拒绝 CONNECT：HTTP ${res.statusCode ?? 0}`))
        return
      }
      settled = true
      clearTimeout(timer)
      socket.setTimeout(0)
      resolve({ socket, destroy: () => socket.destroy() })
    })
    req.once('timeout', () => {
      req.destroy()
      fail(new Error('通过代理连接上游超时'))
    })
    req.once('error', () => fail(new Error('无法连接到配置的 HTTP 代理')))
    req.end()
  })
}

function requestBufferOverSocket(
  socket: Socket,
  target: URL,
  options: OutboundHttpRequestOptions,
): Promise<OutboundHttpResponse> {
  return new Promise((resolve, reject) => {
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    const isSecure = target.protocol === 'https:'
    const requestModule = isSecure ? https : http
    const agent = isSecure ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false })
    agent.createConnection = () => (isSecure ? tls.connect({ socket, servername: target.hostname }) : socket)

    let settled = false
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      reject(error instanceof Error ? error : new Error('上游请求失败'))
    }

    const req = requestModule.request({
      method: options.method ?? 'GET',
      host: target.hostname,
      port: target.port || (isSecure ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      headers: {
        ...options.headers,
        Host: target.host,
        Connection: 'close',
        ...(options.body === undefined ? {} : { 'Content-Length': String(Buffer.byteLength(options.body)) }),
      },
      agent,
      timeout: options.timeoutMs,
    }, (res) => {
      const status = res.statusCode ?? 0
      const headerMap = new Map<string, string>()
      for (const [k, v] of Object.entries(res.headers)) {
        if (v !== undefined) {
          headerMap.set(k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v))
        }
      }
      const chunks: Buffer[] = []
      let total = 0
      res.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > maxBytes) {
          res.destroy()
          fail(new Error('上游响应体积超出安全上限'))
          return
        }
        chunks.push(chunk)
      })
      res.once('end', () => {
        if (settled) return
        settled = true
        resolve({
          status,
          headers: { get: name => headerMap.get(name.toLowerCase()) ?? null },
          buffer: Buffer.concat(chunks),
        })
      })
      res.once('error', fail)
    })

    req.once('timeout', () => req.destroy(new Error('上游请求超时')))
    req.once('error', fail)
    req.once('close', () => agent.destroy())
    if (options.body !== undefined) {
      req.write(options.body)
    }
    req.end()
  })
}

export async function outboundHttpRequest(
  url: string,
  options: OutboundHttpRequestOptions,
): Promise<OutboundHttpResponse> {
  const target = new URL(url)
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const proxy = options.proxy === undefined ? resolveOutboundProxyConfig() : options.proxy

  if (!proxy || shouldBypassProxy(proxy, target.hostname)) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.timeoutMs)
    try {
      const response = await globalThis.fetch(url, {
        method: options.method ?? 'GET',
        headers: options.headers,
        body: options.body,
        signal: controller.signal,
      })
      if (!response.body) {
        return {
          status: response.status,
          headers: { get: name => response.headers.get(name) },
          buffer: Buffer.alloc(0),
        }
      }
      const reader = response.body.getReader()
      const chunks: Buffer[] = []
      let total = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue
          total += value.byteLength
          if (total > maxBytes) {
            throw new Error('上游响应体积超出安全上限')
          }
          chunks.push(Buffer.from(value))
        }
      }
      finally {
        reader.releaseLock()
      }
      return {
        status: response.status,
        headers: { get: name => response.headers.get(name) },
        buffer: Buffer.concat(chunks),
      }
    }
    catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error('请求 Klei 上游超时，请稍后重试或检查代理设置')
      }
      throw error instanceof Error ? error : new Error('请求 Klei 上游失败')
    }
    finally {
      clearTimeout(timer)
    }
  }

  const proxyUrl = new URL(proxy.url)
  const isSecure = target.protocol === 'https:'
  const targetPort = target.port || (isSecure ? '443' : '80')
  const deadline = Date.now() + options.timeoutMs
  const tunnel = await openConnectTunnel(proxyUrl, target.hostname, targetPort, options.timeoutMs)
  try {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new Error('请求 Klei 上游超时，请稍后重试或检查代理设置')
    }
    return await requestBufferOverSocket(tunnel.socket, target, { ...options, timeoutMs: remaining })
  }
  finally {
    tunnel.destroy()
  }
}
