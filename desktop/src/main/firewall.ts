import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const BINARY_RELATIVE_CANDIDATES = [
  path.join('bin64', 'dontstarve_dedicated_server_nullrenderer_x64.exe'),
  path.join('bin', 'dontstarve_dedicated_server_nullrenderer.exe'),
]

export function resolveDstFirewallProgramPaths(installPaths: string[]): string[] {
  const result = new Set<string>()
  for (const rawInstallPath of installPaths) {
    const base = rawInstallPath.trim()
    if (!base) continue
    for (const rel of BINARY_RELATIVE_CANDIDATES) {
      const full = path.win32.resolve(base, rel)
      if (fs.existsSync(full)) {
        result.add(full)
      }
    }
  }
  return [...result]
}

function buildRuleName(programPath: string): string {
  const hash = Array.from(programPath.toLowerCase()).reduce((acc, ch) => ((acc * 31 + ch.charCodeAt(0)) >>> 0), 0)
  return `BubbleSharkPanel-DST-${hash.toString(36)}`
}

async function hasFirewallRule(ruleName: string): Promise<boolean> {
  if (process.platform !== 'win32') {
    return true
  }
  try {
    await execFileAsync('netsh.exe', ['advfirewall', 'firewall', 'show', 'rule', `name=${ruleName}`], {
      timeout: 5_000,
    })
    return true
  }
  catch {
    return false
  }
}

export async function checkDstFirewallStatus(installPaths: string[]): Promise<{ allowed: boolean, missingPaths: string[] }> {
  if (process.platform !== 'win32') {
    return { allowed: true, missingPaths: [] }
  }
  const programs = resolveDstFirewallProgramPaths(installPaths)
  if (programs.length === 0) {
    return { allowed: true, missingPaths: [] }
  }
  const missingPaths: string[] = []
  for (const prog of programs) {
    const ok = await hasFirewallRule(buildRuleName(prog))
    if (!ok) {
      missingPaths.push(prog)
    }
  }
  return {
    allowed: missingPaths.length === 0,
    missingPaths,
  }
}

export async function configureDstFirewallWithUac(installPaths: string[]): Promise<{ ok: boolean, cancelled?: boolean, error?: string }> {
  if (process.platform !== 'win32') {
    return { ok: true }
  }
  const programs = resolveDstFirewallProgramPaths(installPaths)
  if (programs.length === 0) {
    return { ok: false, error: '当前尚未检测到已安装的游戏服务端可执行文件' }
  }

  const netshCommands = programs.map((prog) => {
    const ruleName = buildRuleName(prog)
    const escapedProg = prog.replace(/"/g, '')
    return `netsh advfirewall firewall delete rule name="${ruleName}" >nul 2>&1 & netsh advfirewall firewall add rule name="${ruleName}" dir=in action=allow program="${escapedProg}" enable=yes profile=any`
  })
  const combinedCmd = netshCommands.join(' && ')
  const escapedCmd = combinedCmd.replace(/'/g, "''")
  const psScript = `
$ErrorActionPreference = 'Stop'
try {
  $proc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c','${escapedCmd}' -Verb RunAs -WindowStyle Hidden -Wait -PassThru
  exit $proc.ExitCode
} catch {
  if ($_.Exception.Message -match 'canceled|取消|1223') {
    exit 1223
  }
  Write-Error $_.Exception.Message
  exit 1
}
`
  try {
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      timeout: 120_000,
    })
    return { ok: true }
  }
  catch (error) {
    const execErr = error as { code?: number, message?: string }
    if (execErr.code === 1223) {
      return { ok: false, cancelled: true, error: '已取消管理员授权' }
    }
    return { ok: false, error: execErr.message || '配置 Windows 防火墙规则失败' }
  }
}
