import os from 'node:os'
import pidusage from 'pidusage'
import { execPowerShellAsync } from '../../infra/powershell'

export interface ProcessMetricsSample {
  cpuUsageRate: number
  memoryMb: number
  /** Process elapsed time in seconds (from pidusage or Get-Process). */
  elapsedSeconds: number
}

const CACHE_TTL_MS = 2000
const POWERSHELL_METRICS_TIMEOUT_MS = 2500
const cache = new Map<number, { data: ProcessMetricsSample, expiresAt: number }>()
const prevWinCpuSamples = new Map<number, { cpuSeconds: number, atMs: number }>()
let useWinPowerShellFallback = false

function clampPercent(value: number) {
  return Math.max(0, Number.isFinite(value) ? value : 0)
}

function toMemoryMb(bytes: number) {
  return Math.max(0, Math.round(bytes / 1024 / 1024))
}

function parseStartTimeMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) {
    return null
  }
  const msMatch = /\/Date\((\d+)\)\//.exec(raw)
  if (msMatch) {
    const parsed = Number(msMatch[1])
    return Number.isFinite(parsed) ? parsed : null
  }
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : null
}

/** 解析 Get-Process JSON 输出并按前一次采样差值计算 CPU 占比（Win11 24H2 缺失 wmic 兜底）。 */
export function parsePowerShellProcessMetrics(
  pid: number,
  rawJson: string | null,
  nowMs = Date.now(),
  cpuCount = Math.max(1, os.cpus().length),
  cpuHistory: Map<number, { cpuSeconds: number, atMs: number }> = prevWinCpuSamples,
): ProcessMetricsSample | null {
  if (!rawJson) {
    return null
  }
  try {
    const parsed = JSON.parse(rawJson) as {
      WorkingSet64?: unknown
      CPU?: unknown
      StartTime?: unknown
    } | null
    if (!parsed || typeof parsed !== 'object') {
      return null
    }
    const workingSet = typeof parsed.WorkingSet64 === 'number' ? parsed.WorkingSet64 : Number(parsed.WorkingSet64)
    if (!Number.isFinite(workingSet) || workingSet < 0) {
      return null
    }
    const cpuSeconds = typeof parsed.CPU === 'number' ? parsed.CPU : Number(parsed.CPU)
    let cpuUsageRate = 0
    if (Number.isFinite(cpuSeconds) && cpuSeconds >= 0) {
      const prev = cpuHistory.get(pid)
      if (prev && nowMs > prev.atMs && cpuSeconds >= prev.cpuSeconds) {
        const deltaCpuSec = cpuSeconds - prev.cpuSeconds
        const deltaWallSec = (nowMs - prev.atMs) / 1000
        const normalized = (deltaCpuSec / (deltaWallSec * Math.max(1, cpuCount))) * 100
        cpuUsageRate = Number(clampPercent(normalized).toFixed(2))
      }
      cpuHistory.set(pid, { cpuSeconds, atMs: nowMs })
    }
    const startTimeMs = parseStartTimeMs(parsed.StartTime)
    const elapsedSeconds = startTimeMs !== null ? Math.max(0, Math.floor((nowMs - startTimeMs) / 1000)) : 0
    return {
      cpuUsageRate,
      memoryMb: toMemoryMb(workingSet),
      elapsedSeconds,
    }
  }
  catch {
    return null
  }
}

export interface ProcessMetricsDeps {
  platform?: NodeJS.Platform
  samplePidusage?: (pid: number) => Promise<{ cpu: number, memory: number, elapsed: number } | null>
  execPowerShell?: (command: string, timeoutMs?: number) => Promise<string | null>
  now?: () => number
  cpuCount?: number
  bypassFallbackMemory?: boolean
}

