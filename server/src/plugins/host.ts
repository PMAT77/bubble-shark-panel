import type { ChildProcess } from 'node:child_process'
import type { PluginAuditRecord, PluginCapability, PluginManifest } from '../../../shared/contracts/plugin'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { buildNodeChildEnv } from '../shared/node-child-env'
import { redactSensitiveText } from '../shared/security/redactor'
import { readPluginAudit } from './audit-store'
import { loadPluginDirectory, summarizePluginCapabilities } from './manifest'
import { resolveLicenseGap, resolvePluginDataDir, resolvePluginLogPath, resolvePluginsRoot } from './registry'
import { startCapabilityServer } from './capability-server'
import type { CapabilityContext, CapabilityServerHandle } from './capability-server'

/**
 * 插件进程的生命周期管理。
 *
 * 安全与可靠性不变量：
 * 1. **进程外**：插件是独立子进程，崩溃/挂死不影响核心与游戏实例；
 * 2. **环境变量最小白名单**：绝不透传宿主全量 `process.env`（防止泄露管理员密码、Steam 凭据与密钥）；
 * 3. **每插件独立随机令牌**：启动时签发、停用时吊销；
 * 4. **授权门控闭环**：`sync()` 启动商业插件前必须复核 `resolveLicenseGap()`；
 * 5. **目录物理隔离**：代码（`plugins/<id>`）、数据（`plugin-data/<id>`）、日志（`plugin-logs/<id>.log`）分离。
 */

const RESTART_BASE_DELAY_MS = 1_000
const RESTART_MAX_DELAY_MS = 30_000
const RESTART_MAX_ATTEMPTS = 5
/** 单插件日志文件超过 5 MiB 时启动前截断保留尾部 2 MiB */
const MAX_PLUGIN_LOG_BYTES = 5 * 1024 * 1024
const KEEP_PLUGIN_LOG_BYTES = 2 * 1024 * 1024

/** 允许继承给插件子进程的最小系统环境变量白名单 */
const ALLOWED_PLUGIN_INHERITED_ENV_KEYS = [
  'PATH',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'COMSPEC',
  'ComSpec',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'LANG',
  'LC_ALL',
  'TZ',
  'NODE_ENV',
  'NO_COLOR',
] as const

export type PluginRuntimeState = 'stopped' | 'starting' | 'running' | 'finished' | 'crashed'

export interface PluginRuntimeStatus {
  pluginId: string
  state: PluginRuntimeState
  pid: number | null
  startedAt: string | null
  /** 连续重启次数（成功运行一段时间后清零） */
  restarts: number
  /** 最近一次错误或退出原因，直接展示给管理员 */
  lastError: string | null
}

interface PluginProcessRecord {
  manifest: PluginManifest
  directory: string
  officialTrusted: boolean
  child: ChildProcess | null
  state: PluginRuntimeState
  pid: number | null
  startedAt: string | null
  restarts: number
  lastError: string | null
  restartTimer: ReturnType<typeof setTimeout> | null
  /** 主动停止时置位：用于区分「我们让它退出的」与「它自己崩了」 */
  stopping: boolean
}

