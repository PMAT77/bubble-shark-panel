import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import type { Socket } from 'node:net'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { SteamModFetchErrorCode } from '../../../../../shared/contracts/mod'

/**
 * 面板访问 Steam 的出站层。
 *
 * 这一层存在的唯一理由是 **代理**：Node 原生 `fetch` 不读 `HTTPS_PROXY`，而本项目在
 * 受限网络下必须能把 Steam 请求导出去。仓库里没有引入 `undici` 之类的依赖，代理是
 * 用 `node:http`/`node:https`/`node:net` 手写 CONNECT 隧道实现的，因此：
 *
 * - **没配代理时走 `globalThis.fetch`**（保持既有的连接复用与测试桩习惯）；
 * - **配了代理时走原生 http(s) + CONNECT 隧道**。
 *
 * 代价是两条路径，好处是零依赖、且代理只作用于 Steam 请求——不会像全局 dispatcher
 * 那样顺带改变 GitHub / 通知渠道等其他出站的走向。
 */

export class SteamWorkshopFetchError extends Error {
  code: SteamModFetchErrorCode
  retryAfterMs?: number

  constructor(code: SteamModFetchErrorCode, message: string, retryAfterMs?: number) {
    super(message)
    this.name = 'SteamWorkshopFetchError'
    this.code = code
    this.retryAfterMs = retryAfterMs
  }
}

export function isSteamWorkshopFetchError(error: unknown): error is SteamWorkshopFetchError {
  return error instanceof SteamWorkshopFetchError
}

export interface SteamProxyConfig {
  /** 代理地址（已补全 scheme） */
  url: string
  /** 不走代理的主机后缀，小写、无端口 */
  bypass: string[]
  /** 来源环境变量名，仅用于自检展示 */
  source: string
}

/** 代理相关的环境变量，按优先级排列 */
const PROXY_ENV_KEYS = [
  'BSP_STEAM_HTTPS_PROXY',
  'BSP_STEAM_HTTP_PROXY',
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
] as const

const NO_PROXY_ENV_KEYS = ['BSP_STEAM_NO_PROXY', 'NO_PROXY', 'no_proxy'] as const

/** 无论配没配 NO_PROXY 都要绕过的本地地址，避免把面板自身/同机服务导进代理 */
const ALWAYS_BYPASS = ['localhost', '127.0.0.1', '::1', '0.0.0.0', 'host.docker.internal']

/**
 * 解析面板 Steam 出站代理。
 *
 * 顺序：本项目专用变量优先于进程通用的 `HTTPS_PROXY`/`HTTP_PROXY`，这样在
 * 「宿主机已经有全局代理、但只想让 Steam 走它」的场景下也能精确控制。
 */
export function resolveSteamProxyConfig(
  env: Record<string, string | undefined> = process.env,
): SteamProxyConfig | null {
  for (const key of PROXY_ENV_KEYS) {
    const raw = env[key]?.trim()
    if (!raw) {
      continue
    }
    const normalized = normalizeProxyUrl(raw)
    if (!normalized) {
      console.warn(`[steam-workshop] ${key} 不是可用的代理地址，已忽略：${redactProxyUrl(raw)}`)
      continue
    }
    const bypass = new Set(ALWAYS_BYPASS)
    for (const noProxyKey of NO_PROXY_ENV_KEYS) {
      for (const entry of (env[noProxyKey] ?? '').split(',')) {
        const host = normalizeBypassEntry(entry)
        if (host) {
          bypass.add(host)
        }
      }
    }
    return { url: normalized, bypass: [...bypass], source: key }
  }
  return null
}

/** 供自检展示：不回显凭据 */
export function describeSteamProxy(config: SteamProxyConfig | null): {
  enabled: boolean
  source: string | null
  host: string | null
} {
  if (!config) {
    return { enabled: false, source: null, host: null }
  }
  let host: string | null = null
  try {
    const parsed = new URL(config.url)
    host = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname
  }
  catch {
    host = null
  }
  return { enabled: true, source: config.source, host }
}

