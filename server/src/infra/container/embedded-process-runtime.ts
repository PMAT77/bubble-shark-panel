import { randomUUID } from 'node:crypto'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readEffectiveMemoryReading } from '../../shared/container-memory'
import { sampleProcessMetrics } from '../../shared/instance-runtime/process-metrics'
import { emptyResourceSnapshot } from './dst-container-resources'
import { buildHostResourceSnapshot, readText } from './memory-budget'
import { shardNameCandidates } from './naming'
import { readFileTailLines, rotateConsoleLogFile } from './native-systemd-runtime'
import { cancelAllActiveNativeSteamcmdJobs } from './native-steamcmd-runner'
import type {
  ContainerInspect,
  ContainerRef,
  ContainerRuntime,
  ContainerStats,
  ExecResult,
  LogLine,
  LogOpts,
  RuntimeResourceSnapshot,
  ShardContainerSpec,
} from './types'

const SAFE_SERVICE_NAME = /^[A-Za-z0-9_.-]+$/
const DEFAULT_STOP_TIMEOUT_SEC = 25
const SIGTERM_WAIT_MS = 5_000
const SIGKILL_WAIT_MS = 3_000
const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'] as const

/**
 * DST 的 libcurl 会读取通用代理变量。系统代理只供面板自己的下载链路使用，
 * 不能继承给游戏进程，否则代理节点不稳定时 Klei 登录会失败。
 */
export function buildGameProcessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...extraEnv }
  for (const key of PROXY_ENV_KEYS) {
    delete env[key]
  }
  return env
}

export interface RunningInstanceActivity {
  instanceId: string
  shards: string[]
  runningShardCount: number
}

export interface EmbeddedProcessRuntimeOptions {
  runtimeDir: string
  deploymentKind?: 'embedded-container' | 'desktop'
  onRunningStateChanged?: (runningInstances: RunningInstanceActivity[]) => void
}

interface LogSubscription {
  push: (line: LogLine) => void
  close: () => void
}

interface ManagedShardProcess {
  key: string
  name: string
  spec: ShardContainerSpec
  consoleLogPath: string
  generation: number
  runtimeIdentity?: string
  child?: ChildProcess
  pid?: number
  running: boolean
  startedAt?: string
  startedMonotonicMs?: number
  exitCode?: number
  exitSignal?: string
  exitPromise?: Promise<void>
  resolveExit?: () => void
  logFd?: number
  logSubscribers: Set<LogSubscription>
}

function assertSafeServiceName(name: string) {
  if (!SAFE_SERVICE_NAME.test(name)) {
    throw new Error(`非法嵌入式分片名: ${name}`)
  }
}

function canonicalKey(name: string): string {
  assertSafeServiceName(name)
  return name.replace(/^gsh-/, 'bsp-')
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    if (process.platform === 'linux') {
      process.kill(-pid, signal)
      return true
    }
    if (process.platform === 'win32' && signal === 'SIGKILL') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      return true
    }
    process.kill(pid, signal)
    return true
  }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    const status = (error as { status?: number }).status
    if (code === 'ESRCH' || (process.platform === 'win32' && status === 128)) {
      return false
    }
    if (process.platform === 'win32' && signal === 'SIGKILL') {
      return false
    }
    try {
      process.kill(pid, signal)
      return true
    }
    catch {
      return false
    }
  }
}

function readProcStatusMemoryMb(pid: number): { rssMb: number | null, peakMb: number | null } {
  if (process.platform !== 'linux') {
    return { rssMb: null, peakMb: null }
  }
  const status = readText(`/proc/${pid}/status`)
  if (!status) {
    return { rssMb: null, peakMb: null }
  }
  const parseKb = (field: string): number | null => {
    const match = new RegExp(`^${field}:\\s+(\\d+)\\s+kB$`, 'm').exec(status)
    if (!match) {
      return null
    }
    return Math.round(Number(match[1]) / 1024)
  }
  return {
    rssMb: parseKb('VmRSS'),
    peakMb: parseKb('VmHWM'),
  }
}