export interface PluginRuntime {
  /** 按当前启用状态拉起或停用插件（面板启动与启停切换时调用） */
  sync: () => void
  /** 停掉某个插件的进程（同步触发并吊销令牌） */
  stop: (pluginId: string) => void
  /** 异步停止并等待进程彻底退出（卸载/覆盖升级前调用） */
  stopAsync: (pluginId: string) => Promise<void>
  /** 重启单个插件（异步停止旧进程后重新 sync） */
  restart: (pluginId: string) => Promise<void>
  /** 通知运行中插件配置已更新（若插件登记了回环回调） */
  notifyConfigUpdated: (pluginId: string) => Promise<boolean>
  /** 转发 L2 声明式动作请求至插件回环回调 */
  invokeAction: (
    pluginId: string,
    actionId: string,
    payload: unknown,
    operator: { userId: string, account: string },
  ) => Promise<{ ok: boolean, statusCode: number, data?: unknown, message?: string }>
  /** 转发 L2 命名空间路由至插件回环回调 */
  proxyExtRequest: (
    pluginId: string,
    input: {
      method: string
      subPath: string
      query: string
      headers: Record<string, string>
      body?: unknown
      operator: { userId: string, account: string }
    },
  ) => Promise<{ statusCode: number, contentType: string, body: string }>
  /** 读取并脱敏指定插件尾部运行日志 */
  readLogs: (pluginId: string, lines?: number) => { logPath: string, lines: string[] }
  /** 停掉全部插件并关闭能力服务（面板退出时调用） */
  shutdown: () => Promise<void>
  /** 读取全部插件的运行状态，供接口合并展示 */
  listStatus: () => PluginRuntimeStatus[]
  /** 读取插件调用审计（最近的在前） */
  readAudit: (options?: { pluginId?: string, limit?: number }) => PluginAuditRecord[]
  /** 能力服务基址（调试与测试用） */
  capabilityBaseUrl: () => string | null
}

/** 构造插件子进程环境变量（严格白名单，绝不泄露宿主凭据） */
export function buildPluginChildEnv(input: {
  manifestId: string
  pluginDir: string
  pluginDataDir: string
  capabilityUrl: string
  token: string
  hostApiVersion: number
  baseEnv?: NodeJS.ProcessEnv
  versions?: Record<string, string | undefined>
}): NodeJS.ProcessEnv {
  const sourceEnv = input.baseEnv ?? process.env
  const filtered: NodeJS.ProcessEnv = {}
  for (const key of ALLOWED_PLUGIN_INHERITED_ENV_KEYS) {
    if (sourceEnv[key] !== undefined) {
      filtered[key] = sourceEnv[key]
    }
  }
  const env: NodeJS.ProcessEnv = {
    ...filtered,
    GSH_PLUGIN_ID: input.manifestId,
    GSH_PLUGIN_DIR: input.pluginDir,
    GSH_PLUGIN_DATA_DIR: input.pluginDataDir,
    GSH_PLUGIN_API_VERSION: String(input.hostApiVersion),
    GSH_CAPABILITY_URL: input.capabilityUrl,
    GSH_PLUGIN_TOKEN: input.token,
    BSP_PLUGIN_ID: input.manifestId,
    BSP_PLUGIN_DIR: input.pluginDir,
    BSP_PLUGIN_DATA_DIR: input.pluginDataDir,
    BSP_PLUGIN_API_VERSION: String(input.hostApiVersion),
    BSP_CAPABILITY_URL: input.capabilityUrl,
    BSP_PLUGIN_TOKEN: input.token,
  }
  return buildNodeChildEnv(env, input.versions)
}

function rotatePluginLogIfOversized(logPath: string): void {
  try {
    const stat = fs.statSync(logPath, { throwIfNoEntry: false })
    if (!stat || stat.size <= MAX_PLUGIN_LOG_BYTES) {
      return
    }
    const fd = fs.openSync(logPath, 'r')
    try {
      const start = Math.max(0, stat.size - KEEP_PLUGIN_LOG_BYTES)
      const buffer = Buffer.alloc(stat.size - start)
      fs.readSync(fd, buffer, 0, buffer.length, start)
      fs.writeFileSync(logPath, buffer)
    }
    finally {
      fs.closeSync(fd)
    }
  }
  catch {
    // 轮转失败不阻断启动
  }
}

async function waitForExit(child: ChildProcess | null, timeoutMs: number): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return
  }
  await new Promise<void>((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      child.off('close', finish)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    child.once('close', finish)
  })
}

const STOP_EXIT_TIMEOUT_MS = 3_000
const STOP_EXIT_KILL_GRACE_MS = 500

