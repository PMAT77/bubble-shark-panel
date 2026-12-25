import fs from 'node:fs'
import os from 'node:os'
import { validateSteamcmdAppUpdateResult } from './steamcmd-app-update-result'
import { prepareSteamcmdManifestRecovery } from './steamcmd-manifest-recovery'
import path from 'node:path'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { buildSteamcmdAppUpdateArgs, buildSteamcmdWorkshopDownloadArgs, type SteamcmdPlatformType } from './steamcmd-args'
import { cancelQueuedSteamcmdJob, SteamcmdQueuedJobCancelledError, withSteamcmdAppUpdateLock } from './steamcmd-app-update-queue'
import { withInstallPathLock } from '../../shared/instance-content/install-lock'
import { redactSteamcmdLogLine, steamcmdLogSecrets } from './steamcmd-errors'
import { isPanelManagedProcessRuntimeMode } from '../../shared/config'
import { getServerContainerConfig } from '../../shared/config/container'
import { resolveSteamPlatform } from '../../shared/config/steam-platform'
import { ensureEmbeddedSteamcmdReady } from './embedded-steamcmd-sync'
import { ensureWindowsSteamcmdReady } from './windows-steamcmd-installer'
import {
  formatSteamcmdDownloadRegionForLog,
  loadSteamcmdRuntimeConfig,
  resolveSteamcmdAppUpdateTimeoutMs,
  resolveSteamcmdWorkshopDownloadTimeoutMs,
} from '../../shared/config/steamcmd'
import { DST_WORKSHOP_APP_ID } from '../game-adapter/dst/constants'
import { SteamcmdOutput } from './steamcmd-output'
import { NativeSteamcmdLogDiagnostics } from './steamcmd-log-diagnostics'
import { registerNativeSteamcmdProcess, cancelRecordedNativeSteamcmdProcess } from './native-steamcmd-process'
import { SteamcmdTimeout, formatSteamcmdTimeoutMessage, type SteamcmdTimeoutPhase } from './steamcmd-timeout'

const STEAMCMD_APP_INFO_TIMEOUT_MS = 90_000

const activeNativeSteamcmdJobs = new Map<string, { child: ChildProcess, terminate: () => void }>()
const cancelledNativeSteamcmdJobs = new Set<string>()

interface NativeSteamcmdJobInput {
  args: string[]
  kind?: 'app-info' | 'app-update'
  cancelKey?: string
  timeoutMs: number
  onLogLine?: (line: string) => void
  onStarted?: () => void
  /** Windows steamcmd.exe 首次自更新退出码 7 时是否自动续跑主命令一次 */
  retryOnExitCode7?: boolean
}

function resolveSteamcmdPlatformType(): SteamcmdPlatformType {
  return resolveSteamPlatform()
}

function resolveNativeSteamcmdHomeDir(containerConfig = getServerContainerConfig()): string {
  if (isPanelManagedProcessRuntimeMode(containerConfig.runtimeMode) && containerConfig.steamcmdRoot) {
    return path.join(containerConfig.steamcmdRoot, 'home')
  }
  return process.env.HOME || os.homedir()
}

export function resolveNativeSteamcmdDepotCacheDirs(
  steamcmdPath: string,
  containerConfig = getServerContainerConfig(),
): string[] {
  const homeDir = resolveNativeSteamcmdHomeDir(containerConfig)
  return [...new Set([
    path.join(path.dirname(steamcmdPath), 'depotcache'),
    path.join(homeDir, 'Steam', 'depotcache'),
    path.join(homeDir, '.steam', 'steam', 'depotcache'),
    path.join(homeDir, '.local', 'share', 'Steam', 'depotcache'),
  ])]
}