async function sampleWithPowerShell(
  pid: number,
  execPs: (command: string, timeoutMs?: number) => Promise<string | null>,
  nowMs: number,
  cpuCount?: number,
): Promise<ProcessMetricsSample | null> {
  const command = `Get-Process -Id ${pid} -ErrorAction SilentlyContinue | Select-Object WorkingSet64,CPU,StartTime | ConvertTo-Json -Compress`
  const raw = await execPs(command, POWERSHELL_METRICS_TIMEOUT_MS)
  return parsePowerShellProcessMetrics(pid, raw, nowMs, cpuCount)
}

export async function sampleProcessMetricsWithDeps(
  pid: number,
  deps: ProcessMetricsDeps = {},
): Promise<ProcessMetricsSample | null> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null
  }
  const platform = deps.platform ?? process.platform
  const nowFn = deps.now ?? Date.now
  const now = nowFn()
  if (!deps.bypassFallbackMemory) {
    const cached = cache.get(pid)
    if (cached && cached.expiresAt > now) {
      return cached.data
    }
  }

  const runPidusage = deps.samplePidusage ?? (async (targetPid: number) => {
    const raw = await pidusage(targetPid)
    return typeof raw === 'object' && raw !== null && 'cpu' in raw
      ? raw as { cpu: number, memory: number, elapsed: number }
      : null
  })
  const runPs = deps.execPowerShell ?? execPowerShellAsync

  if (!(platform === 'win32' && useWinPowerShellFallback && !deps.bypassFallbackMemory)) {
    try {
      const stats = await runPidusage(pid)
      if (stats) {
        const data: ProcessMetricsSample = {
          cpuUsageRate: Number(clampPercent(stats.cpu).toFixed(2)),
          memoryMb: toMemoryMb(stats.memory),
          elapsedSeconds: Math.max(0, Math.floor(stats.elapsed / 1000)),
        }
        if (!deps.bypassFallbackMemory) {
          cache.set(pid, { data, expiresAt: now + CACHE_TTL_MS })
        }
        return data
      }
    }
    catch {
      if (platform !== 'win32') {
        cache.delete(pid)
        return null
      }
      // Win11 24H2 移除 wmic.exe 后 pidusage 会失败：自动降级到 Get-Process
      const fallback = await sampleWithPowerShell(pid, runPs, now, deps.cpuCount)
      if (fallback) {
        if (!deps.bypassFallbackMemory) {
          useWinPowerShellFallback = true
          cache.set(pid, { data: fallback, expiresAt: now + CACHE_TTL_MS })
        }
        return fallback
      }
      if (!deps.bypassFallbackMemory) {
        cache.delete(pid)
      }
      prevWinCpuSamples.delete(pid)
      return null
    }
  }

  if (platform === 'win32') {
    const fallback = await sampleWithPowerShell(pid, runPs, now, deps.cpuCount)
    if (fallback) {
      if (!deps.bypassFallbackMemory) {
        cache.set(pid, { data: fallback, expiresAt: now + CACHE_TTL_MS })
      }
      return fallback
    }
  }

  if (!deps.bypassFallbackMemory) {
    cache.delete(pid)
  }
  prevWinCpuSamples.delete(pid)
  return null
}

/**
 * Sample CPU / RSS for a single process PID. Returns null if the process is gone or unreadable.
 */
export async function sampleProcessMetrics(pid: number): Promise<ProcessMetricsSample | null> {
  return sampleProcessMetricsWithDeps(pid)
}

/** Resolve process start time as ISO string from elapsed seconds. */
export function processStartIsoFromElapsed(elapsedSeconds: number): string {
  const startedMs = Date.now() - Math.max(0, elapsedSeconds) * 1000
  return new Date(startedMs).toISOString()
}

export function computeUptimeSeconds(runtimeStartedAt: string | null | undefined, elapsedSeconds?: number | null): number | null {
  if (runtimeStartedAt?.trim()) {
    const started = Date.parse(runtimeStartedAt)
    if (Number.isFinite(started)) {
      return Math.max(0, Math.floor((Date.now() - started) / 1000))
    }
  }
  if (typeof elapsedSeconds === 'number' && Number.isFinite(elapsedSeconds)) {
    return Math.max(0, Math.floor(elapsedSeconds))
  }
  return null
}
