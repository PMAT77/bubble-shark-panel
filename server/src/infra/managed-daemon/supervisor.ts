import { execFile, execFileSync, type ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { promisify } from 'node:util'
import { loadServerConfig } from '../../shared/config'
import { redactSensitiveText } from '../../shared/security/redactor'
import { decodeDockerMultiplexLogChunk } from '../container/docker-log'
import { createDockerClient } from '../docker-connect'
import { resolveManagedAssetPaths, resolveNetworkToolsRoot, verifyInstalledAsset } from './asset-manager'
import {
  easyTierStartConfigSchema,
  type EasyTierStartConfig,
  renderEasyTierToml,
} from './profiles'

const execFileAsync = promisify(execFile)

export type EasyTierCliSubcommand = 'node' | 'peer' | 'route'

const ALLOWED_CLI_SUBCOMMANDS = new Set<EasyTierCliSubcommand>(['node', 'peer', 'route'])
const DOCKER_CONTAINER_NAME = 'bsp-tunnel-easytier'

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

function pidFilePath(profileId: string): string {
  return path.join(resolveNetworkToolsRoot(), `${profileId}.pid.json`)
}

function daemonLogPath(profileId: string): string {
  return path.join(resolveNetworkToolsRoot(), `${profileId}.log`)
}

function runtimeConfigPath(profileId: string): string {
  return path.join(resolveNetworkToolsRoot(), `${profileId}.runtime.toml`)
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
  try {
    fs.rmSync(runtimeConfigPath(profileId), { force: true })
  }
  catch {
    // 忽略清理异常
  }
}

function pickFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('无法分配本地 RPC 端口')))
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
    // 安装版/便携版默认非管理员运行，无法静默加载 Wintun，用户仍可在高级设置尝试提权 TUN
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

function formatDaemonExitError(code: number | null, signal: NodeJS.Signals | null, logFile: string): string | null {
  if (signal) {
    return `组网引擎被信号 ${signal} 终止`
  }
  if (code === 0) {
    return null
  }
  if (process.platform === 'win32' && code === 3221225781) {
    return '组网引擎缺少运行依赖 DLL（退出码 3221225781 / 0xC0000135），请重新下载或导入 EasyTier 引擎'
  }
  const detail = readLastDaemonLogLine(logFile)
  return detail
    ? `组网引擎异常退出（退出码 ${code ?? 'unknown'}）：${detail}`
    : `组网引擎异常退出（退出码 ${code ?? 'unknown'}）`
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

async function readDockerContainerStream(stream: NodeJS.ReadableStream): Promise<string> {
  const parts: string[] = []
  let carry: Buffer = Buffer.alloc(0)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('容器 RPC 查询超时'))
    }, 5_000)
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

