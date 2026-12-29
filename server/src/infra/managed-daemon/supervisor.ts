import { execFile, execFileSync, type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { promisify } from 'node:util'
import type Docker from 'dockerode'
import { readBrandEnv } from '../../../../shared/brand-env'
import { loadServerConfig } from '../../shared/config'
import { redactSensitiveText } from '../../shared/security/redactor'
import { decodeDockerMultiplexLogChunk } from '../container/docker-log'
import { isRunningInContainer } from '../container/steamcmd-install-bind'
import { createDockerClient } from '../docker-connect'
import { resolveManagedAssetPaths, resolveNetworkToolsRoot, verifyInstalledAsset } from './asset-manager'
import {
  computeFrpcConnectionFingerprint,
  easyTierStartConfigSchema,
  type EasyTierStartConfig,
  frpcStartConfigSchema,
  MANAGED_DAEMON_PROFILES,
  renderEasyTierToml,
  renderFrpcToml,
} from './profiles'

const execFileAsync = promisify(execFile)

export type ManagedDaemonProfileId = 'easytier' | 'frpc'
export type EasyTierCliSubcommand = 'node' | 'peer' | 'route'
export type FrpcCliSubcommand = 'status'
export type ManagedDaemonQuerySubcommand = EasyTierCliSubcommand | FrpcCliSubcommand

const ALLOWED_EASYTIER_SUBCOMMANDS = new Set<EasyTierCliSubcommand>(['node', 'peer', 'route'])
const ALLOWED_FRPC_SUBCOMMANDS = new Set<FrpcCliSubcommand>(['status'])

/** 官方受信任插件与受控守护进程的一对一硬绑定（防止跨插件越权操作） */
export const OFFICIAL_PLUGIN_DAEMON_PROFILE: Readonly<Record<string, ManagedDaemonProfileId>> = {
  'official-easytier': 'easytier',
  'official-frp': 'frpc',
}

/** 内部保存于 0600 pid.json 的运行态记录（绝不原样返回前端） */
interface PidLockRecord {
  profileId: string
  pid?: number
  containerId?: string
  startedAt: string
  binaryPath: string
  configPath: string
  rpcPort: number
  mode: 'tun' | 'no-tun'
  runtimeMode: string
  webServerUser?: string
  webServerPassword?: string
  connectionFingerprint?: string
}

export interface ManagedDaemonStatus {
  profileId: string
  running: boolean
  pid: number | null
  containerId: string | null
  rpcPort: number | null
  mode: 'tun' | 'no-tun' | null
  startedAt: string | null
  tunAvailable: boolean
  lastError: string | null
  /** 当前运行中 frpc 的公共连接参数指纹（SHA-256 十六进制，不含明文凭据） */
  connectionFingerprint?: string | null
}

export interface StartManagedDaemonOptions {
  /** 宿主实时采集的允许被 FRP 转发的托管游戏端口集合（格式 `${proto}:${port}`） */
  allowedPorts?: ReadonlySet<string>
  /** 宿主显式禁止穿透的黑名单端口（面板端口、SSH、能力服务端口等） */
  blockedPorts?: ReadonlySet<number>
}

interface ActiveDaemonEntry {
  profileId: string
  child: ChildProcess | null
  containerId: string | null
  rpcPort: number
  mode: 'tun' | 'no-tun'
  startedAt: string
  configPath: string
  lastError: string | null
  webServerUser?: string
  webServerPassword?: string
  connectionFingerprint?: string
}

const activeEntries = new Map<string, ActiveDaemonEntry>()
const operationQueues = new Map<string, Promise<unknown>>()

function withProfileLock<T>(profileId: string, fn: () => Promise<T>): Promise<T> {
  const prev = operationQueues.get(profileId) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const settled = next.then(() => undefined, () => undefined)
  operationQueues.set(profileId, settled)
  void settled.then(() => {
    if (operationQueues.get(profileId) === settled) {
      operationQueues.delete(profileId)
    }
  })
  return next
}

export function dockerContainerNameForProfile(profileId: string): string {
  return `bsp-tunnel-${profileId}`
}

function pidFilePath(profileId: string): string {
  return path.join(resolveNetworkToolsRoot(), `${profileId}.pid.json`)
}

function daemonLogPath(profileId: string): string {
  return path.join(resolveNetworkToolsRoot(), `${profileId}.log`)
}

/** 独立配置目录（Docker 下挂载整个目录而非单文件，确保 renameSync 原子替换后容器仍见新 inode） */
export function runtimeConfigDir(profileId: string): string {
  return path.join(resolveNetworkToolsRoot(), 'cfg', profileId)
}

function runtimeConfigPath(profileId: string): string {
  return path.join(runtimeConfigDir(profileId), 'runtime.toml')
}

function legacyRuntimeConfigPath(profileId: string): string {
  return path.join(resolveNetworkToolsRoot(), `${profileId}.runtime.toml`)
}

function verifyConfigPath(profileId: string): string {
  return path.join(runtimeConfigDir(profileId), 'verify.toml')
}

function writeFileProtected(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmpPath, filePath)
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(filePath, 0o600)
    }
    catch {
      // 忽略文件系统不支持 chmod
    }
  }
}

function readPidLock(profileId: string): PidLockRecord | null {
  const filePath = pidFilePath(profileId)
  try {
    if (!fs.existsSync(filePath)) return null
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<PidLockRecord>
    if (raw.profileId !== profileId || typeof raw.rpcPort !== 'number') return null
    return raw as PidLockRecord
  }
  catch {
    return null
  }
}

function removePidLock(profileId: string): void {
  try {
    fs.rmSync(pidFilePath(profileId), { force: true })
  }
  catch {
    // 忽略清理异常
  }
}

function clearRuntimeConfigSecrets(profileId: string): void {
  for (const target of [runtimeConfigPath(profileId), verifyConfigPath(profileId), legacyRuntimeConfigPath(profileId)]) {
    try {
      fs.rmSync(target, { force: true })
    }
    catch {
      // 忽略清理异常
    }
  }
}

function pickFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('无法分配本地控制端口')))
        return
      }
      const port = addr.port
      srv.close(() => resolve(port))
    })
  })
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  }
  catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function looksLikeExpectedBinary(pid: number, expectedName: string): boolean {
  try {
    if (process.platform === 'linux') {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')
      return cmdline.toLowerCase().includes(expectedName.toLowerCase())
    }
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 3_000,
      })
      return out.toLowerCase().includes(expectedName.toLowerCase())
    }
  }
  catch {
    return false
  }
  return false
}

function killPidTree(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 0) return
  try {
    if (process.platform === 'linux') {
      process.kill(-pid, signal)
      return
    }
    if (process.platform === 'win32' && signal === 'SIGKILL') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5_000,
      })
      return
    }
    process.kill(pid, signal)
  }
  catch {
    try {
      process.kill(pid, signal)
    }
    catch {
      // 进程已退出
    }
  }
}

async function waitForChildExit(child: ChildProcess | null, timeoutMs: number): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.off('exit', finish)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    child.once('exit', finish)
  })
}

/** 探测当前环境是否具备 TUN 虚拟网卡能力（仅作提示与自动降级依据） */
export function detectTunAvailability(runtimeMode = loadServerConfig().runtimeMode): boolean {
  if (runtimeMode === 'desktop' && process.platform === 'win32') {
    return false
  }
  if (runtimeMode === 'docker') {
    return fs.existsSync('/dev/net/tun')
  }
  if (process.platform === 'linux') {
    if (!fs.existsSync('/dev/net/tun')) return false
    try {
      const status = fs.readFileSync('/proc/self/status', 'utf8')
      const match = /^CapEff:\s+([0-9a-f]+)/im.exec(status)
      if (!match) return false
      const capEff = BigInt(`0x${match[1]}`)
      return (capEff & (1n << 12n)) !== 0n
    }
    catch {
      return false
    }
  }
  return false
}

function daemonLabelOf(profileId: string): string {
  return profileId === 'frpc' ? '穿透引擎' : '组网引擎'
}

function rotateDaemonLog(filePath: string): void {
  try {
    const stat = fs.statSync(filePath, { throwIfNoEntry: false })
    if (!stat || stat.size <= 4 * 1024 * 1024) return
    const content = fs.readFileSync(filePath, 'utf8')
    const tail = content.slice(-1024 * 1024)
    fs.writeFileSync(filePath, tail, 'utf8')
  }
  catch {
    // 忽略轮转失败
  }
}

function readRecentDaemonLogLines(profileId: string, maxLines = 25): string[] {
  const filePath = daemonLogPath(profileId)
  try {
    if (!fs.existsSync(filePath)) return []
    const raw = fs.readFileSync(filePath, 'utf8')
    return raw
      .slice(-8192)
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .slice(-maxLines)
      .map(line => redactSensitiveText(line).text.slice(0, 240))
  }
  catch {
    return []
  }
}

function readLastDaemonLogLine(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null
    const raw = fs.readFileSync(filePath, 'utf8')
    const tail = raw.slice(-4096).split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    const last = tail[tail.length - 1]
    if (!last) return null
    return redactSensitiveText(last).text.slice(0, 180)
  }
  catch {
    return null
  }
}

function isSecuritySoftwareBlockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  const msg = err instanceof Error ? err.message : String(err)
  return code === 'ENOENT'
    || code === 'EACCES'
    || code === 'EPERM'
    || /\b225\b|0xC0000022|virus|defender|blocked/i.test(msg)
}

function formatDaemonExitError(
  profileId: string,
  code: number | null,
  signal: NodeJS.Signals | null,
  logFile: string,
): string | null {
  const label = daemonLabelOf(profileId)
  if (signal) {
    return `${label}被信号 ${signal} 终止`
  }
  if (code === 0) {
    return null
  }
  if (process.platform === 'win32' && code === 3221225781) {
    return `${label}缺少运行依赖 DLL（退出码 3221225781 / 0xC0000135），请重新下载或导入引擎`
  }
  if (process.platform === 'win32' && (code === 225 || code === 3221225506)) {
    return `${label}疑似被 Windows Defender 或安全软件拦截（退出码 ${code}），请将引擎目录加入白名单后重试`
  }
  const detail = readLastDaemonLogLine(logFile)
  return detail
    ? `${label}异常退出（退出码 ${code ?? 'unknown'}）：${detail}`
    : `${label}异常退出（退出码 ${code ?? 'unknown'}）`
}

function normalizePosixDir(dir: string): string {
  const resolved = path.posix.resolve(dir)
  return resolved === '/' ? '/' : resolved.replace(/\/+$/, '')
}

/**
 * 解析 Docker 兄弟容器所需的宿主机只读目录挂载（仅挂资产子目录与 profile 专属配置目录）。
 * 绝不将 `/app/data` 整卷（含 SQLite / `.secret-key`）暴露给兄弟容器。
 */
