import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const BINARY_RELATIVE_CANDIDATES = [
  path.join('bin64', 'dontstarve_dedicated_server_nullrenderer_x64.exe'),
  path.join('bin', 'dontstarve_dedicated_server_nullrenderer.exe'),
]

export interface FirewallPortRule {
  protocol: 'udp' | 'tcp'
  port: number
  label?: string
}

export interface FirewallRuleTarget {
  programs?: string[]
  ports?: FirewallPortRule[]
}

export interface NormalizedFirewallRuleSpec {
  name: string
  kind: 'program' | 'port'
  program?: string
  protocol?: 'UDP' | 'TCP'
  localPort?: string
}

export interface FirewallStatusResult {
  allowed: boolean
  missingPaths: string[]
  missingRules: string[]
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7F) {
      return true
    }
  }
  return false
}

function stableHash36(value: string): string {
  const hash = Array.from(value.toLowerCase()).reduce((acc, ch) => ((acc * 31 + ch.charCodeAt(0)) >>> 0), 0)
  return hash.toString(36)
}

function buildRuleName(programPath: string): string {
  return `BubbleSharkPanel-DST-${stableHash36(programPath)}`
}

function buildGenericProgramRuleName(programPath: string): string {
  const baseName = path.win32.basename(programPath).toLowerCase()
  if (baseName.startsWith('dontstarve_dedicated_server_')) {
    return buildRuleName(programPath)
  }
  return `BubbleSharkPanel-App-${stableHash36(programPath)}`
}

function buildPortRuleName(protocol: 'udp' | 'tcp', port: number): string {
  return `BubbleSharkPanel-Port-${protocol.toUpperCase()}-${port}`
}

/**
 * 严格校验并构造结构化防火墙规则列表（零 shell 拼接）。
 * 非法路径、控制字符或越界端口直接抛错，避免传入提权进程。
 */
export function buildStructuredFirewallRules(
  target: FirewallRuleTarget,
  options: { checkFileExists?: boolean } = {},
): NormalizedFirewallRuleSpec[] {
  const checkExists = options.checkFileExists ?? true
  const specs: NormalizedFirewallRuleSpec[] = []
  const seenNames = new Set<string>()

  for (const rawProgram of target.programs ?? []) {
    const trimmed = String(rawProgram ?? '').trim()
    if (!trimmed) continue
    if (hasControlChars(trimmed) || trimmed.includes('"')) {
      throw new Error(`防火墙程序路径包含非法字符：${trimmed}`)
    }
    if (!path.win32.isAbsolute(trimmed) || !/^[A-Za-z]:\\/.test(trimmed)) {
      throw new Error(`防火墙程序路径必须是 Windows 绝对路径：${trimmed}`)
    }
    const normalized = path.win32.resolve(trimmed)
    if (checkExists) {
      const stat = fs.lstatSync(normalized, { throwIfNoEntry: false })
      if (!stat || !stat.isFile()) {
        continue
      }
    }
    const name = buildGenericProgramRuleName(normalized)
    if (seenNames.has(name)) continue
    seenNames.add(name)
    specs.push({
      name,
      kind: 'program',
      program: normalized,
    })
  }

  for (const rawPort of target.ports ?? []) {
    const protocol = rawPort?.protocol
    const port = Number(rawPort?.port)
    if (protocol !== 'udp' && protocol !== 'tcp') {
      throw new Error(`不支持的防火墙协议：${String(protocol)}`)
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`防火墙端口号无效：${String(rawPort?.port)}`)
    }
    const name = buildPortRuleName(protocol, port)
    if (seenNames.has(name)) continue
    seenNames.add(name)
    specs.push({
      name,
      kind: 'port',
      protocol: protocol === 'udp' ? 'UDP' : 'TCP',
      localPort: String(port),
    })
  }

  return specs
}

/**
 * 生成仅通过 JSON 数据驱动的参数化 PowerShell 提权脚本。
 * 绝不使用 cmd.exe /c 或将用户路径直接拼入命令行字符串。
 */
