import type { InstanceConnectInfo } from '@/api/modules/instance'

export type ConnectCopyMode = 'local' | 'lan' | 'public' | 'tunnel'

export interface ConnectModeMeta {
  mode: ConnectCopyMode
  /** 按钮或徽标上的简短档位名 */
  shortLabel: string
  /** 下拉菜单和详情卡片标题 */
  title: string
  /** 复制成功提示前缀 */
  copyLabel: string
}

export interface ResolveConnectCommandOptions {
  gamePort?: number | null
  tunnelCommand?: string | null
  /** 未提供完整 connectInfo 时是否允许按 gamePort 兜底生成本机直连 */
  allowLocalPortFallback?: boolean
}

export const CONNECT_MODE_META: Record<ConnectCopyMode, ConnectModeMeta> = {
  local: {
    mode: 'local',
    shortLabel: '本机',
    title: '本机进服',
    copyLabel: '本机直连',
  },
  lan: {
    mode: 'lan',
    shortLabel: '局域网',
    title: '局域网进服',
    copyLabel: '局域网直连',
  },
  public: {
    mode: 'public',
    shortLabel: '公网',
    title: '公网 / 对外',
    copyLabel: '公网直连',
  },
  tunnel: {
    mode: 'tunnel',
    shortLabel: '组网',
    title: '异地组网',
    copyLabel: '异地组网直连',
  },
}

const BASE_CONNECT_MODES: readonly ConnectCopyMode[] = ['local', 'lan', 'public']

export function getAvailableConnectModes(tunnelCommand?: string | null): ConnectCopyMode[] {
  return tunnelCommand?.trim()
    ? [...BASE_CONNECT_MODES, 'tunnel']
    : [...BASE_CONNECT_MODES]
}

export function getNextConnectMode(
  current: ConnectCopyMode,
  tunnelCommand?: string | null,
): ConnectCopyMode {
  const modes = getAvailableConnectModes(tunnelCommand)
  const idx = modes.indexOf(current)
  return modes[(idx + 1) % modes.length] ?? 'local'
}

export function getConnectModeMeta(mode: ConnectCopyMode): ConnectModeMeta {
  return CONNECT_MODE_META[mode]
}

export function resolveConnectCommand(
  info: Partial<InstanceConnectInfo> | null | undefined,
  mode: ConnectCopyMode,
  options: ResolveConnectCommandOptions = {},
): string {
  if (mode === 'tunnel') {
    return options.tunnelCommand?.trim() ?? ''
  }
  if (mode === 'local') {
    const fromInfo = info?.localCommand?.trim()
    if (fromInfo) {
      return fromInfo
    }
    if (options.allowLocalPortFallback !== false && options.gamePort) {
      return `c_connect("127.0.0.1", ${options.gamePort})`
    }
    return ''
  }
  if (mode === 'lan') {
    return info?.lanCommand?.trim() ?? ''
  }
  return info?.command?.trim() ?? ''
}

export function resolveActiveConnectMode(
  info: Partial<InstanceConnectInfo> | null | undefined,
  savedMode?: ConnectCopyMode | null,
  options: ResolveConnectCommandOptions = {},
): ConnectCopyMode {
  const modes = getAvailableConnectModes(options.tunnelCommand)
  if (savedMode && modes.includes(savedMode)) {
    if (resolveConnectCommand(info, savedMode, options)) {
      return savedMode
    }
  }
  const preferred = info?.preferredMode
  if (preferred && modes.includes(preferred)) {
    if (resolveConnectCommand(info, preferred, options)) {
      return preferred
    }
  }
  for (const candidate of modes) {
    if (resolveConnectCommand(info, candidate, options)) {
      return candidate
    }
  }
  return preferred ?? 'local'
}

export function extractConnectEndpoint(command: string | null | undefined): string {
  const trimmed = command?.trim()
  if (!trimmed) {
    return ''
  }
  const match = trimmed.match(/c_connect\(\s*"([^"]+)"\s*,\s*(\d+)/)
  if (match) {
    return `${match[1]}:${match[2]}`
  }
  return trimmed
}

export function resolveConnectEmptyHint(
  info: Partial<InstanceConnectInfo> | null | undefined,
  mode: ConnectCopyMode,
): string {
  if (mode === 'lan') {
    return '未识别局域网地址'
  }
  if (mode === 'public' && info?.isPlaceholder) {
    return '未探测到公网地址'
  }
  if (mode === 'tunnel') {
    return '组网未就绪'
  }
  return '暂无可用地址'
}
