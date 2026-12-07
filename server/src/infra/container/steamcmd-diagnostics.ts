import { readBrandEnv } from '../../../../shared/brand-env'
import fs from 'node:fs'
import { resolveDockerStatus } from '../docker'
import { resolveRuntimeStatus } from '../runtime'
import { steamHttpRequest, type SteamProxyConfig } from '../game-adapter/dst/steam-http'
import { isRunningInContainer } from './steamcmd-install-bind'
import { isDirectProcessRuntimeMode, type RuntimeMode } from '../../shared/config'
import { formatSteamcmdDownloadRegionForLog, loadSteamcmdRuntimeConfig, resolveContainerProxyUrl } from '../../shared/config/steamcmd'
import { getServerContainerConfig } from '../../shared/config/container'
import { ensureEmbeddedSteamcmdReady } from './embedded-steamcmd-sync'

const STEAMCMD_BOOTSTRAP_PROBE_URL = 'https://client-update.steamstatic.com/steam_cmd_steamrt64'
const STEAM_DIRECTORY_PROBE_URL = 'https://api.steampowered.com/ISteamDirectory/GetCMListForConnect/v1/?cellid=0'

export interface SteamcmdDiagnosticsCheck {
  id: string
  ok: boolean
  message: string
}

export interface SteamcmdDiagnosticsResult {
  checks: SteamcmdDiagnosticsCheck[]
  config: {
    downloadRegion: string
    networkMode: string
    httpProxyConfigured: boolean
    httpsProxyConfigured: boolean
    installMaxAttempts: number
    installRetryDelaysMs: number[]
    steamcmdImage: string
    steamcmdPath: string
    runtimeMode: RuntimeMode
  }
  suggestions: string[]
}

function buildDiagnosticProxyConfig(
  config: ReturnType<typeof loadSteamcmdRuntimeConfig>,
  runtimeMode: RuntimeMode,
): { proxy: SteamProxyConfig | null, rewrittenLoopback: boolean } {
  const raw = config.httpsProxy || config.httpProxy
  const containerProxy = resolveContainerProxyUrl(raw, runtimeMode === 'docker' ? config.networkMode : 'host')
  if (!raw) {
    return { proxy: null, rewrittenLoopback: false }
  }
  let probeUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw.trim()) ? raw.trim() : `http://${raw.trim()}`
  try {
    const parsed = new URL(probeUrl)
    if (!isRunningInContainer() && parsed.hostname.toLowerCase() === 'host.docker.internal') {
      parsed.hostname = '127.0.0.1'
      probeUrl = parsed.toString()
    }
  }
  catch {
    // 保留原值，由请求层报错
  }
  const bypass = config.noProxy
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean)
  return {
    proxy: {
      url: probeUrl,
      bypass,
      source: config.httpsProxy ? 'BSP_STEAMCMD_HTTPS_PROXY' : 'BSP_STEAMCMD_HTTP_PROXY',
    },
    rewrittenLoopback: runtimeMode === 'docker' && containerProxy.rewrittenLoopback,
  }
}

async function probeSteamEndpoint(
  label: string,
  url: string,
  proxy: SteamProxyConfig | null,
  timeoutMs = 10_000,
): Promise<{ ok: boolean, message: string }> {
  try {
    const response = await steamHttpRequest(url, {
      method: 'GET',
      timeoutMs,
      proxy,
    })
    const via = proxy ? '经 SteamCMD 代理' : '面板直连'
    if (response.status >= 200 && response.status < 300) {
      return { ok: true, message: `${label}可达（${via}，HTTP ${response.status}；Steam CM 长连接仍直连出网）` }
    }
    return { ok: false, message: `${label}响应异常（${via}，HTTP ${response.status}）` }
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const via = proxy ? '经 SteamCMD 代理' : '面板直连'
    return { ok: false, message: `${label}探测失败（${via}）：${message}` }
  }
}

