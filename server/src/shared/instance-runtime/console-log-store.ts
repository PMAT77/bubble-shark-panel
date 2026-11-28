export type ConsoleLogStream = 'stdout' | 'stderr' | 'system'

export type ConsoleLogShard = 'master' | 'caves'

export interface ConsoleLogLine {
  id: number
  stream: ConsoleLogStream
  text: string
  at: string
  /** 游戏容器日志来源分片；系统消息在可识别时也会标注 */
  shard?: ConsoleLogShard | null
  worldId?: string
}

type LogListener = (line: ConsoleLogLine) => void

/**
 * 控制台日志的下游接收方（当前用于落盘）。
 *
 * 挂在 store 上是刻意的：所有日志最终都经过 pushLine 这一个入口，
 * 散在各个调用点做持久化迟早会漏掉某一类日志。
 */
export interface ConsoleLogSink {
  append: (instanceId: string, line: ConsoleLogLine) => void
  remove: (instanceId: string) => void
}

const MAX_LOG_LINES = 2000

class InstanceConsoleLogStore {
  private readonly logs = new Map<string, ConsoleLogLine[]>()
  private readonly listeners = new Map<string, Set<LogListener>>()
  private sink: ConsoleLogSink | null = null
  private seq = 0

  setSink(sink: ConsoleLogSink | null) {
    this.sink = sink
  }

  listLogs(instanceId: string, afterId = 0, limit = 500): ConsoleLogLine[] {
    const rows = this.logs.get(instanceId) ?? []
    const filtered = afterId > 0 ? rows.filter(row => row.id > afterId) : rows
    if (filtered.length <= limit) {
      return filtered
    }
    return filtered.slice(filtered.length - limit)
  }

  clearLogs(instanceId: string) {
    this.logs.set(instanceId, [])
    this.appendSystem(instanceId, '控制台日志已清空')
  }

  removeInstance(instanceId: string) {
    this.logs.delete(instanceId)
    this.listeners.delete(instanceId)
    this.sink?.remove(instanceId)
  }

  subscribe(instanceId: string, listener: LogListener): () => void {
    let set = this.listeners.get(instanceId)
    if (!set) {
      set = new Set()
      this.listeners.set(instanceId, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) {
        this.listeners.delete(instanceId)
      }
    }
  }

  appendSystem(instanceId: string, text: string, shard?: ConsoleLogShard | null, worldId?: string) {
    this.pushLine(instanceId, 'system', text, shard ?? null, worldId)
  }

  appendDockerLine(instanceId: string, text: string, shard: ConsoleLogShard) {
    this.pushLine(instanceId, 'stdout', text, shard)
  }

  appendWorldLine(instanceId: string, text: string, worldId: string) {
    this.pushLine(instanceId, 'stdout', text, worldId === 'master' || worldId === 'caves' ? worldId : null, worldId)
  }

  private pushLine(
    instanceId: string,
    stream: ConsoleLogStream,
    text: string,
    shard: ConsoleLogShard | null,
    worldId?: string,
  ) {
    const line: ConsoleLogLine = {
      id: ++this.seq,
      stream,
      text,
      at: new Date().toISOString(),
      shard,
      ...(worldId ? { worldId } : {}),
    }
    let rows = this.logs.get(instanceId)
    if (!rows) {
      rows = []
      this.logs.set(instanceId, rows)
    }
    rows.push(line)
    if (rows.length > MAX_LOG_LINES) {
      rows.splice(0, rows.length - MAX_LOG_LINES)
    }
    const set = this.listeners.get(instanceId)
    if (set) {
      for (const listener of set) {
        listener(line)
      }
    }
    this.sink?.append(instanceId, line)
  }
}

export const instanceConsoleLogStore = new InstanceConsoleLogStore()
