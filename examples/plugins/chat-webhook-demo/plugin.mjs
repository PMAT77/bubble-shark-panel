#!/usr/bin/env node
/**
 * 社区示例插件：聊天联动与告警转发（API v2，零外部依赖）。
 *
 * 完整展示社区插件常用能力：
 * 1. 通过 SSE 订阅 `player_chat`、`instance_exited_unexpectedly`、`player_joined`、`player_left`；
 * 2. 聊天命中关键词时调用安全公告接口 `/capabilities/console/announce`；
 * 3. 通过宿主代理 `/capabilities/http/fetch` 转发 Webhook（带可选 `x-webhook-secret`）；
 * 4. 通过 `/capabilities/kv/*` 持久化统计数据；
 * 5. 注册回环回调支持配置热更新、快捷动作（`test-webhook`、`reset-stats`）与扩展路由 `GET /stats`。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import process from 'node:process'

const pluginId = process.env.BSP_PLUGIN_ID ?? process.env.GSH_PLUGIN_ID ?? ''
const baseUrl = process.env.BSP_CAPABILITY_URL ?? process.env.GSH_CAPABILITY_URL ?? ''
const token = process.env.BSP_PLUGIN_TOKEN ?? process.env.GSH_PLUGIN_TOKEN ?? ''

const SUBSCRIBED_TYPES = 'player_chat,instance_exited_unexpectedly,player_joined,player_left'
const STATS_KV_KEY = 'stats'

function createEmptyStats() {
  return {
    eventsReceived: 0,
    webhookSent: 0,
    webhookFailed: 0,
    keywordTriggers: 0,
    lastEventAt: null,
  }
}

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`)
}

async function callCapability(pathname, body = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-bsp-plugin-token': token,
    },
    body: JSON.stringify(body),
  })
  let payload = null
  try {
    payload = await response.json()
  }
  catch {
    payload = null
  }
  return { ok: response.ok && payload?.ok !== false, status: response.status, payload }
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    instanceId: typeof src.instanceId === 'string' ? src.instanceId.trim() : '',
    webhookUrl: typeof src.webhookUrl === 'string' ? src.webhookUrl.trim() : '',
    webhookSecret: typeof src.webhookSecret === 'string' ? src.webhookSecret : '',
    triggerKeyword: typeof src.triggerKeyword === 'string' ? src.triggerKeyword.trim() : '!help',
    replyMessage: typeof src.replyMessage === 'string' && src.replyMessage.trim()
      ? src.replyMessage.trim()
      : '欢迎游玩！输入 !help 查看帮助，请文明游戏。',
    forwardCrashAlerts: typeof src.forwardCrashAlerts === 'boolean' ? src.forwardCrashAlerts : true,
    forwardPlayerEvents: typeof src.forwardPlayerEvents === 'boolean' ? src.forwardPlayerEvents : false,
  }
}

function safeEqual(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string' || expected.length !== actual.length) {
    return false
  }
  return timingSafeEqual(Buffer.from(expected), Buffer.from(actual))
}

function writeJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

async function main() {
  if (!pluginId || !baseUrl || !token) {
    log('缺少宿主注入的环境变量：插件必须由面板启动')
    process.exitCode = 1
    return
  }

  let config = normalizeConfig((await callCapability('/capabilities/config/get')).payload?.data)
  let stats = createEmptyStats()
  const savedStatsRes = await callCapability('/capabilities/kv/get', { key: STATS_KV_KEY })
  if (savedStatsRes.ok && savedStatsRes.payload?.data?.value && typeof savedStatsRes.payload.data.value === 'object') {
    stats = { ...createEmptyStats(), ...savedStatsRes.payload.data.value }
  }

  const sseController = new AbortController()
  let stopping = false

  async function persistStats() {
    await callCapability('/capabilities/kv/set', { key: STATS_KV_KEY, value: stats }).catch(() => undefined)
  }

  async function sendWebhook(payload) {
    if (!config.webhookUrl) {
      return { ok: false, status: 0, message: '请先在配置中填写 Webhook 接收地址' }
    }
    const headers = { 'content-type': 'application/json' }
    if (config.webhookSecret) {
      headers['x-webhook-secret'] = config.webhookSecret
    }
    const res = await callCapability('/capabilities/http/fetch', {
      url: config.webhookUrl,
      method: 'POST',
      headers,
      body: JSON.stringify({
        source: pluginId,
        at: new Date().toISOString(),
        ...payload,
      }),
      timeoutMs: 10000,
    })
    if (res.ok && res.payload?.data?.ok) {
      return {
        ok: true,
        status: res.payload.data.status,
        message: `Webhook 发送成功（HTTP ${res.payload.data.status}）`,
      }
    }
    const reason = res.payload?.error ?? `HTTP ${res.payload?.data?.status ?? res.status}`
    return {
      ok: false,
      status: res.payload?.data?.status ?? res.status,
      message: `Webhook 发送失败：${reason}`,
    }
  }

  async function handleEvent(event) {
    if (!event || typeof event !== 'object') return
    if (config.instanceId && event.subjectId !== config.instanceId) {
      return
    }

    stats.eventsReceived += 1
    stats.lastEventAt = event.at || new Date().toISOString()

    let shouldForward = false
    if (event.type === 'player_chat') {
      shouldForward = Boolean(config.webhookUrl)
      if (config.triggerKeyword && typeof event.message === 'string' && event.message.includes(config.triggerKeyword)) {
        const announceRes = await callCapability('/capabilities/console/announce', {
          instanceId: event.subjectId,
          message: config.replyMessage,
        })
        if (announceRes.ok) {
          stats.keywordTriggers += 1
          log(`已响应关键词「${config.triggerKeyword}」向实例 ${event.subjectId} 发送公告`)
        }
        else {
          log(`发送公告失败：${announceRes.payload?.error ?? `HTTP ${announceRes.status}`}`)
        }
      }
    }
    else if (event.type === 'instance_exited_unexpectedly') {
      shouldForward = config.forwardCrashAlerts && Boolean(config.webhookUrl)
    }
    else if (event.type === 'player_joined' || event.type === 'player_left') {
      shouldForward = config.forwardPlayerEvents && Boolean(config.webhookUrl)
    }

    if (shouldForward) {
      const sent = await sendWebhook({
        type: event.type,
        severity: event.severity,
        subjectId: event.subjectId,
        subjectName: event.subjectName,
        message: event.message,
        meta: event.meta ?? null,
      })
      if (sent.ok) {
        stats.webhookSent += 1
      }
      else {
        stats.webhookFailed += 1
        log(sent.message)
      }
    }

    await persistStats()
  }

  async function startEventLoop() {
    let backoffMs = 1000
    while (!stopping && !sseController.signal.aborted) {
      try {
        const res = await fetch(`${baseUrl}/capabilities/events/stream?types=${encodeURIComponent(SUBSCRIBED_TYPES)}`, {
          method: 'GET',
          headers: {
            'x-bsp-plugin-token': token,
            accept: 'text/event-stream',
          },
          signal: sseController.signal,
        })
        if (!res.ok || !res.body) {
          throw new Error(`SSE 订阅失败（HTTP ${res.status}）`)
        }
        backoffMs = 1000
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        try {
          while (!stopping && !sseController.signal.aborted) {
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
                  await handleEvent(JSON.parse(dataLines.join('\n')))
                }
                catch {
                  // 忽略单条损坏事件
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
        if (stopping || sseController.signal.aborted) break
        await new Promise(resolve => setTimeout(resolve, backoffMs))
        backoffMs = Math.min(backoffMs * 2, 15000)
      }
    }
  }

  const callbackSecret = randomBytes(24).toString('hex')
  const callbackServer = http.createServer(async (req, res) => {
    const provided = String(req.headers['x-bsp-callback-secret'] || '')
    if (!safeEqual(callbackSecret, provided)) {
      writeJson(res, 403, { ok: false, error: '回调密钥无效' })
      return
    }
    const method = (req.method || 'GET').toUpperCase()
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    const operator = {
      userId: String(req.headers['x-bsp-operator-id'] || ''),
      account: decodeURIComponent(String(req.headers['x-bsp-operator-account'] || '')),
    }

    try {
      if (method === 'POST' && pathname === '/__bsp/config-updated') {
        const nextRaw = (await callCapability('/capabilities/config/get')).payload?.data
        config = normalizeConfig(nextRaw)
        log(`配置已热更新：关键词「${config.triggerKeyword || '已关闭'}」`)
        writeJson(res, 200, { ok: true })
        return
      }
      if (method === 'POST' && pathname === '/__bsp/action/test-webhook') {
        const sent = await sendWebhook({
          type: 'test',
          severity: 'info',
          message: '这是一条来自 BubbleSharkPanel 社区示例插件的测试消息',
          operator: operator.account || 'unknown',
        })
        writeJson(res, 200, sent)
        return
      }
      if (method === 'POST' && pathname === '/__bsp/action/reset-stats') {
        stats = createEmptyStats()
        await persistStats()
        writeJson(res, 200, { ok: true, message: '统计计数已清零', stats })
        return
      }
      if (method === 'GET' && pathname === '/__bsp/ext/stats') {
        writeJson(res, 200, {
          ok: true,
          pluginId,
          stats,
          targetInstanceId: config.instanceId || null,
          operator,
        })
        return
      }
      writeJson(res, 404, { ok: false, error: `未知端点：${method} ${pathname}` })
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
    throw new Error('回调服务启动失败')
  }
  await callCapability('/capabilities/runtime/register-callback', {
    port: address.port,
    secret: callbackSecret,
  })

  log('聊天联动与告警转发示例已启动')
  void startEventLoop()

  const shutdown = () => {
    if (stopping) return
    stopping = true
    sseController.abort()
    callbackServer.close(() => {
      log('收到停止信号，社区示例插件退出')
      process.exitCode = 0
    })
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}

main().catch((error) => {
  log(`插件启动失败：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