function redactProxyUrl(raw: string): string {
  return raw.replace(/\/\/[^@/]*@/, '//***@')
}

function normalizeProxyUrl(raw: string): string | null {
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    if (!parsed.hostname) {
      return null
    }
    return parsed.toString()
  }
  catch {
    return null
  }
}

function normalizeBypassEntry(entry: string): string {
  const trimmed = entry.trim().toLowerCase()
  if (!trimmed) {
    return ''
  }
  // NO_PROXY 允许写成 "example.com:8080"、"*.example.com" 或 "[::1]"
  return trimmed
    .replace(/^\*\./, '')
    .replace(/^\[|\]$/g, '')
    .replace(/:\d+$/, '')
}

function shouldBypassProxy(config: SteamProxyConfig, targetHost: string): boolean {
  const host = targetHost.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) {
    return false
  }
  return config.bypass.some((entry) => {
    if (!entry) {
      return false
    }
    return host === entry || host.endsWith(`.${entry}`)
  })
}

export interface SteamRequestOptions {
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  timeoutMs: number
  /** 显式指定代理；不传则按环境变量解析（测试用它注入进程内傀儡代理） */
  proxy?: SteamProxyConfig | null
}

export interface SteamHttpResponse {
  status: number
  headers: { get: (name: string) => string | null }
  text: () => Promise<string>
  json: () => Promise<unknown>
}

/**
 * 发一个 Steam 出站请求。状态码不在这里判错——各调用点对 429/5xx 的措辞和
 * `Retry-After` 处理略有差异，保持在那里可以避免行为漂移。
 */
export interface SteamFileDownloadOptions {
  timeoutMs: number
  proxy?: SteamProxyConfig | null
  maxRedirects?: number
}

/** 二进制文件流式下载（支持 CONNECT 代理隧道与重定向，供 Windows SteamCMD ZIP 拉取复用）。 */
export async function steamHttpDownloadToFile(
  url: string,
  targetPath: string,
  options: SteamFileDownloadOptions,
): Promise<{ status: number, bytesWritten: number }> {
  const maxRedirects = options.maxRedirects ?? 5
  let currentUrl = url
  const deadline = Date.now() + options.timeoutMs

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new SteamWorkshopFetchError('STEAM_TIMEOUT', '下载超时')
    }
    const target = new URL(currentUrl)
    const proxy = options.proxy === undefined ? resolveSteamProxyConfig() : options.proxy
    if (!proxy || shouldBypassProxy(proxy, target.hostname)) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), remaining)
      try {
        const response = await globalThis.fetch(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
        })
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location')
          if (!location) {
            throw new SteamWorkshopFetchError('STEAM_UPSTREAM_UNAVAILABLE', `下载重定向缺少目标地址（HTTP ${response.status}）`)
          }
          currentUrl = new URL(location, currentUrl).toString()
          continue
        }
        if (!response.ok || !response.body) {
          throw new SteamWorkshopFetchError('STEAM_UPSTREAM_UNAVAILABLE', `下载失败：HTTP ${response.status}`)
        }
        const out = fs.createWriteStream(targetPath)
        let bytesWritten = 0
        const counter = Readable.from(async function * () {
          const reader = response.body!.getReader()
          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              if (value) {
                bytesWritten += value.byteLength
                yield Buffer.from(value)
              }
            }
          }
          finally {
            reader.releaseLock()
          }
        }())
        await pipeline(counter, out)
        return { status: response.status, bytesWritten }
      }
      catch (error) {
        fs.rmSync(targetPath, { force: true })
        throw normalizeNetworkError(error)
      }
      finally {
        clearTimeout(timer)
      }
    }

    const proxyUrl = new URL(proxy.url)
    const isSecure = target.protocol === 'https:'
    const targetPort = target.port || (isSecure ? '443' : '80')
    const tunnel = await openTunnel(proxyUrl, target.hostname, targetPort, remaining)
    try {
      const result = await downloadViaTunnel(tunnel.socket, target, targetPath, deadline - Date.now())
      if (result.redirectLocation) {
        currentUrl = new URL(result.redirectLocation, currentUrl).toString()
        continue
      }
      return { status: result.status, bytesWritten: result.bytesWritten }
    }
    catch (error) {
      fs.rmSync(targetPath, { force: true })
      throw normalizeNetworkError(error)
    }
    finally {
      tunnel.destroy()
    }
  }
  throw new SteamWorkshopFetchError('STEAM_UPSTREAM_UNAVAILABLE', '下载重定向次数过多')
}

