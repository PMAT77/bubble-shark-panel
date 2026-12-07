import { loadServerConfig, type NetworkProfile, type RuntimeMode } from './index'

export interface ServerContainerConfig {
  runtimeMode: RuntimeMode
  networkProfile: NetworkProfile
  dockerHost: string
  dataRoot: string
  instancesRoot: string
  backupsRoot: string
  steamcmdRoot: string
  nativeRuntimeDir: string
  nativeSteamcmdPath: string
  nativeSystemdUnitDir: string
  gameDstImage: string
  steamcmdImage: string
  imageMirrors: string[]
  edition: string
}

export function getServerContainerConfig(): ServerContainerConfig {
  const config = loadServerConfig()
  return {
    runtimeMode: config.runtimeMode,
    networkProfile: config.networkProfile,
    dockerHost: config.dockerHost,
    dataRoot: config.dataRoot,
    instancesRoot: config.instancesRoot,
    backupsRoot: config.backupsRoot,
    steamcmdRoot: config.steamcmdRoot,
    nativeRuntimeDir: config.nativeRuntimeDir,
    nativeSteamcmdPath: config.nativeSteamcmdPath,
    nativeSystemdUnitDir: config.nativeSystemdUnitDir,
    gameDstImage: config.gameDstImage,
    steamcmdImage: config.steamcmdImage,
    imageMirrors: config.imageMirrors,
    edition: config.edition,
  }
}
