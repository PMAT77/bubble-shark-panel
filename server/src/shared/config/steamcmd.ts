import { readBrandEnv } from '../../../../shared/brand-env'

export interface SteamcmdRuntimeConfig {
  /** @deprecated 兼容读取，实际由 SteamCMD 自动选择下载节点。 */
  downloadRegion: string
  httpProxy: string
  httpsProxy: string
  noProxy: string
  networkMode: 'bridge' | 'host'
  installMaxAttempts: number
  installRetryDelaysMs: number[]
}

const DEFAULT_INSTALL_MAX_ATTEMPTS = 5
const DEFAULT_CN_INSTALL_MAX_ATTEMPTS = 8
const DEFAULT_INSTALL_RETRY_DELAYS_MS = [4000, 8000, 8000, 8000]
/** app_update 单次运行上限：30 分钟对 4 GiB+ 游戏在慢速 CDN 下不够（下载被腰斩后同样报 exit 137） */
const DEFAULT_APP_UPDATE_TIMEOUT_MS = 60 * 60 * 1000

export function resolveNetworkProfileEnv(): 'auto' | 'cn' | 'global' {
  const raw = readBrandEnv('BSP_NETWORK_PROFILE')?.trim().toLowerCase()
  if (raw === 'cn' || raw === 'global') {
    return raw
  }
  return 'auto'
}

function parseInstallMaxAttempts(): number {
  const raw = readBrandEnv('BSP_STEAMCMD_INSTALL_MAX_ATTEMPTS')?.trim()
  if (!raw) {
    return resolveNetworkProfileEnv() === 'cn'
      ? DEFAULT_CN_INSTALL_MAX_ATTEMPTS
      : DEFAULT_INSTALL_MAX_ATTEMPTS
  }
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_INSTALL_MAX_ATTEMPTS
  }
  return Math.min(Math.floor(parsed), 20)
}

function parseInstallRetryDelaysMs(): number[] {
  const raw = readBrandEnv('BSP_STEAMCMD_INSTALL_RETRY_DELAYS_MS')?.trim()
  if (!raw) {
    return [...DEFAULT_INSTALL_RETRY_DELAYS_MS]
  }
  const delays = raw
    .split(',')
    .map(item => Number(item.trim()))
    .filter(value => Number.isFinite(value) && value > 0)
  if (delays.length === 0) {
    return [...DEFAULT_INSTALL_RETRY_DELAYS_MS]
  }
  return delays
}

function parseAppUpdateTimeoutMs(): number {
  const raw = readBrandEnv('BSP_STEAMCMD_APP_UPDATE_TIMEOUT_MS')?.trim()
  if (!raw) {
    return DEFAULT_APP_UPDATE_TIMEOUT_MS
  }
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_APP_UPDATE_TIMEOUT_MS
  }
  return Math.floor(parsed)
}

/** 读取 panel.env 中的 SteamCMD 运行时调优项（安装容器专用） */
export function loadSteamcmdRuntimeConfig(): SteamcmdRuntimeConfig {
  const downloadRegion = readBrandEnv('BSP_STEAMCMD_DOWNLOAD_REGION')?.trim() ?? ''
  const httpProxy = readBrandEnv('BSP_STEAMCMD_HTTP_PROXY')?.trim() ?? ''
  const httpsProxy = readBrandEnv('BSP_STEAMCMD_HTTPS_PROXY')?.trim() || httpProxy
  const noProxy = readBrandEnv('BSP_STEAMCMD_NO_PROXY')?.trim() ?? ''
  const networkModeRaw = readBrandEnv('BSP_STEAMCMD_NETWORK_MODE')?.trim().toLowerCase() ?? ''

  return {
    downloadRegion,
    httpProxy,
    httpsProxy,
    noProxy,
    networkMode: networkModeRaw === 'host' ? 'host' : 'bridge',
    installMaxAttempts: parseInstallMaxAttempts(),
    installRetryDelaysMs: parseInstallRetryDelaysMs(),
  }
}

export function resolveSteamcmdInstallMaxAttempts(): number {
  return parseInstallMaxAttempts()
}

export function resolveSteamcmdInstallRetryDelaysMs(): number[] {
  return parseInstallRetryDelaysMs()
}