function downloadViaTunnel(
  socket: Socket,
  target: URL,
  targetPath: string,
  timeoutMs: number,
): Promise<{ status: number, bytesWritten: number, redirectLocation?: string }> {
  return new Promise((resolve, reject) => {
    if (timeoutMs <= 0) {
      reject(new SteamWorkshopFetchError('STEAM_TIMEOUT', '下载超时'))
      return
    }
    const isSecure = target.protocol === 'https:'
    const reqModule = isSecure ? https : http
    const agent = createTunnelAgent(socket, isSecure, target.hostname)
    const requestOptions: https.RequestOptions = {
      method: 'GET',
      host: target.hostname,
      port: target.port || (isSecure ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      headers: {
        Host: target.host,
        Connection: 'close',
      },
      agent,
      timeout: timeoutMs,
    }

    const req = reqModule.request(requestOptions, (res) => {
      const status = res.statusCode ?? 0
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume()
        resolve({ status, bytesWritten: 0, redirectLocation: res.headers.location })
        return
      }
      if (status < 200 || status >= 300) {
        res.resume()
        reject(new SteamWorkshopFetchError('STEAM_UPSTREAM_UNAVAILABLE', `下载失败：HTTP ${status}`))
        return
      }
      const out = fs.createWriteStream(targetPath)
      let bytesWritten = 0
      res.on('data', (chunk: Buffer) => {
        bytesWritten += chunk.length
      })
      void pipeline(res, out)
        .then(() => resolve({ status, bytesWritten }))
        .catch(err => reject(err))
    })
    req.on('timeout', () => {
      req.destroy(new SteamWorkshopFetchError('STEAM_TIMEOUT', '下载超时'))
    })
    req.on('error', err => reject(err))
    req.on('close', () => agent.destroy())
    req.end()
  })
}

export async function steamHttpRequest(
  url: string,
  options: SteamRequestOptions,
): Promise<SteamHttpResponse> {
  const target = new URL(url)
  const proxy = options.proxy === undefined ? resolveSteamProxyConfig() : options.proxy
  if (!proxy || shouldBypassProxy(proxy, target.hostname)) {
    return await fetchResponse(url, options)
  }
  return await tunneledResponse(target, proxy, options)
}

async function fetchResponse(
  url: string,
  options: SteamRequestOptions,
): Promise<SteamHttpResponse> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs)
  try {
    const response = await globalThis.fetch(url, {
      method: options.method ?? 'GET',
      headers: options.headers,
      body: options.body,
      signal: controller.signal,
    })
    const body = await response.text()
    return {
      status: response.status,
      headers: { get: (name: string) => response.headers.get(name) },
      text: async () => body,
      json: async () => JSON.parse(body) as unknown,
    }
  }
  catch (error) {
    throw normalizeNetworkError(error)
  }
  finally {
    clearTimeout(timer)
  }
}