export async function resolveDockerDaemonHostBinds(
  docker: Docker,
  profileId: string,
  assetDir: string,
  configDir: string,
  options: {
    inContainer?: boolean
    dataMountDest?: string
    containerRef?: string
  } = {},
): Promise<string[]> {
  const inContainer = options.inContainer ?? isRunningInContainer()
  const targetAssetMount = `/opt/bsp-${profileId}`
  const targetConfigMount = `/run/bsp-${profileId}`

  if (!inContainer) {
    return [
      `${assetDir}:${targetAssetMount}:ro`,
      `${configDir}:${targetConfigMount}:ro`,
    ]
  }

  const config = loadServerConfig()
  const dataMountDest = normalizePosixDir(options.dataMountDest ?? path.posix.dirname(config.dbPath.replace(/\\/g, '/')))
  const normAsset = normalizePosixDir(assetDir.replace(/\\/g, '/'))
  const normCfg = normalizePosixDir(configDir.replace(/\\/g, '/'))

  const relAsset = path.posix.relative(dataMountDest, normAsset)
  const relCfg = path.posix.relative(dataMountDest, normCfg)
  if (!relAsset || relAsset.startsWith('..') || path.posix.isAbsolute(relAsset)
    || !relCfg || relCfg.startsWith('..') || path.posix.isAbsolute(relCfg)) {
    throw new Error(`联机引擎目录必须位于面板持久数据目录（${dataMountDest}）之下才能挂载至 Docker 兄弟容器`)
  }

  const containerRef = options.containerRef
    ?? (process.env.HOSTNAME?.trim() || readBrandEnv('BSP_PANEL_CONTAINER_NAME')?.trim() || config.panelContainerName)
  if (!containerRef) {
    throw new Error('无法识别面板容器身份以解析联机引擎宿主机挂载路径，请设置 BSP_PANEL_CONTAINER_NAME')
  }

  const inspect = await docker.getContainer(containerRef).inspect()
  const mount = inspect.Mounts?.find(item => normalizePosixDir(item.Destination) === dataMountDest)
  if (!mount) {
    throw new Error(`未找到面板容器的持久数据挂载（${dataMountDest}），无法启动 Docker 联机容器`)
  }

  let hostBaseDir: string
  if (mount.Type === 'bind' && mount.Source) {
    hostBaseDir = mount.Source
  }
  else if (mount.Type === 'volume' && mount.Name) {
    const volumeInfo = await docker.getVolume(mount.Name).inspect()
    if (!volumeInfo.Mountpoint) {
      throw new Error(`无法解析 Docker 卷 ${mount.Name} 的宿主机路径`)
    }
    hostBaseDir = volumeInfo.Mountpoint
  }
  else {
    throw new Error(`不支持的面板数据挂载类型：${mount.Type ?? 'unknown'}`)
  }

  const hostAssetDir = path.posix.join(hostBaseDir, relAsset)
  const hostConfigDir = path.posix.join(hostBaseDir, relCfg)
  return [
    `${hostAssetDir}:${targetAssetMount}:ro`,
    `${hostConfigDir}:${targetConfigMount}:ro`,
  ]
}

async function stopDockerTunnelContainer(containerIdOrName: string): Promise<void> {
  const docker = createDockerClient(loadServerConfig().dockerHost)
  const container = docker.getContainer(containerIdOrName)
  try {
    await container.stop({ t: 5 })
  }
  catch {
    // 可能已停止或不存在
  }
  try {
    await container.remove({ force: true })
  }
  catch {
    // 已移除
  }
}

async function readDockerContainerStream(stream: NodeJS.ReadableStream, timeoutMs = 5_000): Promise<string> {
  const parts: string[] = []
  let carry: Buffer = Buffer.alloc(0)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('容器控制查询超时'))
    }, timeoutMs)
    timer.unref?.()
    stream.on('data', (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      const decoded = decodeDockerMultiplexLogChunk(carry, buf)
      if (decoded.text) parts.push(decoded.text)
      carry = decoded.carry
    })
    stream.once('end', () => {
      clearTimeout(timer)
      resolve()
    })
    stream.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
  return parts.join('')
}

async function execInDockerContainer(
  containerId: string,
  cmd: string[],
  options: { stdinPayload?: string, timeoutMs?: number } = {},
): Promise<{ exitCode: number, output: string }> {
  const docker = createDockerClient(loadServerConfig().dockerHost)
  const container = docker.getContainer(containerId)
  const exec = await container.exec({
    Cmd: cmd,
    AttachStdin: options.stdinPayload !== undefined,
    AttachStdout: true,
    AttachStderr: true,
  })
  const stream = await exec.start({ hijack: true, stdin: options.stdinPayload !== undefined })
  if (options.stdinPayload !== undefined) {
    stream.write(options.stdinPayload)
    stream.end()
  }
  const output = await readDockerContainerStream(stream, options.timeoutMs ?? 8_000)
  const info = await exec.inspect()
  return { exitCode: info.ExitCode ?? -1, output }
}

async function readDockerContainerLogTail(containerId: string, tail = 25): Promise<string[]> {
  try {
    const docker = createDockerClient(loadServerConfig().dockerHost)
    const buf = await docker.getContainer(containerId).logs({
      stdout: true,
      stderr: true,
      tail,
      timestamps: false,
    })
    const { text } = decodeDockerMultiplexLogChunk(Buffer.alloc(0), Buffer.isBuffer(buf) ? buf : Buffer.from(buf))
    return text
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .slice(-tail)
      .map(line => redactSensitiveText(line).text.slice(0, 240))
  }
  catch {
    return []
  }
}

function extractJsonFromText(raw: string): unknown {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('控制接口返回为空')
  }
  const startIdx = Math.min(
    ...[trimmed.indexOf('{'), trimmed.indexOf('[')].filter(idx => idx >= 0),
  )
  if (!Number.isFinite(startIdx)) {
    throw new Error(`返回非 JSON 内容：${redactSensitiveText(trimmed.slice(0, 120)).text}`)
  }
  return JSON.parse(trimmed.slice(startIdx))
}

/** 清理上次异常退出遗留的同名受控守护进程（校验进程名防 PID 复用误杀） */
async function reconcileOrphanDaemon(profileId: string): Promise<void> {
  const lock = readPidLock(profileId)
  if (!lock) return
  if (lock.runtimeMode === 'docker' && lock.containerId) {
    removePidLock(profileId)
    return
  }
  if (lock.pid && isPidAlive(lock.pid)) {
    const baseName = path.basename(lock.binaryPath)
    if (looksLikeExpectedBinary(lock.pid, baseName)) {
      killPidTree(lock.pid, process.platform === 'win32' ? 'SIGKILL' : 'SIGTERM')
      await new Promise(resolve => setTimeout(resolve, 400))
      if (isPidAlive(lock.pid)) {
        killPidTree(lock.pid, 'SIGKILL')
      }
    }
  }
  removePidLock(profileId)
}

