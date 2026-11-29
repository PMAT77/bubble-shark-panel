import type apiInstance from '@/api/modules/instance'
import type { InstanceConsoleLogLine } from '@/api/modules/instance'

interface ConsoleRealtimeOptions {
  api: Pick<typeof apiInstance, 'createInstanceConsoleStreamTicket' | 'buildInstanceConsoleStreamUrl'>
  instanceId: () => string
  isLoggedIn: () => boolean
  setRunning: (running: boolean) => void
  appendLine: (line: InstanceConsoleLogLine) => void
  refreshLogs: () => Promise<void>
  refreshConnectInfo: () => Promise<void>
  syncStartup: () => void
}

export function createConsoleRealtime(options: ConsoleRealtimeOptions) {
  let eventSource: EventSource | null = null
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let connectInfoTimer: ReturnType<typeof setInterval> | undefined
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let streamRequestVersion = 0
  let realtimeActive = false

  async function connectStream() {
    if (!options.isLoggedIn() || !options.instanceId()) {
      return
    }
    const requestVersion = ++streamRequestVersion
    const targetInstanceId = options.instanceId()
    eventSource?.close()
    eventSource = null
    let source: EventSource
    try {
      const response = await options.api.createInstanceConsoleStreamTicket(targetInstanceId)
      if (requestVersion !== streamRequestVersion || options.instanceId() !== targetInstanceId) return
      source = new EventSource(options.api.buildInstanceConsoleStreamUrl(targetInstanceId, response.data.ticket))
    }
    catch {
      // 地址构造失败（例如构建期未注入接口前缀）不能让实时日志静默消失：
      // 退回轮询并安排重连，用户至少能看到日志在刷新
      scheduleStreamReconnect()
      return
    }
    eventSource = source
    source.addEventListener('ready', (event) => {
      if (eventSource !== source || requestVersion !== streamRequestVersion) return
      clearStreamReconnect()
      try {
        const payload = JSON.parse((event as MessageEvent<string>).data) as { running?: boolean }
        options.setRunning(Boolean(payload.running))
      }
      catch {
        // ignore malformed payload
      }
    })
    source.addEventListener('log', (event) => {
      if (eventSource !== source || requestVersion !== streamRequestVersion) return
      try {
        const line = JSON.parse((event as MessageEvent<string>).data) as InstanceConsoleLogLine
        options.appendLine(line)
      }
      catch {
        // ignore malformed payload
      }
    })
    source.onerror = () => {
      if (eventSource !== source) {
        return
      }
      source.close()
      eventSource = null
      scheduleStreamReconnect()
    }
  }

  function clearStreamReconnect() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
  }

  function scheduleStreamReconnect() {
    if (!realtimeActive || reconnectTimer || !options.isLoggedIn() || !options.instanceId()) {
      return
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      void connectStream()
    }, 3000)
  }

  function start() {
    if (realtimeActive) return
    void connectStream()
    realtimeActive = true
    options.syncStartup()
    pollTimer = setInterval(() => { void options.refreshLogs().catch(() => undefined) }, 5000)
    connectInfoTimer = setInterval(() => { void options.refreshConnectInfo() }, 30000)
  }

  function stop() {
    realtimeActive = false
    clearStreamReconnect()
    streamRequestVersion += 1
    eventSource?.close()
    eventSource = null
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = undefined
    }
    if (connectInfoTimer) {
      clearInterval(connectInfoTimer)
      connectInfoTimer = undefined
    }
  }

  return { start, stop, get active() { return realtimeActive } }
}