function buildSuggestions(input: {
  cdnOk: boolean
  directoryOk: boolean
  runtimeOk: boolean
  runtimeMode: RuntimeMode
  rewrittenLoopback: boolean
  config: ReturnType<typeof loadSteamcmdRuntimeConfig>
}): string[] {
  const suggestions: string[] = []
  if (!input.runtimeOk) {
    switch (input.runtimeMode) {
      case 'native':
        suggestions.push('systemd 用户服务管理器不可用：请确认 bsp 用户已启用 linger 且 user bus 正常。')
        break
      case 'embedded':
        suggestions.push('单容器直管运行环境不可用：请检查 /data 写权限。')
        break
      case 'desktop':
        suggestions.push('桌面直管运行环境不可用：请检查数据目录读写权限。')
        break
      case 'docker':
        suggestions.push('Docker 不可用：请确认 docker.sock 已挂载且 Docker 服务已启动。')
        break
    }
  }
  if (input.rewrittenLoopback) {
    suggestions.push('检测到 bridge 模式下代理地址使用了本地回环（127.0.0.1/localhost），容器内已自动改写为 host.docker.internal；建议在配置中直接写 http://host.docker.internal:端口。')
  }
  if (!input.cdnOk || !input.directoryOk) {
    if (!input.config.httpsProxy && !input.config.httpProxy) {
      suggestions.push('可配置 BSP_STEAMCMD_HTTPS_PROXY（覆盖自更新、目录 API 与 HTTPS 游戏/Mod CDN；Steam CM 长连接直连出网）。')
    }
    else {
      suggestions.push('请确认 SteamCMD 代理端口允许来自 Docker 网桥（172.17.0.0/16）的请求。')
    }
    suggestions.push('检查宿主机 DNS（建议 223.5.5.5 / 114.114.114.114）与系统时间同步（chrony）。')
    if (input.runtimeMode === 'docker' && input.config.networkMode !== 'host') {
      suggestions.push('持续超时时可尝试 BSP_STEAMCMD_NETWORK_MODE=host 后重启面板。')
    }
  }
  if (input.config.downloadRegion) {
    suggestions.push(formatSteamcmdDownloadRegionForLog(input.config.downloadRegion))
  }
  if (suggestions.length === 0) {
    suggestions.push('SteamCMD 自更新与目录 API 探测通过；注意 Steam CM 控制面长连接直连出网，若卡在登录/获取配置请查看安装日志中的 connection_log 诊断。')
  }
  return suggestions
}

