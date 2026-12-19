import fs from 'node:fs'
import process from 'node:process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { getCachedDockerStatus, resolveDockerStatus } from '../docker'
import { ensureEmbeddedSteamcmdReady } from '../container/embedded-steamcmd-sync'
import { isSteamcmdImagePresent } from '../container/steamcmd-runner'
import { isPanelManagedProcessRuntimeMode, loadServerConfig, type ServerConfig } from '../../shared/config'

const execFileAsync = promisify(execFile)
const RUNTIME_STATUS_CACHE_MS = 30_000
const RUNTIME_PROBE_TIMEOUT_MS = 5_000

export type RuntimeMode = ServerConfig['runtimeMode']
export type RuntimeStatus = 'running' | 'stopped'
export type UpdateQueryReadiness = { ready: true } | { ready: false, message: string }

let nativeStatusCache: { value: RuntimeStatus, expiresAt: number } | undefined
let nativeStatusInFlight: Promise<RuntimeStatus> | undefined

async function probeNativeRuntimeStatus(): Promise<RuntimeStatus> {
  if (process.platform !== 'linux') {
    return 'stopped'
  }
  try {
    await execFileAsync('systemctl', ['--user', 'show-environment'], {
      timeout: RUNTIME_PROBE_TIMEOUT_MS,
      windowsHide: true,
    })
    return 'running'
  }
  catch {
    return 'stopped'
  }
}

function writeNativeStatusCache(value: RuntimeStatus) {
  nativeStatusCache = {
    value,
    expiresAt: Date.now() + RUNTIME_STATUS_CACHE_MS,
  }
}

function scheduleNativeStatusRefresh(force = false) {
  if (!force && nativeStatusCache && nativeStatusCache.expiresAt > Date.now()) {
    return
  }
  if (nativeStatusInFlight) {
    return
  }
  nativeStatusInFlight = probeNativeRuntimeStatus()
    .then((value) => {
      writeNativeStatusCache(value)
      return value
    })
    .finally(() => {
      nativeStatusInFlight = undefined
    })
}

export function getRuntimeMode(): RuntimeMode {
  return loadServerConfig().runtimeMode
}

export async function resolveRuntimeStatus(force = false): Promise<RuntimeStatus> {
  const mode = getRuntimeMode()
  if (isPanelManagedProcessRuntimeMode(mode)) {
    return process.platform === 'linux' || process.platform === 'win32' || process.platform === 'darwin'
      ? 'running'
      : 'stopped'
  }
  if (mode === 'docker') {
    return resolveDockerStatus(force)
  }
  if (!force && nativeStatusCache && nativeStatusCache.expiresAt > Date.now()) {
    return nativeStatusCache.value
  }
  if (!nativeStatusInFlight) {
    scheduleNativeStatusRefresh(true)
  }
  return nativeStatusInFlight!
}

/**
 * SteamCMD 版本查询只需要容器运行时可用（Docker）；其余模式由直接进程 runner
 * 检查并准备 SteamCMD。不能把 native 的 systemd user 探测结果当作版本查询前提。
 */
export async function resolveUpdateQueryReadiness(): Promise<UpdateQueryReadiness> {
  if (getRuntimeMode() !== 'docker') {
    return { ready: true }
  }
  if (await resolveDockerStatus() !== 'running') {
    return { ready: false, message: 'Docker 运行时未就绪，无法查询 Steam 版本' }
  }
  return { ready: true }
}

export function getCachedRuntimeStatus(): RuntimeStatus {
  const mode = getRuntimeMode()
  if (isPanelManagedProcessRuntimeMode(mode)) {
    return 'running'
  }
  if (mode === 'docker') {
    return getCachedDockerStatus()
  }
  scheduleNativeStatusRefresh()
  return nativeStatusCache?.value ?? 'stopped'
}

export async function isSteamcmdRuntimeReady(): Promise<boolean> {
  const config = loadServerConfig()
  if (config.runtimeMode === 'docker') {
    return isSteamcmdImagePresent()
  }
  if (config.runtimeMode === 'embedded') {
    return (await ensureEmbeddedSteamcmdReady()).ok
  }
  try {
    if (config.runtimeMode === 'desktop' && process.platform === 'win32') {
      return fs.existsSync(config.nativeSteamcmdPath) && fs.statSync(config.nativeSteamcmdPath).isFile()
    }
    fs.accessSync(config.nativeSteamcmdPath, fs.constants.X_OK)
    return true
  }
  catch {
    return false
  }
}

export function startRuntimeStatusRefreshLoop() {
  if (getRuntimeMode() !== 'native') {
    return
  }
  scheduleNativeStatusRefresh(true)
  const timer = setInterval(() => scheduleNativeStatusRefresh(true), RUNTIME_STATUS_CACHE_MS)
  if (typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') {
    timer.unref()
  }
}
