import type { InstanceConsoleLogFilter, InstanceConsoleLogLine, InstanceConsoleLogShard } from '@/api/modules/instance'

const CONSOLE_LOG_SHARD_LABEL: Record<InstanceConsoleLogShard, string> = {
  master: '地上',
  caves: '洞穴',
}

/** 命令回显行的前缀：后端写入容器 stdin 后补写一条「> 命令」的 system 行 */
const COMMAND_ECHO_PREFIX = '> '
/** 面板安全捕获包装脚本的内部协议标记，不应在原始日志视图暴露 */
const INTERNAL_RECEIPT_PREFIX = 'BSPCMD:'

export function isInternalCommandReceiptLine(line: Pick<InstanceConsoleLogLine, 'text'>): boolean {
  return line.text.includes(INTERNAL_RECEIPT_PREFIX)
}

export function consoleLogShardLabel(shard?: InstanceConsoleLogShard | null): string {
  if (!shard) {
    return ''
  }
  return CONSOLE_LOG_SHARD_LABEL[shard]
}

export function consoleLogWorldLabel(line: InstanceConsoleLogLine, names: Record<string, string> = {}): string {
  const id = line.worldId ?? line.shard
  return id ? (Object.hasOwn(names, id) ? names[id] : consoleLogShardLabel(line.shard)) || id : ''
}

export function formatConsoleLogLineForCopy(line: InstanceConsoleLogLine, names?: Record<string, string>): string {
  const tag = consoleLogWorldLabel(line, names)
  const prefix = tag ? `[${tag}] ` : ''
  return `${prefix}${line.text}`
}

/**
 * 是否为面板下发的命令回显。
 *
 * 回显与命令结果（游戏 stdout）在合并后的单一控制台视图里靠这个前缀区分并强调，
 * 让用户能顺着回显找到紧随其后的输出。
 */
export function isCommandEcho(line: InstanceConsoleLogLine): boolean {
  return line.stream === 'system' && line.text.startsWith(COMMAND_ECHO_PREFIX)
}

/**
 * 日志视口始终使用深色终端背景，因此普通输出也必须使用固定浅色文字，
 * 避免浅色页面主题把 `foreground` 解析成与终端背景近似的深色。
 */
export function consoleLogStreamClass(line: InstanceConsoleLogLine): string {
  if (isCommandEcho(line)) {
    return 'text-amber-300 font-medium'
  }
  switch (line.stream) {
    case 'stderr':
      return 'text-rose-400'
    case 'system':
      return 'text-sky-400'
    default:
      return 'text-zinc-100'
  }
}

/**
 * 控制台视图的日志流过滤。
 *
 * 实时日志流推的是全量行，过滤放在前端做：语义必须与后端
 * `filterConsoleLines` / `instanceConsoleLogFilterSchema` 保持一致，
 * 否则「面板消息 / 游戏输出」两档会与接口口径产生偏差。
 */
export function filterConsoleLines(
  lines: InstanceConsoleLogLine[],
  filter: InstanceConsoleLogFilter,
  worldId?: string | null,
): InstanceConsoleLogLine[] {
  lines = lines.filter(line => !isInternalCommandReceiptLine(line))
  if (worldId) lines = lines.filter(line => (line.worldId ?? line.shard) === worldId)
  if (filter === 'all') {
    return lines
  }
  if (filter === 'game') {
    return lines.filter(line => line.stream === 'stdout' || line.stream === 'stderr')
  }
  return lines.filter(line => line.stream === 'system')
}