async function stopEntryUnlocked(profileId: string): Promise<void> {
  const entry = activeEntries.get(profileId)
  activeEntries.delete(profileId)
  const runtimeMode = loadServerConfig().runtimeMode

  if (entry?.containerId) {
    await stopDockerTunnelContainer(entry.containerId)
  }
  else if (runtimeMode === 'docker') {
    await stopDockerTunnelContainer(dockerContainerNameForProfile(profileId))
  }

  if (entry?.child) {
    const child = entry.child
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      killPidTree(child.pid, process.platform === 'win32' ? 'SIGKILL' : 'SIGTERM')
      await waitForChildExit(child, 3_000)
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        killPidTree(child.pid, 'SIGKILL')
        await waitForChildExit(child, 1_500)
      }
    }
  }

  await reconcileOrphanDaemon(profileId)
  clearRuntimeConfigSecrets(profileId)
}

function buildStatusObject(profileId: string, entry: ActiveDaemonEntry | undefined, tunAvailable: boolean): ManagedDaemonStatus {
  const running = Boolean(
    entry && (
      entry.containerId
      || (entry.child && entry.child.exitCode === null && entry.child.signalCode === null)
    ),
  )
  return {
    profileId,
    running,
    pid: entry?.child?.pid ?? null,
    containerId: entry?.containerId ?? null,
    rpcPort: running ? (entry?.rpcPort ?? null) : null,
    mode: running ? (entry?.mode ?? null) : null,
    startedAt: running ? (entry?.startedAt ?? null) : null,
    tunAvailable,
    lastError: entry?.lastError ?? null,
    ...(profileId === 'frpc' ? { connectionFingerprint: running ? (entry?.connectionFingerprint ?? null) : null } : {}),
  }
}

async function verifyFrpcConfigDirect(corePath: string, assetDir: string, targetCfgPath: string): Promise<{ ok: true } | { ok: false, message: string }> {
  try {
    await execFileAsync(corePath, ['verify', '-c', targetCfgPath], {
      cwd: assetDir,
      windowsHide: true,
      timeout: 8_000,
    })
    return { ok: true }
  }
  catch (err) {
    const execErr = err as { stderr?: string, stdout?: string, message?: string }
    const detail = redactSensitiveText(String(execErr.stderr || execErr.stdout || execErr.message || '配置校验失败').trim()).text.slice(0, 240)
    return { ok: false, message: `frpc 配置预检未通过：${detail}` }
  }
}

async function startEasyTierUnlocked(rawConfig: unknown): Promise<{ ok: true, status: ManagedDaemonStatus } | { ok: false, message: string }> {
  const profileId = 'easytier'
  const parsedCfg = easyTierStartConfigSchema.safeParse(rawConfig)
  if (!parsedCfg.success) {
    return { ok: false, message: `EasyTier 启动配置不合法：${parsedCfg.error.issues[0]?.message ?? '格式错误'}` }
  }

  const assetPaths = resolveManagedAssetPaths(profileId)
  if (!assetPaths) {
    return { ok: false, message: '当前平台暂不支持 EasyTier 引擎' }
  }
  const verified = await verifyInstalledAsset(profileId)
  if (!verified.ready) {
    return { ok: false, message: verified.error ?? '尚未下载 EasyTier 引擎，请先下载或导入离线包' }
  }

  await stopEntryUnlocked(profileId)

  const config = loadServerConfig()
  const tunAvailable = detectTunAvailability(config.runtimeMode)
  const effectiveNoTun = parsedCfg.data.noTun || !tunAvailable
  const rpcPort = parsedCfg.data.rpcPort ?? await pickFreeLoopbackPort()
  const normalizedConfig: EasyTierStartConfig = {
    ...parsedCfg.data,
    noTun: effectiveNoTun,
    useSmoltcp: effectiveNoTun ? true : parsedCfg.data.useSmoltcp,
    rpcPort,
  }

  let tomlContent: string
  try {
    tomlContent = renderEasyTierToml(normalizedConfig)
  }
  catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : '生成 EasyTier 配置失败' }
  }

  const cfgDir = runtimeConfigDir(profileId)
  const cfgPath = runtimeConfigPath(profileId)
  writeFileProtected(cfgPath, tomlContent)
  const startedAt = new Date().toISOString()

  if (config.runtimeMode === 'docker') {
    const containerName = dockerContainerNameForProfile(profileId)
    try {
      const docker = createDockerClient(config.dockerHost)
      const existing = await docker.getContainer(containerName).inspect().catch(() => null)
      if (existing) {
        await stopDockerTunnelContainer(containerName)
      }
      const hostMounts = await resolveDockerDaemonHostBinds(docker, profileId, assetPaths.assetDir, cfgDir)
      const canTun = !effectiveNoTun && fs.existsSync('/dev/net/tun')
      const container = await docker.createContainer({
        name: containerName,
        Image: config.gameDstImage,
        Entrypoint: ['/opt/bsp-easytier/easytier-core'],
        Cmd: ['-c', '/run/bsp-easytier/runtime.toml', '-r', `127.0.0.1:${rpcPort}`],
        HostConfig: {
          NetworkMode: 'host',
          Binds: hostMounts,
          RestartPolicy: { Name: 'no' },
          ...(canTun
            ? {
                CapAdd: ['NET_ADMIN'],
                Devices: [{ PathOnHost: '/dev/net/tun', PathInContainer: '/dev/net/tun', CgroupPermissions: 'rwm' }],
              }
            : {}),
        },
        Tty: false,
      })
      await container.start()
      const entry: ActiveDaemonEntry = {
        profileId,
        child: null,
        containerId: container.id,
        rpcPort,
        mode: canTun ? 'tun' : 'no-tun',
        startedAt,
        configPath: cfgPath,
        lastError: null,
      }
      activeEntries.set(profileId, entry)
      writeFileProtected(pidFilePath(profileId), JSON.stringify({
        profileId,
        containerId: container.id,
        startedAt,
        binaryPath: assetPaths.corePath,
        configPath: cfgPath,
        rpcPort,
        mode: entry.mode,
        runtimeMode: config.runtimeMode,
      } satisfies PidLockRecord, null, 2))
      return { ok: true, status: await getManagedDaemonStatusUnlocked(profileId) }
    }
    catch (err) {
      clearRuntimeConfigSecrets(profileId)
      return { ok: false, message: `启动 Docker 联机容器失败：${err instanceof Error ? err.message : String(err)}` }
    }
  }

  return spawnDirectDaemonProcess({
    profileId,
    corePath: assetPaths.corePath,
    assetDir: assetPaths.assetDir,
    args: ['-c', cfgPath, '-r', `127.0.0.1:${rpcPort}`],
    cfgPath,
    rpcPort,
    mode: effectiveNoTun ? 'no-tun' : 'tun',
    startedAt,
    runtimeMode: config.runtimeMode,
  })
}

