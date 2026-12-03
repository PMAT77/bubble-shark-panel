import { execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

function getArgValue(name: string): string | undefined {
  const full = `--${name}=`
  const matched = process.argv.find(item => item.startsWith(full))
  return matched?.slice(full.length)
}

function parsePort(value: string | undefined): number | undefined {
  if (!value) {
    return undefined
  }
  const parsed = Number.parseInt(value, 10)
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    return undefined
  }
  return parsed
}

function readServerPortFromEnv(mode: string): number | undefined {
  const envFile = path.resolve(process.cwd(), `server/.env.${mode}`)
  if (!fs.existsSync(envFile)) {
    return undefined
  }
  const content = fs.readFileSync(envFile, 'utf8')
  const line = content
    .split('\n')
    .map(item => item.trim())
    .find(item => item.startsWith('SERVER_PORT='))
  const value = line?.split('=')[1]?.trim()
  return parsePort(value)
}

function getPort(): number {
  const mode = getArgValue('mode') ?? process.env.NODE_ENV ?? 'development'
  const argPort = parsePort(getArgValue('port'))
  if (argPort) {
    return argPort
  }
  const envPort = parsePort(process.env.SERVER_PORT)
  if (envPort) {
    return envPort
  }
  const filePort = readServerPortFromEnv(mode)
  if (filePort) {
    return filePort
  }
  return 8888
}

function filterSelfPids(pids: number[]): number[] {
  const excluded = new Set([process.pid, process.ppid])
  return [...new Set(pids)].filter(pid => Number.isInteger(pid) && pid > 0 && !excluded.has(pid))
}

function getWindowsPidsByPort(port: number): number[] {
  const output = execSync(`netstat -ano | findstr :${port}`, {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const rows = output
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .filter(line => line.includes('LISTENING'))

  const pids = rows
    .map((line) => {
      const cols = line.split(/\s+/)
      const pid = Number.parseInt(cols[cols.length - 1] ?? '', 10)
      return Number.isInteger(pid) ? pid : undefined
    })
    .filter((pid): pid is number => pid !== undefined)

  return filterSelfPids(pids)
}

function parseLinuxSsPids(output: string): number[] {
  const pids: number[] = []
  for (const match of output.matchAll(/pid=(\d+)/g)) {
    const pid = Number.parseInt(match[1] ?? '', 10)
    if (Number.isInteger(pid)) {
      pids.push(pid)
    }
  }
  return filterSelfPids(pids)
}

function getLinuxPidsByPort(port: number): number[] {
  try {
    const ssOutput = execSync(`ss -tlnp sport = :${port}`, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const ssPids = parseLinuxSsPids(ssOutput)
    if (ssPids.length > 0) {
      return ssPids
    }
  }
  catch {
    // 回退 lsof
  }

  try {
    const lsofOutput = execSync(`lsof -tiTCP:${port} -sTCP:LISTEN`, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const lsofPids = lsofOutput
      .split('\n')
      .map(line => Number.parseInt(line.trim(), 10))
      .filter(pid => Number.isInteger(pid))
    return filterSelfPids(lsofPids)
  }
  catch {
    return []
  }
}

function getPidsByPort(port: number): number[] {
  return process.platform === 'win32'
    ? getWindowsPidsByPort(port)
    : getLinuxPidsByPort(port)
}

function getWindowsWatchPids(): number[] {
  const output = execSync('Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like \'*./server/src/main.ts*\' } | Select-Object -ExpandProperty ProcessId', {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: 'powershell.exe',
  })
  return filterSelfPids(
    output
      .split('\n')
      .map(item => item.trim())
      .filter(Boolean)
      .map(item => Number.parseInt(item, 10)),
  )
}

function parseLinuxPsWatchPids(output: string): number[] {
  const pids: number[] = []
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim()
    if (!line) {
      continue
    }
    const match = /^(\d+)\s+(.+)$/.exec(line)
    if (!match) {
      continue
    }
    const pid = Number.parseInt(match[1] ?? '', 10)
    const args = match[2] ?? ''
    if (args.includes('server/src/main.ts') && !args.includes('server/scripts/stop.ts')) {
      pids.push(pid)
    }
  }
  return filterSelfPids(pids)
}

function getLinuxWatchPids(): number[] {
  const output = execSync('ps -eo pid=,args=', {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  return parseLinuxPsWatchPids(output)
}

function getWatchPids(): number[] {
  return process.platform === 'win32'
    ? getWindowsWatchPids()
    : getLinuxWatchPids()
}

function stopWindowsByPid(pid: number, reason: string) {
  execSync(`taskkill /PID ${pid} /T /F`, {
    stdio: 'pipe',
  })
  console.log(`[server:stop] stopped pid=${pid} (${reason})`)
}

function stopLinuxByPid(pid: number, reason: string) {
  try {
    process.kill(pid, 'SIGTERM')
    console.log(`[server:stop] stopped pid=${pid} (${reason})`)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      console.log(`[server:stop] pid=${pid} already exited`)
      return
    }
    throw error
  }
}

function stopByPid(pid: number, reason: string) {
  if (process.platform === 'win32') {
    stopWindowsByPid(pid, reason)
    return
  }
  stopLinuxByPid(pid, reason)
}

function main() {
  const hasExplicitPort = Boolean(parsePort(getArgValue('port')))
  const port = getPort()
  let listeningPids: number[] = []
  let watchPids: number[] = []

  try {
    listeningPids = getPidsByPort(port)
  }
  catch {
    listeningPids = []
  }

  if (!hasExplicitPort) {
    try {
      watchPids = getWatchPids()
    }
    catch {
      watchPids = []
    }
  }

  const targetPids = [...new Set([...listeningPids, ...watchPids])]

  if (targetPids.length === 0) {
    console.log(`[server:stop] no backend process found (port=${port})`)
    return
  }

  for (const pid of targetPids) {
    try {
      const reason = listeningPids.includes(pid) ? `listen:${port}` : 'watch'
      stopByPid(pid, reason)
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/not found/i.test(message)) {
        console.log(`[server:stop] pid=${pid} already exited`)
      }
      else {
        console.error(`[server:stop] failed to stop pid=${pid}: ${message}`)
      }
    }
  }
}

main()