async function tunneledResponse(
  target: URL,
  proxy: SteamProxyConfig,
  options: SteamRequestOptions,
): Promise<SteamHttpResponse> {
  const proxyUrl = new URL(proxy.url)
  const deadline = Date.now() + options.timeoutMs
  const isSecureTarget = target.protocol === 'https:'
  const targetPort = target.port || (isSecureTarget ? '443' : '80')

  const tunnel = await openTunnel(proxyUrl, target.hostname, targetPort, options.timeoutMs)
  try {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new SteamWorkshopFetchError('STEAM_TIMEOUT', '请求 Steam 超时')
    const response = await requestOverSocket(tunnel.socket, {
      secure: isSecureTarget,
      servername: target.hostname,
      headers: {
        ...options.headers,
        // CONNECT 隧道里 Host 必须由我们自己补，否则上游看到的是代理地址
        Host: target.host,
        ...(options.body === undefined
          ? {}
          : { 'Content-Length': String(Buffer.byteLength(options.body)) }),
      },
      method: options.method ?? 'GET',
      body: options.body,
      path: `${target.pathname}${target.search}`,
      timeoutMs: remaining,
    })
    return response
  }
  catch (error) {
    tunnel.destroy()
    throw normalizeNetworkError(error)
  }
}

interface Tunnel {
  socket: Socket
  destroy: () => void
}

/** 通过代理建立 CONNECT 隧道，返回已连到目标主机的裸 socket */
function openTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: string,
  timeoutMs: number,
): Promise<Tunnel> {
  return new Promise<Tunnel>((resolve, reject) => {
    const proxyPort = proxyUrl.port || (proxyUrl.protocol === 'https:' ? '443' : '80')
    const proxySecure = proxyUrl.protocol === 'https:'
    const requestModule = proxySecure ? https : http

    let settled = false
    let socket: Socket | null = null
    const fail = (error: unknown) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      socket?.destroy()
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

    const request = requestModule.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: timeoutMs,
    })
    const timer = setTimeout(() => {
      request.destroy()
      fail(new SteamWorkshopFetchError('STEAM_TIMEOUT', '请求 Steam 超时'))
    }, timeoutMs)

    request.once('connect', (response, connectedSocket: Socket) => {
      socket = connectedSocket
      if (settled) {
        connectedSocket.destroy()
        return
      }
      if (response.statusCode !== 200) {
        connectedSocket.destroy()
        fail(new SteamWorkshopFetchError(
          'STEAM_UPSTREAM_UNAVAILABLE',
          `代理拒绝 CONNECT：HTTP ${response.statusCode}`,
        ))
        return
      }
      settled = true
      clearTimeout(timer)
      // 隧道建立后由业务请求自己管超时，这里清掉代理连接的超时
      connectedSocket.setTimeout(0)
      resolve({
        socket: connectedSocket,
        destroy: () => connectedSocket.destroy(),
      })
    })
    request.once('timeout', () => {
      request.destroy()
      fail(new SteamWorkshopFetchError('STEAM_TIMEOUT', '请求 Steam 超时'))
    })
    request.once('error', (error) => {
      fail(new SteamWorkshopFetchError(
        'STEAM_UPSTREAM_UNAVAILABLE',
        `无法连接代理：${sanitizeMessage(error.message)}`,
      ))
    })
    request.end()
  })
}

interface TunneledRequestOptions {
  secure: boolean
  servername: string
  headers: Record<string, string>
  method: string
  body: string | undefined
  path: string
  timeoutMs: number
}

/** 隧道响应的内存上限：创意工坊浏览页约 650 KB，留足余量但不允许无限膨胀 */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024

/**
 * 把请求写进已经建立的隧道 socket。
 *
 * `http.request` 的 `createConnection` 选项只有在不走 Agent 时才生效，
 * 而 `agent: false` 会改用一个默认 Agent——结果就是 Node 自己去连目标地址，
 * 隧道形同虚设（本机源站能连上，真实网络下则直接失败）。显式构造一个
 * 单次使用的 Agent 才能保证连接一定来自隧道。
 */
function createTunnelAgent(socket: Socket, secure: boolean, servername: string): http.Agent {
  const agent = secure ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false })
  agent.createConnection = () => (secure ? tls.connect({ socket, servername }) : socket)
  return agent
}

/**
 * 在已建立的 CONNECT 隧道上发一条 HTTP 请求。
 *
 * 这里交给 Node 的 `http(s).request` 而不是手写请求/响应解析：chunked 解码、
 * 多字节 UTF-8、超时与连接生命周期都由 Node 负责。手写版本把整个响应先转成
 * 字符串、再按「字节数」切分块，中文页面会被切碎——创意工坊改版前就存在这个
 * 隐性故障，只是旧页面里非 ASCII 内容不在前 48 KB，才没有暴露。
 */