/**
 * 单容器（`embedded`）进程直管运行时。
 *
 * 直接实现 `ContainerRuntime` 接口以无缝复用多世界启动状态机、日志追踪与玩家管理，
 * 同时通过 `shutdownAll` 在容器收到 SIGTERM 时向所有分片下发 `c_shutdown(true)` 保档。
 */
export class EmbeddedProcessRuntime implements ContainerRuntime {
  private readonly options: EmbeddedProcessRuntimeOptions
  private readonly processes = new Map<string, ManagedShardProcess>()
  private readonly operations = new Map<string, Promise<void>>()
  private readonly refGenerations = new WeakMap<ContainerRef, number>()
  private generationSeq = 0
  private onRunningStateChanged?: (runningInstances: RunningInstanceActivity[]) => void

  constructor(options: EmbeddedProcessRuntimeOptions) {
    this.options = options
    this.onRunningStateChanged = options.onRunningStateChanged
  }

  private get logTag(): string {
    return this.options.deploymentKind === 'desktop' ? '[desktop]' : '[embedded]'
  }

  setOnRunningStateChanged(listener?: (runningInstances: RunningInstanceActivity[]) => void): void {
    this.onRunningStateChanged = listener
  }

  listRunningInstances(): RunningInstanceActivity[] {
    const grouped = new Map<string, Set<string>>()
    for (const entry of this.processes.values()) {
      if (!entry.running) {
        continue
      }
      const shards = grouped.get(entry.spec.instanceId) ?? new Set<string>()
      shards.add(entry.spec.shard)
      grouped.set(entry.spec.instanceId, shards)
    }
    return [...grouped.entries()].map(([instanceId, shards]) => ({
      instanceId,
      shards: [...shards],
      runningShardCount: shards.size,
    }))
  }

  private notifyRunningStateChanged(): void {
    if (!this.onRunningStateChanged) {
      return
    }
    try {
      this.onRunningStateChanged(this.listRunningInstances())
    }
    catch {
      // 状态回调异常不阻塞子进程生命周期
    }
  }

  private resolveConsoleLogPath(name: string): string {
    assertSafeServiceName(name)
    const dir = path.resolve(this.options.runtimeDir, 'console-logs')
    const logPath = path.resolve(dir, `${name}.log`)
    if (!logPath.startsWith(`${dir}${path.sep}`)) {
      throw new Error(`日志路径越界: ${name}`)
    }
    return logPath
  }

  private makeRef(entry: ManagedShardProcess): ContainerRef {
    const ref: ContainerRef = {
      id: `embedded:${entry.key}`,
      name: entry.name,
      ...(entry.runtimeIdentity ? { runtimeIdentity: entry.runtimeIdentity } : {}),
    }
    this.refGenerations.set(ref, entry.generation)
    return ref
  }

  private getEntry(ref: ContainerRef): ManagedShardProcess | undefined {
    const entry = this.processes.get(canonicalKey(ref.name))
    if (!entry) {
      return undefined
    }
    const expectedGen = this.refGenerations.get(ref)
    if (expectedGen !== undefined && entry.generation !== expectedGen) {
      return undefined
    }
    return entry
  }

  private withOperation<T>(name: string, run: () => Promise<T>): Promise<T> {
    const key = canonicalKey(name)
    const op = (this.operations.get(key) ?? Promise.resolve()).then(run)
    const settled = op.then(() => {}, () => {})
    this.operations.set(key, settled)
    void settled.then(() => {
      if (this.operations.get(key) === settled) {
        this.operations.delete(key)
      }
    })
    return op
  }

  private appendLogLine(entry: ManagedShardProcess, stream: 'stdout' | 'stderr', text: string) {
    if (!text.trim()) {
      return
    }
    if (entry.logFd !== undefined) {
      try {
        fs.writeSync(entry.logFd, `${text}\n`, undefined, 'utf8')
      }
      catch {
        // 写日志失败不阻塞子进程消费，避免管道写满假死
      }
    }
    const line: LogLine = { stream, text }
    for (const subscriber of entry.logSubscribers) {
      subscriber.push(line)
    }
  }