/** app_update 超时上限（毫秒）；docker 与 native 两条安装路径共用，避免两处硬编码分叉 */
export function resolveSteamcmdAppUpdateTimeoutMs(): number {
  return parseAppUpdateTimeoutMs()
}

/** Workshop 两种运行时共用既有配置与默认预算。 */
export function resolveSteamcmdWorkshopDownloadTimeoutMs(): number {
  const parsed = Number.parseInt(readBrandEnv('BSP_STEAMCMD_WORKSHOP_DOWNLOAD_TIMEOUT_MS') ?? '', 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 10 * 60 * 1000
}

/** SteamCMD 容器运行态持久化缓存卷名（设 off/0/false/none 禁用；单测环境默认关闭） */
export function resolveSteamcmdCacheVolumeName(): string | null {
  const raw = readBrandEnv('BSP_STEAMCMD_CACHE_VOLUME')?.trim()
  if (raw !== undefined && raw !== '') {
    if (/^(?:off|0|false|none)$/i.test(raw)) {
      return null
    }
    return raw
  }
  if (process.env.BSP_UNIT_TEST === '1') {
    return null
  }
  const prefix = readBrandEnv('BSP_RESOURCE_PREFIX')?.trim() || 'bsp'
  return `${prefix}-steamcmd-cache`
}

/** CDN jobs are timed per item after scheduling; an explicit existing limit wins. */
export function resolveWorkshopCdnDownloadTimeoutMs(): number {
  const parsed = Number.parseInt(readBrandEnv('BSP_STEAMCMD_WORKSHOP_DOWNLOAD_TIMEOUT_MS') ?? '', 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 60 * 60 * 1000
}

export function formatSteamcmdTimeoutForLog(timeoutMs: number): string {
  const totalSeconds = Math.max(1, Math.round(timeoutMs / 1000))
  if (totalSeconds < 60) {
    return `${totalSeconds} 秒`
  }
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return seconds === 0 ? `${minutes} 分钟` : `${minutes} 分 ${seconds} 秒`
}

export function formatSteamcmdDownloadRegionForLog(region: string): string {
  return region
    ? `BSP_STEAMCMD_DOWNLOAD_REGION=${region} 已废弃，已忽略；下载节点由 SteamCMD 自动选择`
    : '下载节点由 SteamCMD 自动选择'
}

/** 将容器内不可达的回环代理地址在 bridge 模式下自动改写为 host.docker.internal，并补全 scheme */
export function resolveContainerProxyUrl(
  raw: string,
  networkMode: 'bridge' | 'host' = 'bridge',
): { url: string, rewrittenLoopback: boolean } {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { url: '', rewrittenLoopback: false }
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  try {
    const parsed = new URL(withScheme)
    if (networkMode !== 'host' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname.toLowerCase())) {
      parsed.hostname = 'host.docker.internal'
      return {
        url: parsed.toString().replace(/\/$/, parsed.pathname === '/' && !withScheme.endsWith('/') ? '' : '/'),
        rewrittenLoopback: true,
      }
    }
    return { url: withScheme, rewrittenLoopback: false }
  }
  catch {
    return { url: trimmed, rewrittenLoopback: false }
  }
}

/** 注入 SteamCMD 临时容器的代理环境变量（覆盖自更新、目录 API 与 HTTPS 游戏/Mod CDN；CM 控制面长连接直连）。 */
export function buildSteamcmdContainerEnv(config: SteamcmdRuntimeConfig = loadSteamcmdRuntimeConfig()): string[] {
  const env: string[] = []
  const httpProxy = resolveContainerProxyUrl(config.httpProxy, config.networkMode).url
  const httpsProxy = resolveContainerProxyUrl(config.httpsProxy, config.networkMode).url
  if (httpProxy) {
    env.push(`http_proxy=${httpProxy}`, `HTTP_PROXY=${httpProxy}`)
  }
  if (httpsProxy) {
    env.push(`https_proxy=${httpsProxy}`, `HTTPS_PROXY=${httpsProxy}`)
  }
  if (config.noProxy) {
    env.push(`no_proxy=${config.noProxy}`, `NO_PROXY=${config.noProxy}`)
  }
  return env
}
