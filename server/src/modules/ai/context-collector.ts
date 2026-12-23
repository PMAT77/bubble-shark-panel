import fs from 'node:fs'
import path from 'node:path'
import type {
  AiChatContextOptions,
  AiContextSummary,
  AiRedactionStats,
} from '../../../../shared/contracts/ai'
import { DEFAULT_AI_CONTEXT_OPTIONS } from '../../../../shared/contracts/ai'
import type { WorldRuntimeView } from '../../../../shared/contracts/world'
import { readHostMemorySnapshot } from '../../infra/container/exit-reason'
import type { HostMemoryReading } from '../../infra/container/host-resource-guard'
import { resolveClusterPaths, resolveInstanceInstallPath } from '../../infra/game-adapter/dst/cluster-service'
import { collectReservedDstPortsFromInstances } from '../../infra/game-adapter/dst/port-allocation'
import { findHostUdpPortConflicts } from '../../infra/game-adapter/dst/port-conflict'
import { readInstanceWorldRegistry, resolveWorldDirectory } from '../../infra/game-adapter/dst/world-registry'
import { loadServerConfig } from '../../shared/config'
import {
  getGameInstanceById,
  listGameInstances,
  listGlobalModBlacklist,
  listInstanceMods,
} from '../../shared/db/index'
import type { DbGameInstance, DbGlobalModBlacklistEntry, DbInstanceMod } from '../../shared/db/types'
import { getActiveConsoleLogFile } from '../../shared/instance-runtime/console-log-file'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { queryInstanceWorldRuntime } from '../../shared/instance/world-query-plan'
import { mergeRedactionStats, redactAiText } from './redactor'

const MAX_WORLD_LOG_BYTES = 8 * 1024
const MAX_TOTAL_LOG_CHARS = 20_000
const MAX_CONSOLE_MEMORY_LINES = 150
const MAX_CONSOLE_FILE_LINES = 180

const IMPORTANT_LOG_LINE_RE = /LUA ERROR|stack traceback|CURL ERROR|Your Server Will Not Start|E_INVALID_TOKEN|ACCOUNT_NOT_OWNED|E_ROWID_EXIST|EADDRINUSE|bind failed|ModIndex|Error:|ERROR|FAIL|OOM|Killed|out of memory|workshop-\d+/i

export interface AiModSummaryItem {
  workshopId: string
  name: string
  enabled: boolean
  loadOrder: number
  installStatus: string
  installError: string | null
  loadedCopyStale: boolean
  blacklisted: boolean
  blacklistReason?: string
}

export interface AiCollectedContext {
  instance: DbGameInstance
  runtimeMode: string
  installPath: string
  worlds: WorldRuntimeView[]
  worldLogSlices: Array<{ worldId: string; displayName: string; text: string }>
  consoleLogText: string
  combinedLogText: string
  mods: AiModSummaryItem[]
  blacklistedMap: Map<string, DbGlobalModBlacklistEntry>
  overlappingPorts: number[]
  hostPortConflicts: number[]
  hostMemory: HostMemoryReading | null
  estimatedRequiredMemoryMb: number
  clusterConfigSnippet: string
  summary: AiContextSummary
  promptSnapshotText: string
}

export function readTailFileSafe(filePath: string, maxBytes = 128 * 1024): string | null {
  let fd: number | undefined
  try {
    const stat = fs.statSync(filePath)
    if (stat.size <= 0) return ''
    const start = stat.size > maxBytes ? stat.size - maxBytes : 0
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(stat.size - start)
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, start)
    return buf.subarray(0, bytesRead).toString('utf8')
  }
  catch {
    return null
  }
  finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      }
      catch {
        // 忽略关闭异常
      }
    }
  }
}