async function stopPluginProcess(child: ChildProcess | null): Promise<void> {
  if (!child) {
    return
  }
  child.kill()
  await waitForExit(child, STOP_EXIT_TIMEOUT_MS)
  if (child.exitCode !== null || child.signalCode !== null) {
    return
  }
  child.kill('SIGKILL')
  await waitForExit(child, STOP_EXIT_KILL_GRACE_MS)
}

function spawnPluginProcess(input: {
  manifest: PluginManifest
  pluginDir: string
  pluginDataDir: string
  logPath: string
  capabilityUrl: string
  token: string
  hostApiVersion: number
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void
  onError: (error: Error) => void
}): ChildProcess {
  const entryPath = path.join(input.pluginDir, input.manifest.entry)
  fs.mkdirSync(input.pluginDataDir, { recursive: true })
  fs.mkdirSync(path.dirname(input.logPath), { recursive: true })
  rotatePluginLogIfOversized(input.logPath)
  const logFd = fs.openSync(input.logPath, 'a')

  const child = spawn(process.execPath, [entryPath], {
    cwd: input.pluginDataDir,
    env: buildPluginChildEnv({
      manifestId: input.manifest.id,
      pluginDir: input.pluginDir,
      pluginDataDir: input.pluginDataDir,
      capabilityUrl: input.capabilityUrl,
      token: input.token,
      hostApiVersion: input.hostApiVersion,
    }),
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
  })
  child.on('close', () => {
    try {
      fs.closeSync(logFd)
    }
    catch {
      // 已关闭
    }
  })
  child.on('error', input.onError)
  child.on('exit', input.onExit)
  return child
}

export interface CreatePluginRuntimeOptions {
  hostApiVersion: number
  onLog?: (event: { pluginId: string, message: string }) => void
  /** 重启退避基数（毫秒）；测试传入较小的值以免用例等真实退避 */
  restartBaseDelayMs?: number
}