async function startFrpcUnlocked(
  rawConfig: unknown,
  options: StartManagedDaemonOptions = {},
): Promise<{ ok: true, status: ManagedDaemonStatus } | { ok: false, message: string }> {
  const profileId = 'frpc'
  const parsedCfg = frpcStartConfigSchema.safeParse(rawConfig)
  if (!parsedCfg.success) {
    return { ok: false, message: `FRP 启动配置不合法：${parsedCfg.error.issues[0]?.message ?? '格式错误'}` }
  }
  if (!options.allowedPorts) {
    return { ok: false, message: '安全限制：缺少宿主级托管游戏端口白名单，已拒绝启动 frpc' }
  }

  const assetPaths = resolveManagedAssetPaths(profileId)
  if (!assetPaths) {
    return { ok: false, message: '当前平台暂不支持 FRP 引擎' }
  }
  const verified = await verifyInstalledAsset(profileId)
  if (!verified.ready) {
    return { ok: false, message: verified.error ?? '尚未下载 FRP 引擎，请先下载或导入离线包' }
  }

  const config = loadServerConfig()
  const webServerPort = await pickFreeLoopbackPort()
  const webServerUser = `bsp-${randomBytes(6).toString('hex')}`
  const webServerPassword = randomBytes(24).toString('hex')
  const connectionFingerprint = computeFrpcConnectionFingerprint(parsedCfg.data)

  let tomlContent: string
  try {
    tomlContent = renderFrpcToml(
      parsedCfg.data,
      { port: webServerPort, user: webServerUser, password: webServerPassword },
      { allowedPorts: options.allowedPorts, blockedPorts: options.blockedPorts },
    )
  }
  catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : '生成 frpc 配置失败' }
  }

  await stopEntryUnlocked(profileId)

  const cfgDir = runtimeConfigDir(profileId)
  const cfgPath = runtimeConfigPath(profileId)
  writeFileProtected(cfgPath, tomlContent)
  const startedAt = new Date().toISOString()

  if (config.runtimeMode === 'docker') {
    const containerName = dockerContainerNameForProfile(profileId)
    try {
      const docker = createDockerClient(config.dockerHost)
      const existing = await docker.getContainer(containerName).inspect().catch(() => null)
      if (existing) {
        await stopDockerTunnelContainer(containerName)
      }
      const hostMounts = await resolveDockerDaemonHostBinds(docker, profileId, assetPaths.assetDir, cfgDir)
      // frpc 全程纯用户态 TCP/UDP 转发，零特权（绝不加 NET_ADMIN 与 /dev/net/tun）
      const container = await docker.createContainer({
        name: containerName,
        Image: config.gameDstImage,
        Entrypoint: ['/opt/bsp-frpc/frpc'],
        Cmd: ['-c', '/run/bsp-frpc/runtime.toml'],
        HostConfig: {
          NetworkMode: 'host',
          Binds: hostMounts,
          RestartPolicy: { Name: 'no' },
        },
        Tty: false,
      })
      await container.start()
      const entry: ActiveDaemonEntry = {
        profileId,
        child: null,
        containerId: container.id,
        rpcPort: webServerPort,
        mode: 'no-tun',
        startedAt,
        configPath: cfgPath,
        lastError: null,
        webServerUser,
        webServerPassword,
        connectionFingerprint,
      }
      activeEntries.set(profileId, entry)
      writeFileProtected(pidFilePath(profileId), JSON.stringify({
        profileId,
        containerId: container.id,
        startedAt,
        binaryPath: assetPaths.corePath,
        configPath: cfgPath,
        rpcPort: webServerPort,
        mode: 'no-tun',
        runtimeMode: config.runtimeMode,
        webServerUser,
        webServerPassword,
        connectionFingerprint,
      } satisfies PidLockRecord, null, 2))
      await new Promise(resolve => setTimeout(resolve, 450))
      const inspect = await docker.getContainer(container.id).inspect().catch(() => null)
      if (inspect && !inspect.State?.Running) {
        const tail = await readDockerContainerLogTail(container.id, 10)
        const lastErr = tail[tail.length - 1] ?? `退出码 ${inspect.State?.ExitCode ?? 'unknown'}`
        await stopEntryUnlocked(profileId)
        return { ok: false, message: `frpc 容器启动后立即退出：${lastErr}` }
      }
      return { ok: true, status: await getManagedDaemonStatusUnlocked(profileId) }
    }
    catch (err) {
      clearRuntimeConfigSecrets(profileId)
      return { ok: false, message: `启动 Docker FRP 容器失败：${err instanceof Error ? err.message : String(err)}` }
    }
  }

  const verifyRes = await verifyFrpcConfigDirect(assetPaths.corePath, assetPaths.assetDir, cfgPath)
  if (!verifyRes.ok) {
    clearRuntimeConfigSecrets(profileId)
    return { ok: false, message: verifyRes.message }
  }

  return spawnDirectDaemonProcess({
    profileId,
    corePath: assetPaths.corePath,
    assetDir: assetPaths.assetDir,
    args: ['-c', cfgPath],
    cfgPath,
    rpcPort: webServerPort,
    mode: 'no-tun',
    startedAt,
    runtimeMode: config.runtimeMode,
    webServerUser,
    webServerPassword,
    connectionFingerprint,
  })
}