/** 提取高价值报错段（LUA traceback 上下文 + 关键告警行 + 末尾最新行） */
export function focusLogSlice(raw: string, maxChars = MAX_WORLD_LOG_BYTES): string {
  const lines = raw.split(/\r?\n/)
  if (lines.length === 0) return ''

  const picked = new Set<number>()
  // 始终保留末尾最新 100 行
  const tailStart = Math.max(0, lines.length - 100)
  for (let i = tailStart; i < lines.length; i += 1) {
    picked.add(i)
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (/LUA ERROR stack traceback:/i.test(line)) {
      const from = Math.max(0, i - 6)
      const to = Math.min(lines.length - 1, i + 34)
      for (let j = from; j <= to; j += 1) picked.add(j)
    }
    else if (IMPORTANT_LOG_LINE_RE.test(line)) {
      const from = Math.max(0, i - 2)
      const to = Math.min(lines.length - 1, i + 4)
      for (let j = from; j <= to; j += 1) picked.add(j)
    }
  }

  const ordered = [...picked].sort((a, b) => a - b)
  const chunks: string[] = []
  let prev = -2
  for (const idx of ordered) {
    if (idx > prev + 1 && chunks.length > 0) {
      chunks.push('…（已略过无关日志行）…')
    }
    chunks.push(lines[idx] ?? '')
    prev = idx
  }
  const merged = chunks.join('\n')
  if (merged.length <= maxChars) return merged
  return `…（日志已截断，仅保留末尾重点）…\n${merged.slice(merged.length - maxChars)}`
}

function readSafeClusterIniSnippet(installPath: string): string {
  try {
    const { clusterIniPath } = resolveClusterPaths(installPath)
    if (!fs.existsSync(clusterIniPath)) return ''
    const raw = fs.readFileSync(clusterIniPath, 'utf8')
    const kept = raw
      .split(/\r?\n/)
      .filter(line => !/^\s*(?:cluster_token|cluster_password|server_password|password)\s*=/i.test(line))
      .slice(0, 80)
    return kept.join('\n')
  }
  catch {
    return ''
  }
}

