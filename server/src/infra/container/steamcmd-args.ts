export type SteamcmdPlatformType = 'linux' | 'windows'

export interface BuildSteamcmdAppUpdateArgsOptions {
  /** @deprecated 旧配置仅保留兼容，SteamCMD 不支持该区域参数。 */
  downloadRegion?: string
  /** 目标游戏平台类型，默认 linux（Docker / Native / Embedded）；Windows desktop 传 windows。 */
  platformType?: SteamcmdPlatformType
}

export function buildSteamcmdCommandPrefix(platformType: SteamcmdPlatformType = 'linux'): string[] {
  const prefix: string[] = [
    '+@ShutdownOnFailedCommand',
    '1',
    '+@NoPromptForPassword',
    '1',
    '+@sSteamCmdForcePlatformType',
    platformType,
  ]
  return prefix
}

/** SteamCMD 要求 +force_install_dir 必须在 +login 之前，否则会出现 before logon / Missing file permissions */
export function buildSteamcmdAppUpdateArgs(
  installPath: string,
  appId: string,
  loginArgs: string[],
  options?: BuildSteamcmdAppUpdateArgsOptions,
) {
  return [
    ...buildSteamcmdCommandPrefix(options?.platformType ?? 'linux'),
    '+force_install_dir',
    installPath,
    ...loginArgs,
    '+app_update',
    appId,
    'validate',
    '+quit',
  ]
}

export function buildSteamcmdWorkshopDownloadArgs(
  installPath: string,
  workshopAppId: string,
  workshopIds: string[],
  loginArgs: string[],
  options?: BuildSteamcmdAppUpdateArgsOptions,
) {
  const downloadArgs = workshopIds.flatMap(workshopId => [
    '+workshop_download_item',
    workshopAppId,
    workshopId,
    'validate',
  ])
  return [
    ...buildSteamcmdCommandPrefix(options?.platformType ?? 'linux'),
    '+force_install_dir',
    installPath,
    ...loginArgs,
    ...downloadArgs,
    '+quit',
  ]
}