export async function createPluginRuntime(
  options: CreatePluginRuntimeOptions,
): Promise<PluginRuntime> {
  const records = new Map<string, PluginProcessRecord>()
  const granted = new Map<string, Set<PluginCapability>>()
  const context: CapabilityContext = {
    grantedCapabilities: granted,
    getManifest: pluginId => records.get(pluginId)?.manifest,
    isOfficialTrusted: pluginId => records.get(pluginId)?.officialTrusted === true,
  }
  const restartBaseDelayMs = options.restartBaseDelayMs ?? RESTART_BASE_DELAY_MS
  const log = (pluginId: string, message: string) => options.onLog?.({ pluginId, message })
  let stopped = false

  let capability: CapabilityServerHandle | null = null
  try {
    capability = await startCapabilityServer(context, {
      onAuditError: error => log('*', `插件审计写入失败（调用本身不受影响）：${error.message}`),
    })
  }
  catch (error) {
    options.onLog?.({
      pluginId: '*',
      message: `插件能力服务启动失败，插件将被跳过：${error instanceof Error ? error.message : String(error)}`,
    })
  }

  function clearRestartTimer(record: PluginProcessRecord): void {
    if (record.restartTimer) {
      clearTimeout(record.restartTimer)
      record.restartTimer = null
    }
  }

  function scheduleRestart(record: PluginProcessRecord): void {
    if (stopped || record.stopping || !capability) {
      return
    }
    if (record.restarts >= RESTART_MAX_ATTEMPTS) {
      record.state = 'crashed'
      const previous = record.lastError ? `（最近一次：${record.lastError}）` : ''
      record.lastError = `连续 ${record.restarts} 次异常退出，已停止重启${previous}。请查看插件运行日志。`
      record.child = null
      record.pid = null
      log(record.manifest.id, record.lastError)
      return
    }
    const delayMs = Math.min(restartBaseDelayMs * 2 ** record.restarts, RESTART_MAX_DELAY_MS)
    record.restarts += 1
    log(record.manifest.id, `插件异常退出，${Math.round(delayMs / 1000)} 秒后尝试第 ${record.restarts} 次重启`)
    record.restartTimer = setTimeout(() => {
      record.restartTimer = null
      launch(record)
    }, delayMs)
  }

  function launch(record: PluginProcessRecord): void {
    if (stopped) {
      return
    }
    if (!capability) {
      record.state = 'crashed'
      record.lastError = '插件能力服务不可用，无法启动插件。'
      return
    }
    record.state = 'starting'
    const token = capability.issuePluginToken(record.manifest.id)
    const pluginDataDir = resolvePluginDataDir(record.manifest.id)
    const logPath = resolvePluginLogPath(record.manifest.id)
    const child = spawnPluginProcess({
      manifest: record.manifest,
      pluginDir: record.directory,
      pluginDataDir,
      logPath,
      capabilityUrl: capability.baseUrl,
      token,
      hostApiVersion: options.hostApiVersion,
      onError: (error) => {
        record.state = 'crashed'
        record.lastError = `插件进程启动失败：${error.message}`
        record.child = null
        record.pid = null
        log(record.manifest.id, record.lastError)
      },
      onExit: (code, signal) => {
        record.child = null
        record.pid = null
        capability?.revokePluginToken(record.manifest.id)
        if (record.stopping) {
          record.state = 'stopped'
          return
        }
        if (!signal && code === 0) {
          record.state = 'finished'
          record.lastError = '插件已正常退出（退出码 0）。'
          log(record.manifest.id, record.lastError)
          return
        }
        record.state = 'crashed'
        record.lastError = signal
          ? `插件被信号 ${signal} 终止`
          : `插件异常退出（退出码 ${code ?? 'unknown'}）`
        log(record.manifest.id, record.lastError)
        scheduleRestart(record)
      },
    })
    record.child = child
    record.pid = child.pid ?? null
    record.startedAt = new Date().toISOString()
    record.state = 'running'
  }

  function ensureRecord(input: {
    manifest: PluginManifest
    directory: string
    capabilities: PluginCapability[]
    officialTrusted: boolean
  }): PluginProcessRecord {
    const existing = records.get(input.manifest.id)
    if (existing) {
      existing.manifest = input.manifest
      existing.directory = input.directory
      existing.officialTrusted = input.officialTrusted
      return existing
    }
    const record: PluginProcessRecord = {
      manifest: input.manifest,
      directory: input.directory,
      officialTrusted: input.officialTrusted,
      child: null,
      state: 'stopped',
      pid: null,
      startedAt: null,
      restarts: 0,
      lastError: null,
      restartTimer: null,
      stopping: false,
    }
    records.set(input.manifest.id, record)
    return record
  }

  function sync(): void {
    const pluginsRoot = resolvePluginsRoot()
    const enabled = readEnabledIds(pluginsRoot)

    // 停掉不再需要运行的插件
    for (const [pluginId, record] of records) {
      if (!enabled.has(pluginId) && record.state !== 'stopped') {
        stop(record.manifest.id)
      }
    }

    for (const pluginId of enabled) {
      const directory = findPluginDirectory(pluginsRoot, pluginId)
      if (!directory) {
        log(pluginId, '插件已启用但目录不存在，跳过启动')
        continue
      }
      const loaded = loadPluginDirectory(directory)
      if (!loaded.ok) {
        stop(pluginId)
        log(pluginId, `插件装载失败，跳过启动：${loaded.message}`)
        continue
      }
      if (loaded.manifest.kind === 'commercial') {
        const gap = resolveLicenseGap(loaded.manifest.capabilities, loaded.manifest.commercial?.requiredLicense)
        if (gap) {
          stop(pluginId)
          log(pluginId, `商业插件缺少有效授权，跳过启动：${gap}`)
          continue
        }
      }
      const summary = summarizePluginCapabilities(loaded.manifest)
      ensureRecord({
        manifest: loaded.manifest,
        directory,
        capabilities: summary.capabilities,
        officialTrusted: loaded.officialTrusted,
      })
      granted.set(pluginId, new Set(summary.capabilities))
      const record = records.get(pluginId)!
      const restartBudgetExhausted = record.state === 'crashed' && record.restarts >= RESTART_MAX_ATTEMPTS
      if (!restartBudgetExhausted
        && (record.state === 'stopped' || record.state === 'crashed' || record.state === 'finished')) {
        record.restarts = 0
        record.lastError = null
        record.stopping = false
        launch(record)
      }
    }
  }

  function stop(pluginId: string): void {
    const record = records.get(pluginId)
    granted.delete(pluginId)
    capability?.revokePluginToken(pluginId)
    if (!record) {
      return
    }
    record.stopping = true
    clearRestartTimer(record)
    const child = record.child
    if (child && child.pid) {
      child.kill()
    }
    record.child = null
    record.pid = null
    record.state = 'stopped'
  }

  async function stopAsync(pluginId: string): Promise<void> {
    const record = records.get(pluginId)
    granted.delete(pluginId)
    capability?.revokePluginToken(pluginId)
    if (!record) {
      return
    }
    record.stopping = true
    clearRestartTimer(record)
    const child = record.child
    record.child = null
    record.pid = null
    record.state = 'stopped'
    await stopPluginProcess(child)
  }

  return {
    sync,
    stop,
    stopAsync,
    async restart(pluginId: string) {
      await stopAsync(pluginId)
      sync()
    },
    async notifyConfigUpdated(pluginId: string) {
      const cb = capability?.getCallback(pluginId)
      if (!cb) return false
      try {
        const res = await fetch(`http://127.0.0.1:${cb.port}/__bsp/config-updated`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-bsp-callback-secret': cb.secret,
          },
          body: JSON.stringify({ pluginId, updatedAt: new Date().toISOString() }),
          signal: AbortSignal.timeout(5_000),
          redirect: 'error',
        })
        return res.ok
      }
      catch {
        return false
      }
    },
    async invokeAction(pluginId, actionId, payload, operator) {
      const cb = capability?.getCallback(pluginId)
      if (!cb) {
        return { ok: false, statusCode: 503, message: '插件未运行或未注册动作回调接口' }
      }
      try {
        const res = await fetch(`http://127.0.0.1:${cb.port}/__bsp/action/${encodeURIComponent(actionId)}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-bsp-callback-secret': cb.secret,
            'x-bsp-operator-id': operator.userId,
            'x-bsp-operator-account': encodeURIComponent(operator.account),
          },
          body: JSON.stringify({ actionId, payload: payload ?? {} }),
          signal: AbortSignal.timeout(15_000),
          redirect: 'error',
        })
        const text = await res.text()
        let parsed: unknown = null
        try {
          parsed = text ? JSON.parse(text) : null
        }
        catch {
          parsed = { raw: text.slice(0, 4000) }
        }
        if (!res.ok) {
          const msg = parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error?: unknown }).error === 'string'
            ? (parsed as { error: string }).error
            : `插件动作返回异常（HTTP ${res.status}）`
          return { ok: false, statusCode: res.status, message: msg, data: parsed }
        }
        return { ok: true, statusCode: res.status, data: parsed }
      }
      catch (error) {
        return { ok: false, statusCode: 502, message: `调用插件动作失败：${error instanceof Error ? error.message : String(error)}` }
      }
    },
    async proxyExtRequest(pluginId, input) {
      const cb = capability?.getCallback(pluginId)
      if (!cb) {
        return {
          statusCode: 503,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ ok: false, error: '插件未运行或未注册扩展路由' }),
        }
      }
      const cleanSubPath = input.subPath.replace(/^\/+/, '')
      if (cleanSubPath.includes('..') || cleanSubPath.startsWith('/')) {
        return {
          statusCode: 400,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ ok: false, error: '扩展路由路径非法' }),
        }
      }
      const queryPart = input.query ? `?${input.query.replace(/^\?/, '')}` : ''
      const targetUrl = `http://127.0.0.1:${cb.port}/__bsp/ext/${cleanSubPath}${queryPart}`
      const method = input.method.toUpperCase()
      const headers: Record<string, string> = {
        ...input.headers,
        'x-bsp-callback-secret': cb.secret,
        'x-bsp-operator-id': input.operator.userId,
        'x-bsp-operator-account': encodeURIComponent(input.operator.account),
      }
      delete headers.host
      delete headers.authorization
      delete headers.token
      delete headers.cookie
      const hasBody = !['GET', 'HEAD', 'OPTIONS'].includes(method) && input.body !== undefined
      if (hasBody && !headers['content-type'] && !headers['Content-Type']) {
        headers['content-type'] = 'application/json'
      }
      try {
        const res = await fetch(targetUrl, {
          method,
          headers,
          body: hasBody ? (typeof input.body === 'string' ? input.body : JSON.stringify(input.body)) : undefined,
          signal: AbortSignal.timeout(15_000),
          redirect: 'error',
        })
        const contentType = res.headers.get('content-type') || 'application/json; charset=utf-8'
        const buf = await res.arrayBuffer()
        if (buf.byteLength > 2 * 1024 * 1024) {
          return {
            statusCode: 502,
            contentType: 'application/json; charset=utf-8',
            body: JSON.stringify({ ok: false, error: '插件扩展路由响应体超过 2 MiB 上限' }),
          }
        }
        return {
          statusCode: res.status,
          contentType,
          body: new TextDecoder().decode(buf),
        }
      }
      catch (error) {
        return {
          statusCode: 502,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ ok: false, error: `转发插件扩展路由失败：${error instanceof Error ? error.message : String(error)}` }),
        }
      }
    },
    readLogs(pluginId: string, requestedLines = 200) {
      const logPath = resolvePluginLogPath(pluginId)
      const limit = Number.isFinite(requestedLines) ? Math.min(Math.max(Math.floor(requestedLines), 1), 500) : 200
      if (!fs.existsSync(logPath)) {
        return { logPath, lines: [] }
      }
      try {
        const content = fs.readFileSync(logPath, 'utf8')
        const rawLines = content.split(/\r?\n/)
        if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
          rawLines.pop()
        }
        const tail = rawLines.slice(-limit).map(line => redactSensitiveText(line).text)
        return { logPath, lines: tail }
      }
      catch {
        return { logPath, lines: [] }
      }
    },
    async shutdown() {
      stopped = true
      const pending: (ChildProcess | null)[] = []
      for (const record of records.values()) {
        record.stopping = true
        clearRestartTimer(record)
        const child = record.child
        child?.kill()
        record.child = null
        record.pid = null
        record.state = 'stopped'
        pending.push(child)
      }
      granted.clear()
      await Promise.all(pending.map(child => stopPluginProcess(child)))
      await capability?.close()
      capability = null
    },
    listStatus() {
      return [...records.values()].map(record => ({
        pluginId: record.manifest.id,
        state: record.state,
        pid: record.pid,
        startedAt: record.startedAt,
        restarts: record.restarts,
        lastError: record.lastError,
      }))
    },
    capabilityBaseUrl() {
      return capability?.baseUrl ?? null
    },
    readAudit(auditOptions = {}) {
      return readPluginAudit(auditOptions)
    },
  }
}

function readEnabledIds(pluginsRoot: string): Set<string> {
  const statePath = path.join(pluginsRoot, 'plugins.state.json')
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { enabled?: unknown }
    if (!Array.isArray(parsed.enabled)) {
      return new Set()
    }
    return new Set(parsed.enabled.filter((item): item is string => typeof item === 'string'))
  }
  catch {
    return new Set()
  }
}

function findPluginDirectory(pluginsRoot: string, pluginId: string): string | null {
  for (const entry of fs.existsSync(pluginsRoot) ? fs.readdirSync(pluginsRoot, { withFileTypes: true }) : []) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) {
      continue
    }
    const pluginDir = path.join(pluginsRoot, entry.name)
    const loaded = loadPluginDirectory(pluginDir)
    if (loaded.ok && loaded.manifest.id === pluginId) {
      return pluginDir
    }
  }
  return null
}
