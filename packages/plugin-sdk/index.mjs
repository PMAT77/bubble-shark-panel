import { randomBytes, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import process from 'node:process'

function readEnv(bspKey, gshKey) {
  return (process.env[bspKey] || (gshKey ? process.env[gshKey] : '') || '').trim()
}

function safeEqual(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false
  if (expected.length !== actual.length) return false
  return timingSafeEqual(Buffer.from(expected), Buffer.from(actual))
}

async function readRequestBody(req, limitBytes = 1024 * 1024) {
  return await new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > limitBytes) {
        reject(new Error('请求体超出限制'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.once('error', reject)
  })
}

function writeJson(res, statusCode, payload) {
  const text = JSON.stringify(payload)
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(text)
}

/**
 * 创建插件宿主上下文（零外部依赖，仅基于 Node.js 内置模块）。
 */
export function createPluginContext() {
  const env = {
    pluginId: readEnv('BSP_PLUGIN_ID', 'GSH_PLUGIN_ID'),
    pluginDir: readEnv('BSP_PLUGIN_DIR', 'GSH_PLUGIN_DIR') || process.cwd(),
    dataDir: readEnv('BSP_PLUGIN_DATA_DIR', 'GSH_PLUGIN_DATA_DIR') || process.cwd(),
    apiVersion: Number(readEnv('BSP_PLUGIN_API_VERSION', 'GSH_PLUGIN_API_VERSION') || '2'),
    capabilityUrl: readEnv('BSP_CAPABILITY_URL', 'GSH_CAPABILITY_URL'),
    token: readEnv('BSP_PLUGIN_TOKEN', 'GSH_PLUGIN_TOKEN'),
  }

  const configChangeHandlers = []
  const actionHandlers = new Map()
  const routeHandlers = []
  const scheduleHandlers = new Map()
  const stopHandlers = []
  const activeAbortControllers = new Set()
  let callbackServer = null
  let callbackSecret = ''
  let shuttingDown = false

  function authHeaders(extra = {}) {
    return {
      'x-bsp-plugin-token': env.token,
      ...extra,
    }
  }

  async function callCapability(pathname, body = {}) {
    const res = await fetch(`${env.capabilityUrl}${pathname}`, {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(body),
    })
    const payload = await res.json()
    if (!res.ok || payload?.ok === false) {
      const err = new Error(payload?.error || `能力调用失败（HTTP ${res.status}）`)
      err.status = res.status
      throw err
    }
    return payload.data
  }

  function hasCallbackConsumers() {
    return (
      configChangeHandlers.length > 0
      || actionHandlers.size > 0
      || routeHandlers.length > 0
      || scheduleHandlers.size > 0
    )
  }

  async function ensureCallbackServer() {
    if (callbackServer) return callbackServer
    callbackSecret = randomBytes(24).toString('hex')
    callbackServer = http.createServer(async (req, res) => {
      const provided = String(req.headers['x-bsp-callback-secret'] || '')
      if (!safeEqual(callbackSecret, provided)) {
        writeJson(res, 403, { ok: false, error: '回调密钥无效' })
        return
      }
      const method = (req.method || 'GET').toUpperCase()
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1')
      const pathname = parsedUrl.pathname
      const operator = {
        userId: String(req.headers['x-bsp-operator-id'] || ''),
        account: decodeURIComponent(String(req.headers['x-bsp-operator-account'] || '')),
      }

      try {
        if (method === 'POST' && pathname === '/__bsp/config-updated') {
          const nextConfig = await callCapability('/capabilities/config/get')
          for (const handler of configChangeHandlers) {
            await handler(nextConfig)
          }
          writeJson(res, 200, { ok: true })
          return
        }

        if (method === 'POST' && pathname.startsWith('/__bsp/schedule/')) {
          const jobId = decodeURIComponent(pathname.slice('/__bsp/schedule/'.length))
          const handler = scheduleHandlers.get(jobId)
          if (!handler) {
            writeJson(res, 404, { ok: false, error: `未注册定时任务：${jobId}` })
            return
          }
          await handler()
          writeJson(res, 200, { ok: true })
          return
        }

        if (method === 'POST' && pathname.startsWith('/__bsp/action/')) {
          const actionId = decodeURIComponent(pathname.slice('/__bsp/action/'.length))
          const handler = actionHandlers.get(actionId)
          if (!handler) {
            writeJson(res, 404, { ok: false, error: `未注册动作：${actionId}` })
            return
          }
          const rawBody = await readRequestBody(req)
          const parsedBody = rawBody ? JSON.parse(rawBody) : {}
          const result = await handler(parsedBody?.payload ?? {}, { operator })
          writeJson(res, 200, result ?? { ok: true })
          return
        }

        if (pathname.startsWith('/__bsp/ext/')) {
          const subPath = pathname.slice('/__bsp/ext'.length) || '/'
          const matched = routeHandlers.find(
            item => (item.method === 'ALL' || item.method === method)
              && (item.path === '*' || item.path === subPath || (item.path.endsWith('*') && subPath.startsWith(item.path.slice(0, -1)))),
          )
          if (!matched) {
            writeJson(res, 404, { ok: false, error: `未匹配扩展路由：${method} ${subPath}` })
            return
          }
          const rawBody = ['GET', 'HEAD', 'OPTIONS'].includes(method) ? '' : await readRequestBody(req)
          let body = rawBody
          if (rawBody && String(req.headers['content-type'] || '').includes('application/json')) {
            try {
              body = JSON.parse(rawBody)
            }
            catch {
              body = rawBody
            }
          }
          const query = Object.fromEntries(parsedUrl.searchParams.entries())
          const result = await matched.handler({ method, path: subPath, query, body, headers: req.headers, operator })
          if (result && typeof result === 'object' && 'status' in result && 'body' in result) {
            const ct = result.contentType || 'application/json; charset=utf-8'
            res.writeHead(Number(result.status) || 200, { 'Content-Type': ct })
            res.end(typeof result.body === 'string' ? result.body : JSON.stringify(result.body))
            return
          }
          writeJson(res, 200, result ?? { ok: true })
          return
        }

        writeJson(res, 404, { ok: false, error: '未知回调端点' })
      }
      catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    })

    await new Promise((resolve, reject) => {
      callbackServer.once('error', reject)
      callbackServer.listen(0, '127.0.0.1', resolve)
    })
    const address = callbackServer.address()
    if (!address || typeof address === 'string') {
      throw new Error('插件回调服务启动失败')
    }
    await callCapability('/capabilities/runtime/register-callback', {
      port: address.port,
      secret: callbackSecret,
    })
    return callbackServer
  }

  function subscribeEvents(types, handler) {
    const typeList = Array.isArray(types) ? types.filter(Boolean) : (types ? [types] : [])
    const query = typeList.length > 0 ? `?types=${encodeURIComponent(typeList.join(','))}` : ''
    const controller = new AbortController()
    activeAbortControllers.add(controller)

    const loop = async () => {
      let backoffMs = 1000
      while (!shuttingDown && !controller.signal.aborted) {
        try {
          const res = await fetch(`${env.capabilityUrl}/capabilities/events/stream${query}`, {
            method: 'GET',
            headers: authHeaders({ accept: 'text/event-stream' }),
            signal: controller.signal,
          })
          if (!res.ok || !res.body) {
            throw new Error(`SSE 订阅失败（HTTP ${res.status}）`)
          }
          backoffMs = 1000
          const reader = res.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ''
          try {
            while (!shuttingDown && !controller.signal.aborted) {
              const { done, value } = await reader.read()
              if (done) break
              buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
              let idx = buffer.indexOf('\n\n')
              while (idx >= 0) {
                const block = buffer.slice(0, idx)
                buffer = buffer.slice(idx + 2)
                const dataLines = []
                for (const line of block.split('\n')) {
                  if (line.startsWith('data:')) {
                    dataLines.push(line.slice(5).trimStart())
                  }
                }
                if (dataLines.length > 0) {
                  try {
                    const event = JSON.parse(dataLines.join('\n'))
                    await handler(event)
                  }
                  catch {
                    // 忽略单条损坏或业务异常事件
                  }
                }
                idx = buffer.indexOf('\n\n')
              }
            }
          }
          finally {
            reader.releaseLock()
          }
        }
        catch {
          if (shuttingDown || controller.signal.aborted) break
          await new Promise(resolve => setTimeout(resolve, backoffMs))
          backoffMs = Math.min(backoffMs * 2, 15_000)
        }
      }
    }

    void loop()
    return () => {
      activeAbortControllers.delete(controller)
      controller.abort()
    }
  }

  async function shutdown() {
    if (shuttingDown) return
    shuttingDown = true
    for (const controller of activeAbortControllers) {
      controller.abort()
    }
    activeAbortControllers.clear()
    for (const handler of stopHandlers) {
      try {
        await handler()
      }
      catch {
        // 忽略退出清理异常
      }
    }
    if (callbackServer) {
      await new Promise((resolve) => {
        callbackServer.close(() => resolve())
      })
      callbackServer = null
    }
  }

  const ctx = {
    env,
    config: {
      get: () => callCapability('/capabilities/config/get'),
      onChange: (handler) => {
        configChangeHandlers.push(handler)
      },
    },
    kv: {
      get: key => callCapability('/capabilities/kv/get', { key }).then(res => res.value),
      set: (key, value) => callCapability('/capabilities/kv/set', { key, value }),
      delete: key => callCapability('/capabilities/kv/delete', { key }),
      list: prefix => callCapability('/capabilities/kv/list', { prefix }).then(res => res.keys),
    },
    instances: {
      list: () => callCapability('/capabilities/instances'),
      endpoints: instanceId => callCapability('/capabilities/instances/endpoints', instanceId ? { instanceId } : {}),
      start: instanceId => callCapability('/capabilities/lifecycle', { instanceId, operation: 'start' }),
      stop: instanceId => callCapability('/capabilities/lifecycle', { instanceId, operation: 'stop' }),
      restart: instanceId => callCapability('/capabilities/lifecycle', { instanceId, operation: 'restart' }),
    },
    host: {
      firewallStatus: () => callCapability('/capabilities/host/firewall-status'),
    },
    daemon: {
      status: profileId => callCapability('/capabilities/daemon/status', { profileId }),
      start: (profileId, config) => callCapability('/capabilities/daemon/start', { profileId, config }),
      stop: profileId => callCapability('/capabilities/daemon/stop', { profileId }),
      query: (profileId, subcommand) => callCapability('/capabilities/daemon/query', { profileId, subcommand }),
    },
    console: {
      recent: (instanceId, lines = 100) => callCapability('/capabilities/console', { instanceId, lines }),
      announce: (instanceId, message) => callCapability('/capabilities/console/announce', { instanceId, message }),
      execRaw: (instanceId, command, shard = 'master') => callCapability('/capabilities/console/exec-raw', { instanceId, command, shard }),
    },
    players: {
      online: instanceId => callCapability('/capabilities/players/online', { instanceId }),
      kick: (instanceId, kuId, worldId) => callCapability('/capabilities/players/kick', { instanceId, kuId, worldId }),
    },
    backups: {
      list: instanceId => callCapability('/capabilities/backups', instanceId ? { instanceId } : {}),
      create: (instanceId, note) => callCapability('/capabilities/backups/create', { instanceId, note }),
      delete: backupId => callCapability('/capabilities/backups/delete', { backupId }),
      stream: async (backupId) => {
        const res = await fetch(`${env.capabilityUrl}/capabilities/backups/${encodeURIComponent(backupId)}/stream`, {
          method: 'GET',
          headers: authHeaders(),
        })
        if (!res.ok) {
          throw new Error(`读取备份流失败（HTTP ${res.status}）`)
        }
        return res
      },
    },
    metrics: {
      host: () => callCapability('/capabilities/metrics'),
    },
    audit: {
      self: limit => callCapability('/capabilities/audit', limit ? { limit } : {}),
      operations: options => callCapability('/capabilities/operations', options || {}),
    },
    http: {
      fetch: (url, init = {}) => callCapability('/capabilities/http/fetch', { url, ...init }),
    },
    events: {
      subscribe: subscribeEvents,
    },
    scheduler: {
      register: async (jobId, intervalSeconds, handler, description) => {
        scheduleHandlers.set(jobId, handler)
        await ensureCallbackServer()
        return callCapability('/capabilities/scheduler/register', { jobId, intervalSeconds, description })
      },
      remove: (jobId) => {
        scheduleHandlers.delete(jobId)
        return callCapability('/capabilities/scheduler/remove', { jobId })
      },
      list: () => callCapability('/capabilities/scheduler/list').then(res => res.jobs),
    },
    actions: {
      handle: (actionId, handler) => {
        actionHandlers.set(actionId, handler)
      },
    },
    routes: {
      handle: (method, subPath, handler) => {
        const normalizedPath = subPath === '*' ? '*' : (subPath.startsWith('/') ? subPath : `/${subPath}`)
        routeHandlers.push({
          method: String(method || 'GET').toUpperCase(),
          path: normalizedPath,
          handler,
        })
      },
    },
    onStop: (handler) => {
      stopHandlers.push(handler)
    },
    log: {
      info: (...args) => console.log(`[${env.pluginId}]`, ...args),
      warn: (...args) => console.warn(`[${env.pluginId}]`, ...args),
      error: (...args) => console.error(`[${env.pluginId}]`, ...args),
    },
    _ensureCallbackServerIfNeeded: async () => {
      if (hasCallbackConsumers()) {
        await ensureCallbackServer()
      }
    },
    _shutdown: shutdown,
  }

  return ctx
}

/**
 * 定义并启动 BubbleSharkPanel 插件（自动接入回调服务与优雅退出）。
 */
export async function definePlugin(setup) {
  const ctx = createPluginContext()
  const onSignal = () => {
    void ctx._shutdown().finally(() => {
      process.exitCode = 0
    })
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  await setup(ctx)
  await ctx._ensureCallbackServerIfNeeded()
  return ctx
}