function requestOverSocket(
  socket: Socket,
  options: TunneledRequestOptions,
): Promise<SteamHttpResponse> {
  return new Promise<SteamHttpResponse>((resolve, reject) => {
    let settled = false
    const fail = (error: unknown) => {
      if (settled) {
        return
      }
      settled = true
      reject(normalizeNetworkError(error))
    }

    const requestModule = options.secure ? https : http
    const agent = createTunnelAgent(socket, options.secure, options.servername)
    const requestOptions: https.RequestOptions = {
      method: options.method,
      host: options.servername,
      path: options.path || '/',
      headers: {
        ...options.headers,
        // 隧道里 Host 由调用方补；这里再兜一次，避免上游看到代理地址
        Host: options.headers.Host ?? options.servername,
        // 一次性连接，收完即断，不必等对端关连接
        Connection: 'close',
        // 让 Node 按原始字节处理 body，避免上游因协商返回压缩流
        'Accept-Encoding': 'identity',
      },
      agent,
      timeout: options.timeoutMs,
    }

    const request = requestModule.request(requestOptions, (response) => {
      const status = response.statusCode ?? 0
      const headers = new Map<string, string>()
      for (const [name, value] of Object.entries(response.headers)) {
        if (name === undefined || value === undefined) {
          continue
        }
        headers.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value))
      }

      const chunks: Buffer[] = []
      let received = 0
      response.on('data', (chunk: Buffer) => {
        received += chunk.length
        if (received > MAX_RESPONSE_BYTES) {
          response.destroy()
          fail(new SteamWorkshopFetchError('STEAM_UPSTREAM_UNAVAILABLE', 'Steam 响应体过大'))
          return
        }
        chunks.push(chunk)
      })
      response.once('end', () => {
        if (settled) {
          return
        }
        settled = true
        const body = Buffer.concat(chunks).toString('utf8')
        resolve({
          status,
          headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
          text: async () => body,
          json: async () => JSON.parse(body) as unknown,
        })
      })
      response.once('error', (error) => fail(error))
    })

    request.once('timeout', () => {
      request.destroy(new SteamWorkshopFetchError('STEAM_TIMEOUT', '请求 Steam 超时'))
    })
    request.once('error', (error) => fail(error))
    // 单次连接的 Agent 不缓存 socket，请求结束后显式释放
    request.once('close', () => agent.destroy())
    if (options.body !== undefined) {
      request.write(options.body)
    }
    request.end()
  })
}

function normalizeNetworkError(error: unknown): SteamWorkshopFetchError {
  if (isSteamWorkshopFetchError(error)) {
    return error
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError') {
      return new SteamWorkshopFetchError('STEAM_TIMEOUT', '请求 Steam 超时')
    }
    if (error.message.includes('fetch failed') || error.message.includes('socket hang up')) {
      return new SteamWorkshopFetchError('STEAM_UPSTREAM_UNAVAILABLE', '无法连接 Steam 创意工坊')
    }
    return new SteamWorkshopFetchError('STEAM_UPSTREAM_UNAVAILABLE', sanitizeMessage(error.message))
  }
  return new SteamWorkshopFetchError('STEAM_UPSTREAM_UNAVAILABLE', '无法连接 Steam 创意工坊')
}

/**
 * 把网络层的原始报错压成人能看的短句。
 *
 * 这里只做「去噪」，不做「翻译」——真正的用户文案由 `steam-workshop.ts` 决定。
 * 之所以不能直接回显：Node 的报错会带上代理地址甚至凭据。
 */
function sanitizeMessage(message: string): string {
  const normalized = message.trim()
  if (!normalized) {
    return '无法连接 Steam 创意工坊'
  }
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|socket hang up/i.test(normalized)) {
    return '无法连接 Steam 创意工坊'
  }
  return normalized
}