export function buildParameterizedFirewallPowerShellScript(rulesJsonPath: string): string {
  const escapedJsonPath = rulesJsonPath.replace(/'/g, "''")
  return [
    "$ErrorActionPreference = 'Stop'",
    `$raw = Get-Content -LiteralPath '${escapedJsonPath}' -Raw -Encoding UTF8`,
    '$rules = @($raw | ConvertFrom-Json)',
    'foreach ($rule in $rules) {',
    '  $name = [string]$rule.name',
    '  & netsh.exe advfirewall firewall delete rule "name=$name" | Out-Null',
    '  if ($rule.kind -eq \'program\') {',
    '    $prog = [string]$rule.program',
    '    & netsh.exe advfirewall firewall add rule "name=$name" dir=in action=allow "program=$prog" enable=yes profile=any | Out-Null',
    '  } elseif ($rule.kind -eq \'port\') {',
    '    $proto = [string]$rule.protocol',
    '    $port = [string]$rule.localPort',
    '    & netsh.exe advfirewall firewall add rule "name=$name" dir=in action=allow "protocol=$proto" "localport=$port" enable=yes profile=any | Out-Null',
    '  } else {',
    '    throw "Unsupported firewall rule kind: $($rule.kind)"',
    '  }',
    '  if ($LASTEXITCODE -ne 0) {',
    '    throw "netsh failed with exit code $LASTEXITCODE for rule $name"',
    '  }',
    '}',
    'exit 0',
    '',
  ].join('\r\n')
}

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

export async function checkGenericFirewallStatus(target: FirewallRuleTarget): Promise<FirewallStatusResult> {
  if (process.platform !== 'win32') {
    return { allowed: true, missingPaths: [], missingRules: [] }
  }
  const rules = buildStructuredFirewallRules(target)
  if (rules.length === 0) {
    return { allowed: true, missingPaths: [], missingRules: [] }
  }
  const missingPaths: string[] = []
  const missingRules: string[] = []
  for (const rule of rules) {
    const ok = await hasFirewallRule(rule.name)
    if (!ok) {
      missingRules.push(rule.name)
      if (rule.kind === 'program' && rule.program) {
        missingPaths.push(rule.program)
      }
      else if (rule.kind === 'port' && rule.protocol && rule.localPort) {
        missingPaths.push(`${rule.protocol}:${rule.localPort}`)
      }
    }
  }
  return {
    allowed: missingRules.length === 0,
    missingPaths,
    missingRules,
  }
}

export async function configureGenericFirewallWithUac(
  target: FirewallRuleTarget,
): Promise<{ ok: boolean, cancelled?: boolean, error?: string }> {
  if (process.platform !== 'win32') {
    return { ok: true }
  }
  let rules: NormalizedFirewallRuleSpec[]
  try {
    rules = buildStructuredFirewallRules(target)
  }
  catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '防火墙规则参数无效' }
  }
  if (rules.length === 0) {
    return { ok: false, error: '当前尚未检测到可放行的程序或端口' }
  }

  const runId = randomUUID()
  const tmpDir = os.tmpdir()
  const rulesJsonPath = path.join(tmpDir, `bsp-fw-rules-${runId}.json`)
  const elevatedScriptPath = path.join(tmpDir, `bsp-fw-apply-${runId}.ps1`)

  try {
    fs.writeFileSync(rulesJsonPath, JSON.stringify(rules, null, 2), { encoding: 'utf8', mode: 0o600 })
    fs.writeFileSync(elevatedScriptPath, buildParameterizedFirewallPowerShellScript(rulesJsonPath), { encoding: 'utf8', mode: 0o600 })

    const escapedScriptPath = elevatedScriptPath.replace(/'/g, "''")
    const launcherScript = [
      "$ErrorActionPreference = 'Stop'",
      'try {',
      `  $proc = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File','${escapedScriptPath}') -Verb RunAs -WindowStyle Hidden -Wait -PassThru`,
      '  exit $proc.ExitCode',
      '} catch {',
      "  if ($_.Exception.Message -match 'canceled|取消|1223') {",
      '    exit 1223',
      '  }',
      '  Write-Error $_.Exception.Message',
      '  exit 1',
      '}',
    ].join('\n')

    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', launcherScript], {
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
  finally {
    try {
      fs.rmSync(rulesJsonPath, { force: true })
    }
    catch {
      // 忽略临时文件清理异常
    }
    try {
      fs.rmSync(elevatedScriptPath, { force: true })
    }
    catch {
      // 忽略临时文件清理异常
    }
  }
}

export async function checkDstFirewallStatus(installPaths: string[]): Promise<{ allowed: boolean, missingPaths: string[] }> {
  const programs = resolveDstFirewallProgramPaths(installPaths)
  if (programs.length === 0) {
    return { allowed: true, missingPaths: [] }
  }
  const result = await checkGenericFirewallStatus({ programs })
  return {
    allowed: result.allowed,
    missingPaths: result.missingPaths,
  }
}

export async function configureDstFirewallWithUac(installPaths: string[]): Promise<{ ok: boolean, cancelled?: boolean, error?: string }> {
  const programs = resolveDstFirewallProgramPaths(installPaths)
  if (programs.length === 0) {
    return { ok: false, error: '当前尚未检测到已安装的游戏服务端可执行文件' }
  }
  return configureGenericFirewallWithUac({ programs })
}