export async function runSteamcmdDiagnostics(): Promise<SteamcmdDiagnosticsResult> {
  const steamcmdConfig = loadSteamcmdRuntimeConfig()
  const containerConfig = getServerContainerConfig()
  const dockerStatus = containerConfig.runtimeMode === 'docker'
    ? await resolveDockerStatus(true)
    : 'stopped'
  const dockerOk = dockerStatus === 'running'
  const runtimeStatus = await resolveRuntimeStatus(true)
  const directSteamcmdOk = containerConfig.runtimeMode === 'embedded'
    ? (await ensureEmbeddedSteamcmdReady()).ok
    : (containerConfig.runtimeMode === 'native' || containerConfig.runtimeMode === 'desktop')
      && fs.existsSync(containerConfig.nativeSteamcmdPath)
  const runtimeOk = runtimeStatus === 'running'
  const { proxy, rewrittenLoopback } = buildDiagnosticProxyConfig(steamcmdConfig, containerConfig.runtimeMode)

  const offline = isSteamcmdDiagnosticsOfflineMode()
  const [cdnProbe, directoryProbe] = offline
    ? [
        { ok: true, message: '已跳过 SteamCMD 自更新入口探测' },
        { ok: true, message: '已跳过 Steam 目录 API 探测' },
      ]
    : await Promise.all([
        probeSteamEndpoint('SteamCMD 自更新入口', STEAMCMD_BOOTSTRAP_PROBE_URL, proxy),
        probeSteamEndpoint('Steam 目录 API', STEAM_DIRECTORY_PROBE_URL, proxy),
      ])

  const proxyMessage = !proxy
    ? '未配置 SteamCMD 代理（HTTP/HTTPS 与 CM 长连接均直连出网）'
    : rewrittenLoopback
      ? '已配置 SteamCMD 代理（bridge 下本地回环已自动改写为 host.docker.internal；覆盖自更新、目录 API 与 HTTPS CDN，CM 长连接直连）'
      : '已配置 SteamCMD 代理（覆盖自更新、目录 API 与 HTTPS 游戏/Mod CDN；Steam CM 控制面长连接直连出网）'

  const checks: SteamcmdDiagnosticsCheck[] = [
    {
      id: 'runtime',
      ok: runtimeOk,
      message: containerConfig.runtimeMode === 'embedded'
        ? '单容器直管运行时可用'
        : containerConfig.runtimeMode === 'desktop'
          ? '桌面直管运行时可用'
          : containerConfig.runtimeMode === 'native'
            ? (runtimeOk ? 'systemd 用户服务管理器可用' : `systemd 用户服务管理器不可用（${runtimeStatus}）`)
            : (dockerOk ? 'Docker 引擎可用' : `Docker 不可用（${dockerStatus}）`),
    },
    {
      id: 'steamcmd_runtime',
      ok: containerConfig.runtimeMode === 'docker' ? dockerOk : directSteamcmdOk,
      message: containerConfig.runtimeMode === 'embedded'
        ? (directSteamcmdOk
            ? `内置 SteamCMD 已就绪：${containerConfig.nativeSteamcmdPath}`
            : `内置 SteamCMD 未就绪：${containerConfig.nativeSteamcmdPath}`)
        : containerConfig.runtimeMode === 'desktop'
          ? (directSteamcmdOk
              ? `桌面端 SteamCMD 已就绪：${containerConfig.nativeSteamcmdPath}`
              : `桌面端 SteamCMD 未安装：${containerConfig.nativeSteamcmdPath}`)
          : containerConfig.runtimeMode === 'native'
            ? (directSteamcmdOk
                ? `Native SteamCMD 已安装：${containerConfig.nativeSteamcmdPath}`
                : `Native SteamCMD 不存在：${containerConfig.nativeSteamcmdPath}`)
            : `SteamCMD 容器镜像：${containerConfig.steamcmdImage}`,
    },
    {
      id: 'steamcdn',
      ok: cdnProbe.ok,
      message: cdnProbe.message,
    },
    {
      id: 'steam_directory',
      ok: directoryProbe.ok,
      message: directoryProbe.message,
    },
    {
      id: 'proxy_config',
      ok: true,
      message: proxyMessage,
    },
    {
      id: 'download_region',
      ok: !steamcmdConfig.downloadRegion,
      message: formatSteamcmdDownloadRegionForLog(steamcmdConfig.downloadRegion),
    },
    {
      id: 'network_mode',
      ok: true,
      message: isDirectProcessRuntimeMode(containerConfig.runtimeMode)
        ? (containerConfig.runtimeMode === 'embedded'
            ? '嵌入式 SteamCMD 共用容器网络'
            : containerConfig.runtimeMode === 'desktop'
              ? '桌面端 SteamCMD 直接使用本机网络'
              : 'Native SteamCMD 直接使用宿主机网络')
        : `SteamCMD 容器网络模式：${steamcmdConfig.networkMode}`,
    },
  ]

  return {
    checks,
    config: {
      downloadRegion: steamcmdConfig.downloadRegion,
      networkMode: steamcmdConfig.networkMode,
      httpProxyConfigured: Boolean(steamcmdConfig.httpProxy),
      httpsProxyConfigured: Boolean(steamcmdConfig.httpsProxy),
      installMaxAttempts: steamcmdConfig.installMaxAttempts,
      installRetryDelaysMs: steamcmdConfig.installRetryDelaysMs,
      steamcmdImage: containerConfig.steamcmdImage,
      steamcmdPath: containerConfig.nativeSteamcmdPath,
      runtimeMode: containerConfig.runtimeMode,
    },
    suggestions: buildSuggestions({
      cdnOk: cdnProbe.ok,
      directoryOk: directoryProbe.ok,
      runtimeOk,
      runtimeMode: containerConfig.runtimeMode,
      rewrittenLoopback,
      config: steamcmdConfig,
    }),
  }
}

/** 供测试：是否跳过外网探测 */
export function isSteamcmdDiagnosticsOfflineMode(): boolean {
  return readBrandEnv('BSP_STEAMCMD_DIAGNOSTICS_SKIP_NETWORK')?.trim() === '1'
}