async function spawnDirectDaemonProcess(input: {
  profileId: ManagedDaemonProfileId
  corePath: string
  assetDir: string
  args: string[]
  cfgPath: string
  rpcPort: number
  mode: 'tun' | 'no-tun'
  startedAt: string
  runtimeMode: string
  webServerUser?: string
  webServerPassword?: string
  connectionFingerprint?: string
}): Promise<{ ok: true, status: ManagedDaemonStatus } | { ok: false, message: string }> {
  const { profileId, corePath, assetDir, args, cfgPath, rpcPort, mode, startedAt, runtimeMode } = input
  const label = daemonLabelOf(profileId)
  const logFile = daemonLogPath(profileId)
  fs.mkdirSync(path.dirname(logFile), { recursive: true })
  rotateDaemonLog(logFile)
  const logFd = fs.openSync(logFile, 'a')

  const child = spawn(corePath, args, {
    cwd: assetDir,
    stdio: ['ignore', logFd, logFd],
    detached: process.platform === 'linux',
    windowsHide: true,
  })

  const entry: ActiveDaemonEntry = {
    profileId,
    child,
    containerId: null,
    rpcPort,
    mode,
    startedAt,
    configPath: cfgPath,
    lastError: null,
    webServerUser: input.webServerUser,
    webServerPassword: input.webServerPassword,
    connectionFingerprint: input.connectionFingerprint,
  }
  activeEntries.set(profileId, entry)

  child.once('close', () => {
    try {
      fs.closeSync(logFd)
    }
    catch {
      // 已关闭
    }
  })
  child.once('error', (err) => {
    entry.lastError = process.platform === 'win32' && isSecuritySoftwareBlockError(err)
      ? `${label}启动失败（疑似被 Windows Defender 或安全软件拦截）：${err.message}`
      : `启动失败：${err.message}`
    if (activeEntries.get(profileId) === entry) {
      activeEntries.delete(profileId)
      removePidLock(profileId)
    }
  })
  child.once('exit', (code, signal) => {
    if (activeEntries.get(profileId) === entry) {
      entry.lastError = formatDaemonExitError(profileId, code, signal, logFile)
      activeEntries.delete(profileId)
      removePidLock(profileId)
    }
  })

  try {
    await new Promise<void>((resolve, reject) => {
      const onSpawn = () => {
        child.off('error', onError)
        resolve()
      }
      const onError = (err: Error) => {
        child.off('spawn', onSpawn)
        reject(err)
      }
      child.once('spawn', onSpawn)
      child.once('error', onError)
    })
  }
  catch (err) {
    activeEntries.delete(profileId)
    clearRuntimeConfigSecrets(profileId)
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      message: process.platform === 'win32' && isSecuritySoftwareBlockError(err)
        ? `启动${label}失败（疑似被 Windows Defender 或安全软件拦截删除，请将 ${assetDir} 加入白名单后重新下载）：${msg}`
        : `启动${label}进程失败：${msg}`,
    }
  }

  writeFileProtected(pidFilePath(profileId), JSON.stringify({
    profileId,
    pid: child.pid,
    startedAt,
    binaryPath: corePath,
    configPath: cfgPath,
    rpcPort,
    mode: entry.mode,
    runtimeMode,
    ...(input.webServerUser ? { webServerUser: input.webServerUser } : {}),
    ...(input.webServerPassword ? { webServerPassword: input.webServerPassword } : {}),
    ...(input.connectionFingerprint ? { connectionFingerprint: input.connectionFingerprint } : {}),
  } satisfies PidLockRecord, null, 2))

  await new Promise(resolve => setTimeout(resolve, 350))
  if (child.exitCode !== null || child.signalCode !== null) {
    activeEntries.delete(profileId)
    removePidLock(profileId)
    clearRuntimeConfigSecrets(profileId)
    return { ok: false, message: entry.lastError ?? `${label}启动后立即退出，请检查网络或配置` }
  }

  return { ok: true, status: await getManagedDaemonStatusUnlocked(profileId) }
}

export async function startManagedDaemon(
  profileId: string,
  rawConfig: unknown,
  options?: StartManagedDaemonOptions,
): Promise<{ ok: true, status: ManagedDaemonStatus } | { ok: false, message: string }> {
  return withProfileLock(profileId, async () => {
    if (profileId === 'easytier') {
      return startEasyTierUnlocked(rawConfig)
    }
    if (profileId === 'frpc') {
      return startFrpcUnlocked(rawConfig, options)
    }
    return { ok: false, message: `暂不支持启动受控守护进程：${profileId}` }
  })
}