  private closeEntryLogResources(entry: ManagedShardProcess) {
    if (entry.logFd !== undefined) {
      try {
        fs.closeSync(entry.logFd)
      }
      catch {
        // ignore
      }
      entry.logFd = undefined
    }
    for (const subscriber of entry.logSubscribers) {
      subscriber.close()
    }
    entry.logSubscribers.clear()
  }

  async ensureShardNetwork(instanceId: string): Promise<string> {
    return `embedded-${instanceId}`
  }

  async removeShardNetwork(): Promise<void> {
    // 单容器内分片通过 127.0.0.1 loopback 互联，无需额外网络对象。
  }

  async createShardContainer(spec: ShardContainerSpec): Promise<ContainerRef> {
    return this.withOperation(spec.name, async () => {
      const key = canonicalKey(spec.name)
      const executable = spec.cmd[0] ?? ''
      if (!path.isAbsolute(executable)) {
        throw new Error('嵌入式运行时游戏可执行文件必须使用绝对路径')
      }
      const existing = this.processes.get(key)
      if (existing) {
        await this.stopEntry(existing, 10)
        this.closeEntryLogResources(existing)
        this.processes.delete(key)
      }
      const consoleLogPath = this.resolveConsoleLogPath(spec.name)
      fs.mkdirSync(path.dirname(consoleLogPath), { recursive: true })
      rotateConsoleLogFile(consoleLogPath)
      const entry: ManagedShardProcess = {
        key,
        name: spec.name,
        spec,
        consoleLogPath,
        generation: ++this.generationSeq,
        running: false,
        logSubscribers: new Set(),
      }
      this.processes.set(key, entry)
      return this.makeRef(entry)
    })
  }