function buildSteamcmdEnv(): NodeJS.ProcessEnv {
  const config = loadSteamcmdRuntimeConfig()
  const containerConfig = getServerContainerConfig()
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (isPanelManagedProcessRuntimeMode(containerConfig.runtimeMode) && containerConfig.steamcmdRoot) {
    const homeDir = resolveNativeSteamcmdHomeDir(containerConfig)
    try {
      fs.mkdirSync(homeDir, { recursive: true })
    }
    catch {
      // best-effort，权限错误会在后续执行时暴露
    }
    env.HOME = homeDir
  }
  if (config.httpProxy) {
    env.http_proxy = config.httpProxy
    env.HTTP_PROXY = config.httpProxy
  }
  if (config.httpsProxy) {
    env.https_proxy = config.httpsProxy
    env.HTTPS_PROXY = config.httpsProxy
  }
  if (config.noProxy) {
    env.no_proxy = config.noProxy
    env.NO_PROXY = config.noProxy
  }
  delete env.STEAMCMD_FORCE_DOWNLOAD_REGION
  return env
}

function buildSteamcmdAppInfoArgs(appId: string): string[] {
  return [
    '+@ShutdownOnFailedCommand',
    '1',
    '+@NoPromptForPassword',
    '1',
    '+login',
    'anonymous',
    '+app_info_update',
    '1',
    '+app_info_print',
    appId,
    '+quit',
  ]
}

export async function runNativeSteamcmdJob(input: NativeSteamcmdJobInput): Promise<{
  ok: boolean
  output: string
  cancelled?: boolean
  timedOut?: boolean
  timeoutPhase?: SteamcmdTimeoutPhase
  steamcmdPath?: string
}> {
  const jobId = input.cancelKey?.trim()
  if (jobId && cancelledNativeSteamcmdJobs.has(jobId)) {
    cancelledNativeSteamcmdJobs.delete(jobId)
    return { ok: false, output: 'SteamCMD 任务已取消（启动前被取消）', cancelled: true }
  }
  const containerConfig = getServerContainerConfig()
  let steamcmdPath = containerConfig.nativeSteamcmdPath
  if (containerConfig.runtimeMode === 'embedded') {
    const ready = await ensureEmbeddedSteamcmdReady()
    if (!ready.ok) {
      return {
        ok: false,
        output: ready.reason || `SteamCMD 未就绪: ${ready.path}`,
      }
    }
    steamcmdPath = ready.path
  }
  else if (containerConfig.runtimeMode === 'desktop' && process.platform === 'win32') {
    const ready = await ensureWindowsSteamcmdReady({ onLogLine: input.onLogLine })
    if (!ready.ok) {
      return {
        ok: false,
        output: ready.reason || `Windows SteamCMD 未就绪: ${ready.path}`,
      }
    }
    steamcmdPath = ready.path
  }
  if (!fs.existsSync(steamcmdPath)) {
    return {
      ok: false,
      output: `SteamCMD 不存在: ${steamcmdPath}`,
    }
  }
  const allowExitCode7Retry = input.retryOnExitCode7 ?? (process.platform === 'win32')
  const firstAttempt = await runSingleNativeSteamcmdAttempt(steamcmdPath, input)
  if (
    allowExitCode7Retry
    && firstAttempt.exitCode === 7
    && !firstAttempt.timedOut
    && !firstAttempt.cancelled
    && !firstAttempt.spawnError
    && !firstAttempt.logError
  ) {
    const notice = 'Windows SteamCMD 首次自更新完成（退出码 7），正在自动续跑主命令...'
    input.onLogLine?.(notice)
    const secondAttempt = await runSingleNativeSteamcmdAttempt(steamcmdPath, input)
    return {
      ok: secondAttempt.ok,
      output: [firstAttempt.output, notice, secondAttempt.output].filter(Boolean).join('\n'),
      cancelled: secondAttempt.cancelled,
      timedOut: secondAttempt.timedOut,
      timeoutPhase: secondAttempt.timeoutPhase,
      steamcmdPath,
    }
  }
  return {
    ok: firstAttempt.ok,
    output: firstAttempt.output,
    cancelled: firstAttempt.cancelled,
    timedOut: firstAttempt.timedOut,
    timeoutPhase: firstAttempt.timeoutPhase,
    steamcmdPath,
  }
}