/** 不断服热重载（当前仅支持 frpc：verify 预检 → 原子替换 → reload，公共连接参数变化则返回 requiresRestart） */
export async function reloadManagedDaemon(
  profileId: string,
  rawConfig: unknown,
  options: StartManagedDaemonOptions = {},
): Promise<{ ok: true, status: ManagedDaemonStatus } | { ok: false, requiresRestart?: boolean, message: string }> {
  return withProfileLock(profileId, async () => {
    if (profileId !== 'frpc') {
      return { ok: false, message: `暂不支持热重载：${profileId}` }
    }
    const status = await getManagedDaemonStatusUnlocked(profileId)
    const entry = activeEntries.get(profileId)
    if (!status.running || !entry || !entry.webServerUser || !entry.webServerPassword) {
      return { ok: false, message: '穿透引擎未运行或控制凭据缺失，请先启动穿透引擎' }
    }
    const parsedCfg = frpcStartConfigSchema.safeParse(rawConfig)
    if (!parsedCfg.success) {
      return { ok: false, message: `FRP 配置不合法：${parsedCfg.error.issues[0]?.message ?? '格式错误'}` }
    }
    if (!options.allowedPorts) {
      return { ok: false, message: '安全限制：缺少宿主级托管游戏端口白名单，已拒绝热重载 frpc' }
    }
    const nextFingerprint = computeFrpcConnectionFingerprint(parsedCfg.data)
    if (entry.connectionFingerprint && entry.connectionFingerprint !== nextFingerprint) {
      return {
        ok: false,
        requiresRestart: true,
        message: '服务端连接参数已变化，需要重启穿透进程才能生效',
      }
    }
    const assetPaths = resolveManagedAssetPaths(profileId)
    if (!assetPaths) {
      return { ok: false, message: '当前平台暂不支持 FRP 引擎' }
    }

    let tomlContent: string
    try {
      tomlContent = renderFrpcToml(
        parsedCfg.data,
        { port: entry.rpcPort, user: entry.webServerUser, password: entry.webServerPassword },
        { allowedPorts: options.allowedPorts, blockedPorts: options.blockedPorts },
      )
    }
    catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : '生成 frpc 配置失败' }
    }

    const vPath = verifyConfigPath(profileId)
    const rPath = runtimeConfigPath(profileId)
    writeFileProtected(vPath, tomlContent)

    const previousToml = fs.existsSync(rPath) ? fs.readFileSync(rPath, 'utf8') : null

    try {
      if (entry.containerId) {
        const verifyRes = await execInDockerContainer(entry.containerId, ['/opt/bsp-frpc/frpc', 'verify', '-c', '/run/bsp-frpc/verify.toml'])
        if (verifyRes.exitCode !== 0) {
          fs.rmSync(vPath, { force: true })
          return { ok: false, message: `frpc 配置预检未通过：${redactSensitiveText(verifyRes.output.trim()).text.slice(0, 240)}` }
        }
        fs.renameSync(vPath, rPath)
        const reloadRes = await execInDockerContainer(entry.containerId, ['/opt/bsp-frpc/frpc', 'reload', '-c', '/run/bsp-frpc/runtime.toml'])
        if (reloadRes.exitCode !== 0) {
          if (previousToml !== null) writeFileProtected(rPath, previousToml)
          return { ok: false, message: `frpc 热重载失败：${redactSensitiveText(reloadRes.output.trim()).text.slice(0, 240)}` }
        }
      }
      else {
        const verifyRes = await verifyFrpcConfigDirect(assetPaths.corePath, assetPaths.assetDir, vPath)
        if (!verifyRes.ok) {
          fs.rmSync(vPath, { force: true })
          return { ok: false, message: verifyRes.message }
        }
        fs.renameSync(vPath, rPath)
        try {
          await execFileAsync(assetPaths.corePath, ['reload', '-c', rPath], {
            cwd: assetPaths.assetDir,
            windowsHide: true,
            timeout: 8_000,
          })
        }
        catch (err) {
          if (previousToml !== null) writeFileProtected(rPath, previousToml)
          const execErr = err as { stderr?: string, stdout?: string, message?: string }
          const detail = redactSensitiveText(String(execErr.stderr || execErr.stdout || execErr.message || 'reload 失败').trim()).text.slice(0, 240)
          return { ok: false, message: `frpc 热重载失败：${detail}` }
        }
      }
      return { ok: true, status: await getManagedDaemonStatusUnlocked(profileId) }
    }
    catch (err) {
      fs.rmSync(vPath, { force: true })
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })
}

export async function stopManagedDaemon(profileId: string): Promise<{ ok: true, status: ManagedDaemonStatus }> {
  return withProfileLock(profileId, async () => {
    await stopEntryUnlocked(profileId)
    return { ok: true, status: await getManagedDaemonStatusUnlocked(profileId) }
  })
}

/** 管理员主动停用或卸载官方受控插件时，全模式（含 Docker）立即停止对应守护进程并清理敏感 TOML */
export async function stopManagedDaemonForPlugin(pluginId: string): Promise<void> {
  const profileId = OFFICIAL_PLUGIN_DAEMON_PROFILE[pluginId]
  if (!profileId) return
  await stopManagedDaemon(profileId)
}

async function getManagedDaemonStatusUnlocked(profileId: string): Promise<ManagedDaemonStatus> {
  const runtimeMode = loadServerConfig().runtimeMode
  const tunAvailable = detectTunAvailability(runtimeMode)
  let entry = activeEntries.get(profileId)

  if (!entry && runtimeMode === 'docker') {
    const lock = readPidLock(profileId)
    if (lock?.containerId) {
      try {
        const info = await createDockerClient(loadServerConfig().dockerHost).getContainer(lock.containerId).inspect()
        if (info.State?.Running) {
          entry = {
            profileId,
            child: null,
            containerId: lock.containerId,
            rpcPort: lock.rpcPort,
            mode: lock.mode,
            startedAt: lock.startedAt,
            configPath: lock.configPath,
            lastError: null,
            webServerUser: lock.webServerUser,
            webServerPassword: lock.webServerPassword,
            connectionFingerprint: lock.connectionFingerprint,
          }
          activeEntries.set(profileId, entry)
        }
      }
      catch {
        removePidLock(profileId)
      }
    }
  }

  return buildStatusObject(profileId, entry, tunAvailable)
}

export async function getManagedDaemonStatus(profileId: string): Promise<ManagedDaemonStatus> {
  return getManagedDaemonStatusUnlocked(profileId)
}

