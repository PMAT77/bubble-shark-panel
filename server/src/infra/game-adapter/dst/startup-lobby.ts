import fs from 'node:fs'
import type { ContainerRef, ContainerRuntime } from '../../container/types'

export type StartupLobbyRegistrationState = 'retrying' | 'registered' | 'idle'

const DEFAULT_LOBBY_LOG_TAIL = 1000
const FALLBACK_LOG_MAX_BYTES = 256 * 1024
const GEO_DNS_REGISTERED = /^Server registered via geo DNS in [\w-]+$/
const LOBBY_ROWID_ERROR = '[Error] Master Server Broadcast Error: E_ROWID_EXIST'

function parseLobbyLines(lines: Iterable<string>): { state: StartupLobbyRegistrationState, seen: boolean } {
  let failures = 0
  let registered = false
  for (const raw of lines) {
    const message = raw.replace(/^\[\d+:\d{2}:\d{2}\]:\s*/, '').trim()
    if (GEO_DNS_REGISTERED.test(message)) {
      failures = 0
      registered = true
    }
    else if (message === LOBBY_ROWID_ERROR) {
      failures += 1
    }
  }
  if (failures >= 2) return { state: 'retrying', seen: true }
  if (registered) return { state: 'registered', seen: true }
  return { state: 'idle', seen: false }
}

function readFallbackLogTail(filePath: string, sinceMs: number): string[] | null {
  let fd: number | undefined
  try {
    const stat = fs.statSync(filePath)
    if (Number.isFinite(sinceMs) && stat.mtimeMs < sinceMs) return null
    if (stat.size === 0) return []
    const start = stat.size > FALLBACK_LOG_MAX_BYTES ? stat.size - FALLBACK_LOG_MAX_BYTES : 0
    fd = fs.openSync(filePath, 'r')
    const buffer = Buffer.allocUnsafe(stat.size - start)
    const read = fs.readSync(fd, buffer, 0, buffer.length, start)
    return buffer.subarray(0, read).toString('utf8').split(/\r?\n/)
  }
  catch {
    return null
  }
  finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

export async function readStartupLobbyRegistration(
  runtime: Pick<ContainerRuntime, 'logs'>,
  ref: ContainerRef,
  startedAt: string,
  fallbackLogPath?: string,
): Promise<StartupLobbyRegistrationState | null> {
  const sinceMs = Date.parse(startedAt)
  const since = Math.floor(sinceMs / 1000)
  if (!Number.isFinite(since)) return null

  const lines: string[] = []
  let runtimeReadOk = false
  try {
    // Runtime logs belong to the inspected primary. Native rotates the log at each launch.
    for await (const { text } of runtime.logs(ref, { since, tail: DEFAULT_LOBBY_LOG_TAIL })) {
      lines.push(text)
    }
    runtimeReadOk = true
  }
  catch {
    runtimeReadOk = false
  }

  const parsed = runtimeReadOk ? parseLobbyLines(lines) : { state: 'idle' as const, seen: false }
  if (parsed.seen) return parsed.state

  if (fallbackLogPath) {
    const fallbackLines = readFallbackLogTail(fallbackLogPath, sinceMs)
    if (fallbackLines !== null) {
      return parseLobbyLines(fallbackLines).state
    }
  }

  return runtimeReadOk ? 'idle' : null
}