export async function collectAiDiagnosisContext(
  instanceId: string,
  optionsInput?: Partial<AiChatContextOptions>,
): Promise<AiCollectedContext | null> {
  const instance = await getGameInstanceById(instanceId)
  if (!instance) return null

  const options: AiChatContextOptions = {
    ...DEFAULT_AI_CONTEXT_OPTIONS,
    ...optionsInput,
  }
  const config = loadServerConfig()
  const runtimeMode = config.runtimeMode
  const installPath = resolveInstanceInstallPath(instance)
  const redactionStats: AiRedactionStats = { secrets: 0, playerIds: 0, paths: 0, ips: 0 }
  const redactOpts = {
    installPath,
    redactPlayerIds: options.redactPlayerIds,
    redactPaths: options.redactPaths,
    redactPublicIps: options.redactPublicIps,
  }
  const applyRedact = (raw: string): string => {
    const result = redactAiText(raw, redactOpts)
    mergeRedactionStats(redactionStats, result.stats)
    return result.text
  }

  let worlds: WorldRuntimeView[] = []
  try {
    worlds = await queryInstanceWorldRuntime({ ...instance, installPath })
  }
  catch {
    worlds = []
  }

  let rawMods: DbInstanceMod[] = []
  let blacklistedEntries: DbGlobalModBlacklistEntry[] = []
  try {
    rawMods = await listInstanceMods(instanceId)
  }
  catch {
    rawMods = []
  }
  try {
    blacklistedEntries = await listGlobalModBlacklist()
  }
  catch {
    blacklistedEntries = []
  }
  const blacklistedMap = new Map(blacklistedEntries.map(item => [item.workshopId, item]))
  const mods: AiModSummaryItem[] = rawMods
    .sort((a, b) => a.loadOrder - b.loadOrder)
    .map((mod) => {
      const hit = blacklistedMap.get(mod.workshopId)
      return {
        workshopId: mod.workshopId,
        name: mod.name || mod.workshopId,
        enabled: mod.enabled,
        loadOrder: mod.loadOrder,
        installStatus: mod.installStatus,
        installError: mod.installError ? applyRedact(mod.installError) : null,
        loadedCopyStale: mod.loadedCopyStale,
        blacklisted: Boolean(hit),
        blacklistReason: hit?.reason ? applyRedact(hit.reason) : undefined,
      }
    })

  // ── 四模式兼容端口冲突探测 ──────────────────────────────────────────────
  let overlappingPorts: number[] = []
  let hostPortConflicts: number[] = []
  try {
    const myPorts = [...collectReservedDstPortsFromInstances([{
      id: instance.id,
      status: instance.status,
      installPath,
      gamePort: instance.gamePort,
      gameCode: instance.gameCode,
    }])]
    const others = await listGameInstances({ nodeId: instance.nodeId })
    const reservedByRunning = collectReservedDstPortsFromInstances(others, instance.id, { onlyRunning: true })
    overlappingPorts = myPorts.filter(port => reservedByRunning.has(port))

    // 仅在实例未运行且非 docker 桥接模式时探测宿主机 UDP 绑定，避免自占/桥接误报
    if (instance.status !== 'running' && runtimeMode !== 'docker' && myPorts.length > 0) {
      hostPortConflicts = await findHostUdpPortConflicts(myPorts)
    }
  }
  catch {
    overlappingPorts = []
    hostPortConflicts = []
  }

  let hostMemory: HostMemoryReading | null = null
  try {
    hostMemory = readHostMemorySnapshot()
  }
  catch {
    hostMemory = null
  }
  const enabledModCount = mods.filter(m => m.enabled).length
  const estimatedRequiredMemoryMb = 512 + enabledModCount * 32

  // ── 日志采集（内存流 + 控制台落盘 + 各世界 server_log.txt）──────────────
  let consoleLogText = ''
  const worldLogSlices: Array<{ worldId: string; displayName: string; text: string }> = []
  let logLinesCount = 0

  if (options.includeLogs) {
    const memoryLines = instanceConsoleLogStore
      .listLogs(instanceId)
      .slice(-MAX_CONSOLE_MEMORY_LINES)
      .map(line => `[${line.worldId ?? line.shard ?? line.stream}] ${line.text}`)
    const fileTail = getActiveConsoleLogFile()?.readTail(instanceId, MAX_CONSOLE_FILE_LINES) ?? ''
    const mergedConsole = [fileTail, memoryLines.join('\n')].filter(Boolean).join('\n')
    if (mergedConsole.trim()) {
      consoleLogText = applyRedact(focusLogSlice(mergedConsole, MAX_WORLD_LOG_BYTES))
      logLinesCount += consoleLogText.split(/\r?\n/).length
    }

    try {
      const registry = readInstanceWorldRegistry(instance.id, installPath)
      for (const world of registry.worlds) {
        const logPath = path.join(resolveWorldDirectory(installPath, world), 'server_log.txt')
        if (!fs.existsSync(logPath)) continue
        const tail = readTailFileSafe(logPath, 192 * 1024)
        if (!tail || !tail.trim()) continue
        const focused = applyRedact(focusLogSlice(tail, MAX_WORLD_LOG_BYTES))
        worldLogSlices.push({ worldId: world.id, displayName: world.displayName, text: focused })
        logLinesCount += focused.split(/\r?\n/).length
      }
    }
    catch {
      // 清单读取异常不影响其余取证
    }
  }

  let combinedLogText = [
    consoleLogText,
    ...worldLogSlices.map(item => `=== 世界 ${item.displayName} (${item.worldId}) ===\n${item.text}`),
  ].filter(Boolean).join('\n\n')
  if (combinedLogText.length > MAX_TOTAL_LOG_CHARS) {
    combinedLogText = combinedLogText.slice(combinedLogText.length - MAX_TOTAL_LOG_CHARS)
  }

  const clusterConfigSnippet = options.includeConfig
    ? applyRedact(readSafeClusterIniSnippet(installPath))
    : ''

  const summary: AiContextSummary = {
    instanceId: instance.id,
    instanceName: instance.name,
    status: instance.status,
    runtimeMode,
    worldCount: worlds.length,
    logLinesCount,
    modCount: mods.length,
    enabledModCount,
    includeLogs: options.includeLogs,
    includeMods: options.includeMods,
    includeConfig: options.includeConfig,
    redaction: redactionStats,
  }

  const lines: string[] = [
    `实例名称: ${applyRedact(instance.name)} (${instance.id})`,
    `运行模式: ${runtimeMode}`,
    `当前状态: ${instance.status}`,
    `主游戏端口: ${instance.gamePort ?? '未分配'}`,
    `异常阶段: ${instance.lastErrorPhase ?? '无'}`,
    `失败归因标记: ${instance.runtimeFailureKind ?? '无'}`,
    `最近错误: ${instance.lastError ? applyRedact(instance.lastError) : '无'}`,
    `运行警告: ${instance.runtimeWarning ? applyRedact(instance.runtimeWarning) : '无'}`,
    `上次退出码: ${instance.lastExitCode ?? '无'}`,
  ]
  if (instance.lastStartupReport?.diagnosis) {
    lines.push(`启动诊断: [${instance.lastStartupReport.diagnosis.code}] ${applyRedact(instance.lastStartupReport.diagnosis.message)}`)
  }
  if (worlds.length > 0) {
    lines.push(`世界清单: ${worlds.map(w => `${w.displayName}(${w.id}, role=${w.role}, enabled=${w.enabled}, state=${w.state})`).join('; ')}`)
  }
  if (overlappingPorts.length > 0) {
    lines.push(`同节点运行中实例端口重叠: ${overlappingPorts.join(', ')}`)
  }
  if (hostPortConflicts.length > 0) {
    lines.push(`宿主机 UDP 端口占用: ${hostPortConflicts.join(', ')}`)
  }
  if (hostMemory) {
    lines.push(`宿主机内存: 总计 ${hostMemory.totalMb ?? '未知'} MiB / 可用 ${hostMemory.availableMb ?? '未知'} MiB / Swap 剩余 ${hostMemory.swapFreeMb ?? '未知'} MiB（按 ${enabledModCount} 个启用 Mod 估算规划下界约 ${estimatedRequiredMemoryMb} MiB）`)
  }
  if (options.includeConfig && clusterConfigSnippet) {
    lines.push('\n[脱敏 cluster.ini 片段]\n' + clusterConfigSnippet)
  }
  if (options.includeMods) {
    const modBrief = mods.slice(0, 60).map(m =>
      `- workshop-${m.workshopId} 「${applyRedact(m.name)}」 order=${m.loadOrder} enabled=${m.enabled} status=${m.installStatus}${m.blacklisted ? ' [黑名单]' : ''}${m.loadedCopyStale ? ' [副本过期]' : ''}${m.installError ? ` err=${m.installError}` : ''}`,
    )
    lines.push(`\n[Mod 清单（共 ${mods.length} 个，启用 ${enabledModCount} 个）]\n${modBrief.join('\n') || '无订阅 Mod'}`)
  }
  if (options.includeLogs && combinedLogText) {
    lines.push(`\n[重点日志切片]\n${combinedLogText}`)
  }

  return {
    instance,
    runtimeMode,
    installPath,
    worlds,
    worldLogSlices,
    consoleLogText,
    combinedLogText,
    mods,
    blacklistedMap,
    overlappingPorts,
    hostPortConflicts,
    hostMemory,
    estimatedRequiredMemoryMb,
    clusterConfigSnippet,
    summary,
    promptSnapshotText: lines.join('\n'),
  }
}