function extractJsonFromText(raw: string): unknown {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('CLI 返回为空')
  }
  const startIdx = Math.min(
    ...[trimmed.indexOf('{'), trimmed.indexOf('[')].filter(idx => idx >= 0),
  )
  if (!Number.isFinite(startIdx)) {
    throw new Error(`CLI 返回非 JSON 内容：${redactSensitiveText(trimmed.slice(0, 120)).text}`)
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
    await stopDockerTunnelContainer(DOCKER_CONTAINER_NAME)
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

export async function startManagedDaemon(
  profileId: string,
  rawConfig: unknown,
): Promise<{ ok: true, status: ManagedDaemonStatus } | { ok: false, message: string }> {
  return withProfileLock(profileId, async () => {
    if (profileId !== 'easytier') {
      return { ok: false, message: `暂不支持启动受控守护进程：${profileId}` }
    }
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

    const cfgPath = runtimeConfigPath(profileId)
    writeFileProtected(cfgPath, tomlContent)
    const startedAt = new Date().toISOString()

    if (config.runtimeMode === 'docker') {
      try {
        const docker = createDockerClient(config.dockerHost)
        const existing = await docker.getContainer(DOCKER_CONTAINER_NAME).inspect().catch(() => null)
        if (existing) {
          await stopDockerTunnelContainer(DOCKER_CONTAINER_NAME)
        }
        const hostMounts = [
          `${assetPaths.assetDir}:/opt/bsp-easytier:ro`,
          `${cfgPath}:/run/bsp-easytier.toml:ro`,
        ]
        const canTun = !effectiveNoTun && fs.existsSync('/dev/net/tun')
        const container = await docker.createContainer({
          name: DOCKER_CONTAINER_NAME,
          Image: config.gameDstImage,
          Entrypoint: ['/opt/bsp-easytier/easytier-core'],
          Cmd: ['-c', '/run/bsp-easytier.toml', '-r', `127.0.0.1:${rpcPort}`],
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

    const logFile = daemonLogPath(profileId)
    fs.mkdirSync(path.dirname(logFile), { recursive: true })
    rotateDaemonLog(logFile)
    const logFd = fs.openSync(logFile, 'a')

    // 密钥仅在 0600 TOML 文件中，进程参数只传配置文件路径与本地回环 RPC 端口
    const child = spawn(assetPaths.corePath, ['-c', cfgPath, '-r', `127.0.0.1:${rpcPort}`], {
      cwd: assetPaths.assetDir,
      stdio: ['ignore', logFd, logFd],
      detached: process.platform === 'linux',
      windowsHide: true,
    })

    const entry: ActiveDaemonEntry = {
      profileId,
      child,
      containerId: null,
      rpcPort,
      mode: effectiveNoTun ? 'no-tun' : 'tun',
      startedAt,
      configPath: cfgPath,
      lastError: null,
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
      entry.lastError = `启动失败：${err.message}`
      if (activeEntries.get(profileId) === entry) {
        activeEntries.delete(profileId)
        removePidLock(profileId)
      }
    })
    child.once('exit', (code, signal) => {
      if (activeEntries.get(profileId) === entry) {
        entry.lastError = formatDaemonExitError(code, signal, logFile)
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
      return { ok: false, message: `启动 EasyTier 进程失败：${err instanceof Error ? err.message : String(err)}` }
    }

    writeFileProtected(pidFilePath(profileId), JSON.stringify({
      profileId,
      pid: child.pid,
      startedAt,
      binaryPath: assetPaths.corePath,
      configPath: cfgPath,
      rpcPort,
      mode: entry.mode,
      runtimeMode: config.runtimeMode,
    } satisfies PidLockRecord, null, 2))

    // 短暂等待确认未在配置校验期立即崩溃
    await new Promise(resolve => setTimeout(resolve, 350))
    if (child.exitCode !== null || child.signalCode !== null) {
      activeEntries.delete(profileId)
      removePidLock(profileId)
      clearRuntimeConfigSecrets(profileId)
      return { ok: false, message: entry.lastError ?? 'EasyTier 启动后立即退出，请检查网络或配置' }
    }

    return { ok: true, status: await getManagedDaemonStatusUnlocked(profileId) }
  })
}

export async function stopManagedDaemon(profileId: string): Promise<{ ok: true, status: ManagedDaemonStatus }> {
  return withProfileLock(profileId, async () => {
    await stopEntryUnlocked(profileId)
    return { ok: true, status: await getManagedDaemonStatusUnlocked(profileId) }
  })
}

async function getManagedDaemonStatusUnlocked(profileId: string): Promise<ManagedDaemonStatus> {
  const runtimeMode = loadServerConfig().runtimeMode
  const tunAvailable = detectTunAvailability(runtimeMode)
  let entry = activeEntries.get(profileId)

  // Docker 模式下若面板重启，尝试纳管仍在运行的独立兄弟容器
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
          }
          activeEntries.set(profileId, entry)
        }
      }
      catch {
        removePidLock(profileId)
      }
    }
  }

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
  }
}

export async function getManagedDaemonStatus(profileId: string): Promise<ManagedDaemonStatus> {
  return getManagedDaemonStatusUnlocked(profileId)
}

/** 仅允许白名单只读子命令（node / peer / route），严禁透传任意参数 */
export async function queryEasyTierCli(
  profileId: string,
  subcommand: EasyTierCliSubcommand,
): Promise<{ ok: true, data: unknown } | { ok: false, message: string }> {
  if (profileId !== 'easytier') {
    return { ok: false, message: '仅支持查询 easytier 状态' }
  }
  if (!ALLOWED_CLI_SUBCOMMANDS.has(subcommand)) {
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
      const docker = createDockerClient(loadServerConfig().dockerHost)
      const container = docker.getContainer(entry.containerId)
      const exec = await container.exec({
        Cmd: ['/opt/bsp-easytier/easytier-cli', ...args],
        AttachStdout: true,
        AttachStderr: true,
      })
      const stream = await exec.start({ hijack: true, stdin: false })
      const output = await readDockerContainerStream(stream)
      return { ok: true, data: extractJsonFromText(output) }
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
  if (runtimeMode === 'docker') {
    await getManagedDaemonStatusUnlocked('easytier')
    return
  }
  await reconcileOrphanDaemon('easytier')
}