async function runSingleNativeSteamcmdAttempt(steamcmdPath: string, input: NativeSteamcmdJobInput): Promise<{
  ok: boolean
  exitCode: number
  output: string
  cancelled?: boolean
  timedOut?: boolean
  timeoutPhase?: SteamcmdTimeoutPhase
  spawnError?: Error
  logError?: Error
}> {
  const jobId = input.cancelKey?.trim()
  if (jobId && cancelledNativeSteamcmdJobs.has(jobId)) {
    cancelledNativeSteamcmdJobs.delete(jobId)
    return { ok: false, exitCode: -1, output: 'SteamCMD 任务已取消（启动前被取消）', cancelled: true }
  }
  const collected = new SteamcmdOutput(input.kind === 'app-info')
  const config = loadSteamcmdRuntimeConfig()
  const secrets = steamcmdLogSecrets(input.args, [config.httpProxy, config.httpsProxy])
  const diagnostics = input.kind === 'app-info'
    ? undefined
    : new NativeSteamcmdLogDiagnostics(steamcmdPath, resolveNativeSteamcmdHomeDir(getServerContainerConfig()))
  let logError: Error | undefined
  const pushLine = (raw: string) => {
    diagnostics?.observe(raw)
    const line = redactSteamcmdLogLine(raw, secrets)
    if (!line) {
      return
    }
    timeout.observe(line)
    collected.push(line)
    try { input.onLogLine?.(line) }
    catch (error) {
      if (!logError) {
        logError = error instanceof Error ? error : new Error(String(error))
        collected.push(redactSteamcmdLogLine('安装日志写入失败：' + logError.message, secrets))
      }
      terminate()
    }
  }
  // 取消标记不在这里清除：排队取消依赖锁出队时检查（取消标记存活到出队）；
  // 重试场景的残留标记由 install-service.startInstallJob 在新任务启动时清理。
  const child = spawn(steamcmdPath, input.args, {
    cwd: path.dirname(steamcmdPath),
    env: buildSteamcmdEnv(),
    detached: process.platform === 'linux',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let killTimer: ReturnType<typeof setTimeout> | undefined
  let stopDeadline: ReturnType<typeof setTimeout> | undefined
  let rejectStop!: (error: Error) => void
  const stopFailure = new Promise<never>((_, reject) => { rejectStop = reject })
  let termination: Promise<void> | undefined
  const signal = (value: NodeJS.Signals) => {
    try {
      if (process.platform === 'linux' && child.pid) {
        process.kill(-child.pid, value)
      }
      else if (process.platform === 'win32' && child.pid && value === 'SIGKILL') {
        execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      }
      else {
        child.kill(value)
      }
    }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      const status = (error as { status?: number }).status
      if (code === 'ESRCH' || (process.platform === 'win32' && status === 128)) {
        return
      }
      throw error
    }
  }
  const terminate = () => {
    if (killTimer) return
    if (process.platform === 'win32') {
      try {
        signal('SIGKILL')
      }
      catch {
        rejectStop(new Error('无法确认 Windows SteamCMD 进程树已停止，请再次停止实例'))
      }
      return
    }
    try { signal('SIGTERM') }
    catch { rejectStop(new Error('无法确认 Native 安装进程组已停止，请再次停止实例')); return }
    termination = new Promise((resolve, reject) => {
      killTimer = setTimeout(() => {
        try { signal('SIGKILL'); resolve() }
        catch {
          const error = new Error('无法确认 Native 安装进程组已停止，请再次停止实例')
          rejectStop(error); reject(error)
        }
      }, 5000)
    })
    void termination.catch(() => {})
    stopDeadline = setTimeout(() => rejectStop(new Error('无法确认 Native 安装进程组已停止，请再次停止实例')), 10_000)
  }
  if (jobId) activeNativeSteamcmdJobs.set(jobId, { child, terminate })

  let timedOut = false
  let spawnError: Error | undefined
  let forgetProcess: (() => void) | undefined
  if (jobId && child.pid) {
    try { forgetProcess = registerNativeSteamcmdProcess(jobId, child.pid) }
    catch (error) { spawnError = error instanceof Error ? error : new Error(String(error)); terminate() }
  }
  let stdoutCarry = ''
  let stderrCarry = ''
  const consume = (stream: 'stdout' | 'stderr', text: string) => {
    if (!collected.acceptChunk(text)) {
      stdoutCarry = ''
      stderrCarry = ''
      return
    }
    const previous = stream === 'stdout' ? stdoutCarry : stderrCarry
    const parts = `${previous}${text}`.split(/\r\n|\r|\n/)
    const carry = parts.pop() ?? ''
    if (stream === 'stdout') {
      stdoutCarry = carry
    }
    else {
      stderrCarry = carry
    }
    parts.forEach(pushLine)
  }
  child.stdout.on('data', chunk => consume('stdout', String(chunk)))
  child.stderr.on('data', chunk => consume('stderr', String(chunk)))
  child.once('error', (error) => {
    spawnError = error
  })

  const timeout = new SteamcmdTimeout(input.timeoutMs, () => {
    timedOut = true
    terminate()
  })

  const closed = new Promise<number>((resolve) => {
    child.once('close', code => resolve(code ?? -1))
  })
  try { input.onStarted?.() }
  catch (error) {
    logError = error instanceof Error ? error : new Error(String(error))
    collected.push(redactSteamcmdLogLine('下载环境准备回调失败：' + logError.message, secrets))
    terminate()
  }
  let exitCode: number
  try { exitCode = await Promise.race([closed, stopFailure]) }
  catch (error) {
    timeout.dispose()
    clearTimeout(killTimer)
    clearTimeout(stopDeadline)
    // 进程未确认结束：保留进程记录与占用，停止旧任务的日志回调。
    child.stdout.removeAllListeners('data'); child.stdout.resume()
    child.stderr.removeAllListeners('data'); child.stderr.resume()
    throw error
  }
  timeout.dispose()
  clearTimeout(stopDeadline)
  if (termination && process.platform === 'linux' && child.pid) {
    try {
      // 父进程退出不代表进程组内忽略 SIGTERM 的子进程也已退出。
      process.kill(-child.pid, 0)
      await termination
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  clearTimeout(killTimer)
  try { forgetProcess?.() } catch { /* 已确认进程停止；遗留记录由下次清理校验后删除。 */ }
  if (stdoutCarry.trim()) {
    pushLine(stdoutCarry)
  }
  if (stderrCarry.trim()) {
    pushLine(stderrCarry)
  }
  if (jobId) {
    activeNativeSteamcmdJobs.delete(jobId)
  }
  const cancelled = Boolean(jobId && cancelledNativeSteamcmdJobs.has(jobId))
  if (jobId) {
    cancelledNativeSteamcmdJobs.delete(jobId)
  }
  if (spawnError) {
    pushLine(`SteamCMD 启动失败: ${spawnError.message}`)
  }
  if (timedOut) {
    pushLine(
      formatSteamcmdTimeoutMessage(timeout.expiredPhase ?? 'task', input.timeoutMs, '进程'),
    )
  }
  if ((exitCode !== 0 && !spawnError || timedOut) && !cancelled) {
    diagnostics?.collect(raw => {
      const line = redactSteamcmdLogLine(raw, secrets)
      if (line) {
        collected.pushDiagnostic(line)
        input.onLogLine?.(line.startsWith('[SteamCMD 诊断]') ? line : `[SteamCMD 诊断] ${line}`)
      }
    })
  }
  const output = collected.output
    || (timedOut ? 'SteamCMD 任务超时' : cancelled ? 'SteamCMD 任务已取消' : 'SteamCMD 任务执行失败')
  return {
    ok: exitCode === 0 && !timedOut && !cancelled && !spawnError && !logError && !collected.overflowed,
    exitCode,
    output,
    cancelled,
    timedOut,
    timeoutPhase: timeout.expiredPhase,
    spawnError,
    logError,
  }
}

export async function runSteamcmdAppUpdateNative(input: {
  signal?: AbortSignal
  hostInstallPath: string
  appId: string
  loginArgs: string[]
  cancelKey?: string
  onLogLine?: (line: string) => void
  onAwaitingSteamcmdLock?: () => void | Promise<void>
}): Promise<{ ok: boolean, output: string, cancelled?: boolean }> {
  const jobId = input.cancelKey?.trim() || 'anonymous'
  return withInstallPathLock(input.hostInstallPath, () => withSteamcmdAppUpdateLock(jobId, async () => {
    if (input.cancelKey && cancelledNativeSteamcmdJobs.has(input.cancelKey)) {
      // 出队即检查：排队期间被取消的任务直接跳过并消费取消标记（保证后续重试不受影响）。
      cancelledNativeSteamcmdJobs.delete(input.cancelKey)
      return { ok: false, output: 'SteamCMD 任务已取消（排队期间被取消）', cancelled: true }
    }
    const steamcmdConfig = loadSteamcmdRuntimeConfig()
    const containerConfig = getServerContainerConfig()
    const steamcmdLabel = containerConfig.runtimeMode === 'embedded'
      ? '内置'
      : containerConfig.runtimeMode === 'desktop'
        ? '桌面端'
        : ' Native '
    input.onLogLine?.(`使用${steamcmdLabel} SteamCMD: ${containerConfig.nativeSteamcmdPath}`)
    input.onLogLine?.(`安装目录: ${input.hostInstallPath}`)
    input.onLogLine?.(formatSteamcmdDownloadRegionForLog(steamcmdConfig.downloadRegion))
    const jobResult = await runNativeSteamcmdJob({
      args: buildSteamcmdAppUpdateArgs(
        input.hostInstallPath,
        input.appId,
        input.loginArgs,
        { platformType: resolveSteamcmdPlatformType() },
      ),
      cancelKey: input.cancelKey,
      timeoutMs: resolveSteamcmdAppUpdateTimeoutMs(),
      onLogLine: input.onLogLine,
    })
    const result = prepareSteamcmdManifestRecovery(
      validateSteamcmdAppUpdateResult(jobResult, input.hostInstallPath, input.appId),
      {
        ...input,
        depotCacheDirs: resolveNativeSteamcmdDepotCacheDirs(
          jobResult.steamcmdPath ?? containerConfig.nativeSteamcmdPath,
          containerConfig,
        ),
      },
    )
    return {
      ok: result.ok,
      output: result.output,
      cancelled: result.cancelled,
    }
  }, { onQueued: input.onAwaitingSteamcmdLock, signal: input.signal }), { signal: input.signal, onQueued: input.onAwaitingSteamcmdLock })
}

export async function runSteamcmdWorkshopDownloadNative(input: {
  hostInstallPath: string
  workshopIds: string[]
  cancelKey?: string
  onLogLine?: (line: string) => void
  onAwaitingSteamcmdLock?: () => void | Promise<void>
  onPreparingSteamcmd?: () => void
  timeoutMs?: number
}): Promise<{ ok: boolean, output: string, cancelled?: boolean, timeoutPhase?: SteamcmdTimeoutPhase }> {
  const workshopIds = [...new Set(input.workshopIds.map(id => id.trim()).filter(Boolean))]
  if (workshopIds.length === 0) {
    return { ok: true, output: '' }
  }
  const jobId = input.cancelKey?.trim() || 'anonymous'
  try {
    return await withSteamcmdAppUpdateLock(jobId, async () => {
      if (input.cancelKey && cancelledNativeSteamcmdJobs.has(input.cancelKey)) {
        // 出队即检查：排队期间被取消的任务直接跳过并消费取消标记（保证后续重试不受影响）。
        cancelledNativeSteamcmdJobs.delete(input.cancelKey)
        return { ok: false, output: 'SteamCMD 任务已取消（排队期间被取消）', cancelled: true }
      }
      const config = loadSteamcmdRuntimeConfig()
      input.onLogLine?.(formatSteamcmdDownloadRegionForLog(config.downloadRegion))
      const result = await runNativeSteamcmdJob({
        args: buildSteamcmdWorkshopDownloadArgs(
          input.hostInstallPath,
          DST_WORKSHOP_APP_ID,
          workshopIds,
          ['+login', 'anonymous'],
          { platformType: resolveSteamcmdPlatformType() },
        ),
        cancelKey: input.cancelKey,
        timeoutMs: input.timeoutMs ?? resolveSteamcmdWorkshopDownloadTimeoutMs(),
        onLogLine: input.onLogLine,
        onStarted: input.onPreparingSteamcmd,
      })
      return {
        ok: result.ok,
        output: result.output,
        cancelled: result.cancelled,
        timeoutPhase: result.timeoutPhase,
      }
    }, { onQueued: input.onAwaitingSteamcmdLock, cancelKey: input.cancelKey })
  }
  catch (error) {
    if (!(error instanceof SteamcmdQueuedJobCancelledError)) throw error
    if (input.cancelKey) cancelledNativeSteamcmdJobs.delete(input.cancelKey)
    return { ok: false, output: error.message, cancelled: true }
  }
}

export async function runSteamcmdAppInfoNative(appId: string): Promise<{ ok: boolean, output: string }> {
  // 只读查询：仍排在 app_update 之后，但不能让面板认为游戏文件正在被改写（会阻塞实例启动）。
  return withSteamcmdAppUpdateLock(`app-info-${appId}`, async () => {
    const result = await runNativeSteamcmdJob({
      args: buildSteamcmdAppInfoArgs(appId.trim()),
      kind: 'app-info',
      timeoutMs: STEAMCMD_APP_INFO_TIMEOUT_MS,
    })
    return { ok: result.ok, output: result.output }
  }, { kind: 'app-info' })
}

export function clearNativeSteamcmdCancelFlag(cancelKey: string): void {
  cancelledNativeSteamcmdJobs.delete(cancelKey)
}

export async function cancelNativeSteamcmdJob(cancelKey: string): Promise<void> {
  cancelledNativeSteamcmdJobs.add(cancelKey)
  cancelQueuedSteamcmdJob(cancelKey)
  const active = activeNativeSteamcmdJobs.get(cancelKey)
  if (active) active.terminate()
  await cancelRecordedNativeSteamcmdProcess(cancelKey)
  if (active && !isNativeSteamcmdJobRunning(cancelKey)) activeNativeSteamcmdJobs.delete(cancelKey)
}

export function isNativeSteamcmdJobRunning(jobId: string): boolean {
  const child = activeNativeSteamcmdJobs.get(jobId)?.child
  return Boolean(child && child.exitCode === null && child.signalCode === null)
}

export function hasUnconfirmedNativeSteamcmdJob(jobId: string) { return activeNativeSteamcmdJobs.has(jobId) }

/** 容器优雅退出时清理所有运行中的直接托管 SteamCMD 任务。 */
export async function cancelAllActiveNativeSteamcmdJobs(): Promise<void> {
  const keys = [...activeNativeSteamcmdJobs.keys()]
  await Promise.allSettled(keys.map(key => cancelNativeSteamcmdJob(key)))
}