  async start(ref: ContainerRef): Promise<void> {
    return this.withOperation(ref.name, async () => {
      const entry = this.getEntry(ref)
      if (!entry) {
        throw new Error('嵌入式分片引用已失效，请重新创建分片')
      }
      if (entry.running) {
        return
      }
      const { spec } = entry
      const executable = spec.cmd[0]!
      if (!fs.existsSync(executable)) {
        throw new Error(`游戏可执行文件不存在: ${executable}`)
      }
      fs.mkdirSync(path.dirname(entry.consoleLogPath), { recursive: true })
      entry.logFd = fs.openSync(entry.consoleLogPath, 'a')
      entry.runtimeIdentity = randomUUID()
      ref.runtimeIdentity = entry.runtimeIdentity
      entry.exitCode = undefined
      entry.exitSignal = undefined

      let resolveExit!: () => void
      entry.exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve
      })
      entry.resolveExit = resolveExit

      const child = spawn(executable, spec.cmd.slice(1), {
        cwd: spec.workingDir,
        env: buildGameProcessEnv(process.env, spec.env),
        detached: process.platform === 'linux',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })

      entry.child = child
      entry.pid = child.pid
      entry.running = true
      entry.startedAt = new Date().toISOString()
      entry.startedMonotonicMs = Date.now()
      this.notifyRunningStateChanged()

      let stdoutCarry = ''
      let stderrCarry = ''
      const handleData = (stream: 'stdout' | 'stderr', chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        const previous = stream === 'stdout' ? stdoutCarry : stderrCarry
        const parts = `${previous}${text}`.split(/\r\n|\r|\n/)
        const carry = parts.pop() ?? ''
        if (stream === 'stdout') stdoutCarry = carry
        else stderrCarry = carry
        for (const line of parts) {
          this.appendLogLine(entry, stream, line)
        }
      }

      child.stdout?.on('data', chunk => handleData('stdout', chunk))
      child.stderr?.on('data', chunk => handleData('stderr', chunk))
      child.stdin?.on('error', () => {
        // 进程退出瞬间写入 stdin 可能触发 EPIPE，忽略即可
      })

      let spawnError: Error | undefined
      const spawned = new Promise<void>((resolve, reject) => {
        child.once('spawn', () => resolve())
        child.once('error', (err) => {
          spawnError = err
          this.appendLogLine(entry, 'stderr', `进程启动失败: ${err.message}`)
          reject(err)
        })
      })

      child.once('close', (code, signal) => {
        if (stdoutCarry.trim()) this.appendLogLine(entry, 'stdout', stdoutCarry)
        if (stderrCarry.trim()) this.appendLogLine(entry, 'stderr', stderrCarry)
        stdoutCarry = ''
        stderrCarry = ''
        entry.running = false
        entry.exitCode = code ?? (signal ? 128 : 0)
        entry.exitSignal = signal ?? undefined
        this.closeEntryLogResources(entry)
        this.notifyRunningStateChanged()
        entry.resolveExit?.()
      })

      try {
        await spawned
      }
      catch (err) {
        entry.running = false
        entry.exitCode = 1
        this.closeEntryLogResources(entry)
        this.notifyRunningStateChanged()
        entry.resolveExit?.()
        throw spawnError ?? err
      }
    })
  }

  private writeStdinLine(entry: ManagedShardProcess, input: string): boolean {
    const stdin = entry.child?.stdin
    if (!entry.running || !stdin || !stdin.writable || stdin.destroyed) {
      return false
    }
    try {
      const payload = input.endsWith('\n') ? input : `${input}\n`
      stdin.write(payload, 'utf8')
      return true
    }
    catch {
      return false
    }
  }

  private async stopEntry(entry: ManagedShardProcess, timeoutSec = DEFAULT_STOP_TIMEOUT_SEC): Promise<void> {
    if (!entry.running || !entry.exitPromise) {
      return
    }
    const graceBudgetMs = timeoutSec <= 10
      ? Math.max(2_000, timeoutSec * 700)
      : Math.max(5_000, Math.min(25_000, (timeoutSec - 5) * 1000))

    if (this.writeStdinLine(entry, 'c_shutdown(true)')) {
      this.appendLogLine(entry, 'stdout', `${this.logTag} 已向分片发送 c_shutdown(true) 优雅停服指令`)
    }

    await Promise.race([entry.exitPromise, sleepMs(graceBudgetMs)])
    if (!entry.running) {
      return
    }

    // Windows 不支持 POSIX SIGTERM 优雅信号，超时后直接用 taskkill /T /F 结束进程树。
    if (process.platform !== 'win32') {
      killProcessGroup(entry.pid, 'SIGTERM')
      await Promise.race([entry.exitPromise, sleepMs(SIGTERM_WAIT_MS)])
      if (!entry.running) {
        return
      }
    }

    killProcessGroup(entry.pid, 'SIGKILL')
    await Promise.race([entry.exitPromise, sleepMs(SIGKILL_WAIT_MS)])
  }

  async stop(ref: ContainerRef, timeoutSec = DEFAULT_STOP_TIMEOUT_SEC): Promise<void> {
    return this.withOperation(ref.name, async () => {
      const entry = this.getEntry(ref)
      if (!entry) {
        return
      }
      await this.stopEntry(entry, timeoutSec)
    })
  }

  async remove(ref: ContainerRef): Promise<void> {
    return this.withOperation(ref.name, async () => {
      const entry = this.getEntry(ref)
      if (!entry) {
        return
      }
      await this.stopEntry(entry, 15)
      this.closeEntryLogResources(entry)
      this.processes.delete(entry.key)
    })
  }

  async emergencyRemove(ref: ContainerRef): Promise<void> {
    return this.withOperation(ref.name, async () => {
      const entry = this.getEntry(ref)
      if (!entry) {
        return
      }
      if (ref.runtimeIdentity && entry.runtimeIdentity && entry.runtimeIdentity !== ref.runtimeIdentity) {
        throw new Error('分片运行身份已变化，保护清理已取消')
      }
      if (entry.running && entry.exitPromise) {
        if (process.platform !== 'win32') {
          killProcessGroup(entry.pid, 'SIGTERM')
          await Promise.race([entry.exitPromise, sleepMs(SIGTERM_WAIT_MS)])
        }
        if (entry.running) {
          killProcessGroup(entry.pid, 'SIGKILL')
          await Promise.race([entry.exitPromise, sleepMs(SIGKILL_WAIT_MS)])
        }
      }
      if (entry.running) {
        throw new Error('无法确认残留进程已退出，保留引用')
      }
      this.closeEntryLogResources(entry)
      this.processes.delete(entry.key)
    })
  }

  /** 容器停止/重启时并发优雅关停全部运行中分片与 SteamCMD 任务，防止存档回档损坏。 */
  async shutdownAll(totalTimeoutMs = 25_000): Promise<void> {
    const steamcmdCleanup = cancelAllActiveNativeSteamcmdJobs()
    const active = [...this.processes.values()].filter(entry => entry.running && entry.exitPromise)
    if (active.length === 0) {
      await steamcmdCleanup
      return
    }

    for (const entry of active) {
      if (this.writeStdinLine(entry, 'c_shutdown(true)')) {
        this.appendLogLine(entry, 'stdout', `${this.logTag} 容器/面板即将停止，已发送 c_shutdown(true) 保存存档`)
      }
    }

    const graceMs = Math.max(2_000, Math.min(20_000, totalTimeoutMs - 5_000))
    const waitAll = () => Promise.all(active.map(entry => entry.exitPromise ?? Promise.resolve()))
    await Promise.race([waitAll(), sleepMs(graceMs)])

    if (process.platform !== 'win32') {
      const stillRunningAfterGrace = active.filter(entry => entry.running)
      if (stillRunningAfterGrace.length > 0) {
        for (const entry of stillRunningAfterGrace) {
          killProcessGroup(entry.pid, 'SIGTERM')
        }
        await Promise.race([waitAll(), sleepMs(Math.min(4_000, Math.max(1_000, totalTimeoutMs - graceMs - 1_000)))])
      }
    }

    const stillRunningAfterTerm = active.filter(entry => entry.running)
    if (stillRunningAfterTerm.length > 0) {
      for (const entry of stillRunningAfterTerm) {
        killProcessGroup(entry.pid, 'SIGKILL')
      }
      await Promise.race([waitAll(), sleepMs(2_000)])
    }

    for (const entry of active) {
      this.closeEntryLogResources(entry)
    }
    await steamcmdCleanup
  }

  async *logs(ref: ContainerRef, opts: LogOpts = {}): AsyncIterable<LogLine> {
    const entry = this.getEntry(ref)
    const logPath = entry?.consoleLogPath ?? this.resolveConsoleLogPath(ref.name)

    const tailLines = readFileTailLines(logPath, opts.tail ?? 200)
    for (const text of tailLines) {
      yield { stream: 'stdout', text }
    }

    if (!opts.follow || opts.signal?.aborted || !entry || !entry.running) {
      return
    }

    const queue: LogLine[] = []
    let notify: (() => void) | null = null
    let closed = false

    const wake = () => {
      const current = notify
      notify = null
      current?.()
    }

    const subscription: LogSubscription = {
      push: (line) => {
        queue.push(line)
        wake()
      },
      close: () => {
        closed = true
        wake()
      },
    }
    entry.logSubscribers.add(subscription)

    const onAbort = () => {
      closed = true
      wake()
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      while (!closed || queue.length > 0) {
        if (queue.length > 0) {
          yield queue.shift()!
          continue
        }
        if (opts.signal?.aborted || !entry.running) {
          break
        }
        await new Promise<void>((resolve) => {
          notify = resolve
        })
      }
    }
    finally {
      entry.logSubscribers.delete(subscription)
      opts.signal?.removeEventListener('abort', onAbort)
    }
  }

  async exec(): Promise<ExecResult> {
    return {
      exitCode: 1,
      output: '嵌入式运行时不支持在游戏进程中执行独立命令',
    }
  }

  async execStdin(ref: ContainerRef, input: string): Promise<ExecResult> {
    const entry = this.getEntry(ref)
    if (!entry || !entry.running) {
      return { exitCode: 1, output: '实例未运行' }
    }
    if (!this.writeStdinLine(entry, input)) {
      return { exitCode: 1, output: '无法写入游戏控制台标准输入' }
    }
    return { exitCode: 0, output: '' }
  }

  async inspect(ref: ContainerRef): Promise<ContainerInspect> {
    const entry = this.getEntry(ref)
    if (!entry) {
      return {
        id: ref.id,
        name: ref.name,
        running: false,
      }
    }
    const uptimeSeconds = entry.running && entry.startedMonotonicMs !== undefined
      ? Math.max(0, Math.floor((Date.now() - entry.startedMonotonicMs) / 1000))
      : undefined
    return {
      id: ref.id,
      name: entry.name,
      running: entry.running,
      ...(entry.pid ? { pid: entry.pid } : {}),
      ...(entry.startedAt ? { startedAt: entry.startedAt } : {}),
      ...(entry.runtimeIdentity ? { runtimeIdentity: entry.runtimeIdentity } : {}),
      ...(uptimeSeconds !== undefined ? { uptimeSeconds } : {}),
      ...(entry.exitCode !== undefined ? { exitCode: entry.exitCode } : {}),
    }
  }

  async stats(ref: ContainerRef): Promise<ContainerStats> {
    const entry = this.getEntry(ref)
    const uptimeSeconds = entry?.running && entry.startedMonotonicMs !== undefined
      ? Math.max(0, Math.floor((Date.now() - entry.startedMonotonicMs) / 1000))
      : null
    if (!entry || !entry.running || !entry.pid) {
      return { cpuUsageRate: null, memoryMb: null, uptimeSeconds }
    }
    const sampled = await sampleProcessMetrics(entry.pid)
    if (!sampled) {
      return { cpuUsageRate: null, memoryMb: null, uptimeSeconds }
    }
    return {
      cpuUsageRate: sampled.cpuUsageRate,
      memoryMb: sampled.memoryMb,
      uptimeSeconds,
    }
  }

  async resourceSnapshot(ref: ContainerRef): Promise<RuntimeResourceSnapshot> {
    const snapshot = emptyResourceSnapshot()
    const entry = this.getEntry(ref)
    if (!entry) {
      return snapshot
    }
    snapshot.runtimeIdentity = entry.runtimeIdentity ?? null
    snapshot.exitCode = entry.exitCode ?? null
    if (entry.running && entry.pid) {
      const procMem = readProcStatusMemoryMb(entry.pid)
      if (procMem.rssMb !== null) {
        snapshot.memoryCurrentMb = procMem.rssMb
      }
      else {
        const sampled = await sampleProcessMetrics(entry.pid)
        snapshot.memoryCurrentMb = sampled?.memoryMb ?? null
      }
      snapshot.memoryPeakMb = procMem.peakMb ?? snapshot.memoryCurrentMb
    }
    return snapshot
  }

  async hostResources() {
    const isDesktop = this.options.deploymentKind === 'desktop'
    const effective = readEffectiveMemoryReading()
    const totalMb = effective.totalMb ?? Math.round(os.totalmem() / (1024 * 1024))
    const availableMb = effective.availableMb ?? (isDesktop ? Math.round(os.freemem() / (1024 * 1024)) : null)
    const meminfoLines = [
      totalMb != null ? `MemTotal: ${totalMb * 1024} kB` : '',
      availableMb != null ? `MemAvailable: ${availableMb * 1024} kB` : '',
      effective.swapFreeMb != null ? `SwapFree: ${effective.swapFreeMb * 1024} kB` : '',
      effective.swapTotalMb != null ? `SwapTotal: ${effective.swapTotalMb * 1024} kB` : '',
    ].filter(Boolean).join('\n')

    return buildHostResourceSnapshot({
      meminfo: meminfoLines,
      psi: process.platform === 'linux' ? (readText('/proc/pressure/memory') ?? undefined) : undefined,
      source: isDesktop ? 'desktop-host' : 'embedded-container',
      verified: false,
      reason: isDesktop
        ? '桌面模式下游戏分片直接使用本机内存，受系统内存与虚拟内存管理'
        : '单容器模式下所有分片共享容器内存配额，可在 NAS Docker 管理界面调整容器内存上限',
    })
  }

  async findByName(name: string): Promise<ContainerRef | undefined> {
    assertSafeServiceName(name)
    for (const candidate of shardNameCandidates(name)) {
      const entry = this.processes.get(canonicalKey(candidate))
      if (entry) {
        return this.makeRef(entry)
      }
    }
    return undefined
  }
}

export function getHostOsUptimeSeconds(): number {
  return os.uptime()
}
