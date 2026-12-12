import { getServerContainerConfig } from './container'

export type SteamPlatform = 'linux' | 'windows'

/**
 * Steam 内容平台：只有 Windows 桌面端下发并校验 Windows depot，其余（Docker / Native / Embedded）
 * 一律是 Linux。更新检查、就绪检查与 SteamCMD 平台参数共用这一个判定，避免“下载 Windows 内容、却按 Linux 内容清单校验”。
 */
export function resolveSteamPlatform(): SteamPlatform {
  return process.platform === 'win32' && getServerContainerConfig().runtimeMode === 'desktop'
    ? 'windows'
    : 'linux'
}