async function queryFrpcStatusUnlocked(entry: ActiveDaemonEntry): Promise<{ ok: true, data: unknown } | { ok: false, message: string }> {
  if (!entry.webServerUser || !entry.webServerPassword) {
    return { ok: false, message: 'frpc 本地控制凭据缺失，请重启穿透引擎' }
  }
  if (entry.containerId) {
    const inlineScript = [
      'let s="";',
      'process.stdin.on("data",d=>s+=d);',
      'process.stdin.on("end",async()=>{',
      'const c=JSON.parse(s);',
      'const auth="Basic "+Buffer.from(c.user+":"+c.password).toString("base64");',
      'const r=await fetch("http://127.0.0.1:"+c.port+"/api/status",{headers:{Authorization:auth},signal:AbortSignal.timeout(3000)});',
      'if(!r.ok){console.error("HTTP "+r.status);process.exit(1);}',
      'process.stdout.write(await r.text());',
      '});',
    ].join('')
    const execRes = await execInDockerContainer(
      entry.containerId,
      ['node', '-e', inlineScript],
      {
        stdinPayload: JSON.stringify({
          port: entry.rpcPort,
          user: entry.webServerUser,
          password: entry.webServerPassword,
        }),
        timeoutMs: 6_000,
      },
    )
    if (execRes.exitCode !== 0) {
      return { ok: false, message: `查询 frpc 状态失败：${redactSensitiveText(execRes.output.trim()).text.slice(0, 180)}` }
    }
    const statusJson = extractJsonFromText(execRes.output)
    const recentLogLines = await readDockerContainerLogTail(entry.containerId, 25)
    return { ok: true, data: { status: statusJson, recentLogLines } }
  }

  const authHeader = `Basic ${Buffer.from(`${entry.webServerUser}:${entry.webServerPassword}`).toString('base64')}`
  const response = await fetch(`http://127.0.0.1:${entry.rpcPort}/api/status`, {
    headers: { Authorization: authHeader },
    signal: AbortSignal.timeout(3_000),
  })
  if (!response.ok) {
    return { ok: false, message: `查询 frpc 状态失败（HTTP ${response.status}）` }
  }
  const statusJson = await response.json() as unknown
  return { ok: true, data: { status: statusJson, recentLogLines: readRecentDaemonLogLines('frpc', 25) } }
}

/** 泛型只读状态查询（按 profile 白名单限制，严禁透传任意参数） */
export async function queryManagedDaemon(
  profileId: string,
  subcommand: string,
): Promise<{ ok: true, data: unknown } | { ok: false, message: string }> {
  if (profileId === 'easytier') {
    return queryEasyTierCli(profileId, subcommand as EasyTierCliSubcommand)
  }
  if (profileId === 'frpc') {
    if (!ALLOWED_FRPC_SUBCOMMANDS.has(subcommand as FrpcCliSubcommand)) {
      return { ok: false, message: `不允许的查询子命令：${String(subcommand)}` }
    }
    const status = await getManagedDaemonStatusUnlocked(profileId)
    if (!status.running) {
      return { ok: false, message: '穿透引擎未运行' }
    }
    const entry = activeEntries.get(profileId)
    if (!entry) {
      return { ok: false, message: '穿透引擎运行态缺失' }
    }
    try {
      return await queryFrpcStatusUnlocked(entry)
    }
    catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }
  return { ok: false, message: `不支持查询受控守护进程：${profileId}` }
}

/** 仅允许白名单只读子命令（node / peer / route），严禁透传任意参数 */
export async function queryEasyTierCli(
  profileId: string,
  subcommand: EasyTierCliSubcommand,
): Promise<{ ok: true, data: unknown } | { ok: false, message: string }> {
  if (profileId !== 'easytier') {
    return { ok: false, message: '仅支持查询 easytier 状态' }
  }
  if (!ALLOWED_EASYTIER_SUBCOMMANDS.has(subcommand)) {
    return { ok: false, message: `不允许的查询子命令：${String(subcommand)}` }
  }
  const status = await getManagedDaemonStatusUnlocked(profileId)
  if (!status.running || !status.rpcPort) {
    return { ok: false, message: '组网引擎未运行' }
  }
  const entry = activeEntries.get(profileId)
  const assetPaths = resolveManagedAssetPaths(profileId)
  if (!assetPaths || !entry) {
    return { ok: false, message: '组网引擎资产或运行态缺失' }
  }

  const args = ['--rpc-portal', `127.0.0.1:${status.rpcPort}`, '-o', 'json', subcommand]
  try {
    if (entry.containerId) {
      const execRes = await execInDockerContainer(entry.containerId, ['/opt/bsp-easytier/easytier-cli', ...args], { timeoutMs: 5_000 })
      return { ok: true, data: extractJsonFromText(execRes.output) }
    }
    const { stdout } = await execFileAsync(assetPaths.cliPath, args, {
      cwd: assetPaths.assetDir,
      windowsHide: true,
      timeout: 5_000,
    })
    return { ok: true, data: extractJsonFromText(stdout) }
  }
  catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

/** 面板关闭时停止全部直管守护进程（Docker 兄弟容器保留不断网，符合重启不断连约定） */
export async function shutdownAllManagedDaemons(): Promise<void> {
  const runtimeMode = loadServerConfig().runtimeMode
  if (runtimeMode === 'docker') {
    activeEntries.clear()
    return
  }
  const profileIds = [...activeEntries.keys()]
  await Promise.all(profileIds.map(id => stopManagedDaemon(id)))
}

export async function reconcileManagedDaemonsOnBoot(): Promise<void> {
  const runtimeMode = loadServerConfig().runtimeMode
  const activeProfileIds = Object.values(MANAGED_DAEMON_PROFILES)
    .filter(profile => profile.status === 'active')
    .map(profile => profile.id)
  if (runtimeMode === 'docker') {
    await Promise.all(activeProfileIds.map(id => getManagedDaemonStatusUnlocked(id)))
    return
  }
  await Promise.all(activeProfileIds.map(id => reconcileOrphanDaemon(id)))
}
