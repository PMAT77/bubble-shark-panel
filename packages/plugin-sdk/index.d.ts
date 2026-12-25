export interface PluginEnv {
  pluginId: string
  pluginDir: string
  dataDir: string
  apiVersion: number
  capabilityUrl: string
  token: string
}

export interface PluginEventPayload {
  type: string
  subjectId: string
  subjectName: string
  message: string
  severity: 'info' | 'warning' | 'critical'
  at: string
  meta?: Record<string, unknown>
}

export interface PluginOperator {
  userId: string
  account: string
}

export interface PluginHttpFetchInit {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD'
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
}

export interface PluginHttpFetchResult {
  ok: boolean
  status: number
  statusText: string
  headers: Record<string, string>
  body: string
}

export interface PluginExtRouteRequest {
  method: string
  path: string
  query: Record<string, string>
  body: unknown
  headers: Record<string, string | string[] | undefined>
  operator: PluginOperator
}

export interface PluginContext {
  env: PluginEnv
  config: {
    get: () => Promise<Record<string, unknown>>
    onChange: (handler: (nextConfig: Record<string, unknown>) => void | Promise<void>) => void
  }
  kv: {
    get: (key: string) => Promise<unknown>
    set: (key: string, value: unknown) => Promise<{ key: string, saved: boolean }>
    delete: (key: string) => Promise<{ key: string, deleted: boolean }>
    list: (prefix?: string) => Promise<string[]>
  }
  instances: {
    list: () => Promise<Array<Record<string, unknown>>>
    endpoints: (instanceId?: string) => Promise<Array<{
      instanceId: string
      name: string
      gameCode: string
      status: string
      endpoints: Array<{
        id: string
        label: string
        protocol: 'udp' | 'tcp'
        port: number
        exposure: 'primary' | 'secondary' | 'internal'
        scopeId?: string
        listening: boolean
        source: 'socket' | 'docker'
      }>
      connectTemplate: {
        addressFormat: string
        consoleCommandTemplate?: string
        hasPassword: boolean
        primaryPort: number | null
        primaryProtocol: 'udp' | 'tcp' | null
        gameTag: string
      }
    }>>
    start: (instanceId: string) => Promise<{ instanceId: string, operation: string, message: string }>
    stop: (instanceId: string) => Promise<{ instanceId: string, operation: string, message: string }>
    restart: (instanceId: string) => Promise<{ instanceId: string, operation: string, message: string }>
  }
  host: {
    firewallStatus: () => Promise<{
      platform: string
      runtimeMode: string
      hintCommand: string | null
      supportsUac: boolean
    }>
  }
  daemon: {
    status: (profileId: string) => Promise<Record<string, unknown>>
    start: (profileId: string, config: Record<string, unknown>) => Promise<Record<string, unknown>>
    stop: (profileId: string) => Promise<Record<string, unknown>>
    query: (profileId: string, subcommand: 'node' | 'peer' | 'route') => Promise<unknown>
  }
  console: {
    recent: (instanceId: string, lines?: number) => Promise<{ instanceId: string, lines: Array<{ stream: string, at: string, text: string }> }>
    announce: (instanceId: string, message: string) => Promise<{ message: string }>
    execRaw: (instanceId: string, command: string, shard?: string) => Promise<{ sent: boolean, instanceId: string, shard: string }>
  }
  players: {
    online: (instanceId: string) => Promise<Record<string, unknown>>
    kick: (instanceId: string, kuId: string, worldId?: string) => Promise<{ verified: boolean, message: string }>
  }
  backups: {
    list: (instanceId?: string) => Promise<Array<Record<string, unknown>>>
    create: (instanceId: string, note?: string) => Promise<{ backupId: string, fileName: string, sizeBytes: number }>
    delete: (backupId: string) => Promise<{ backupId: string, fileRemoved: boolean, message: string | null }>
    stream: (backupId: string) => Promise<Response>
  }
  metrics: {
    host: () => Promise<Record<string, number>>
  }
  audit: {
    self: (limit?: number) => Promise<{ auditRoot: string, records: Array<Record<string, unknown>> }>
    operations: (options?: { account?: string, limit?: number }) => Promise<{ auditRoot: string, records: Array<Record<string, unknown>> }>
  }
  http: {
    fetch: (url: string, init?: PluginHttpFetchInit) => Promise<PluginHttpFetchResult>
  }
  events: {
    subscribe: (types: string | string[], handler: (event: PluginEventPayload) => void | Promise<void>) => () => void
  }
  scheduler: {
    register: (jobId: string, intervalSeconds: number, handler: () => void | Promise<void>, description?: string) => Promise<{ jobId: string, intervalSeconds: number, registered: boolean }>
    remove: (jobId: string) => Promise<{ jobId: string, removed: boolean }>
    list: () => Promise<Array<{ jobId: string, intervalSeconds: number, description: string | null }>>
  }
  actions: {
    handle: (actionId: string, handler: (payload: unknown, ctx: { operator: PluginOperator }) => unknown | Promise<unknown>) => void
  }
  routes: {
    handle: (method: string, path: string, handler: (req: PluginExtRouteRequest) => unknown | Promise<unknown>) => void
  }
  onStop: (handler: () => void | Promise<void>) => void
  log: {
    info: (...args: unknown[]) => void
    warn: (...args: unknown[]) => void
    error: (...args: unknown[]) => void
  }
}

export function createPluginContext(): PluginContext
export function definePlugin(setup: (ctx: PluginContext) => void | Promise<void>): Promise<PluginContext>
