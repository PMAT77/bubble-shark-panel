import { isPanelManagedProcessRuntimeMode } from '../../shared/config'
import { getServerContainerConfig } from '../../shared/config/container'
import { DockerContainerRuntime } from './docker-runtime'
import { EmbeddedProcessRuntime } from './embedded-process-runtime'
import { NativeSystemdRuntime } from './native-systemd-runtime'
import type { ContainerRuntime } from './types'

let runtime: ContainerRuntime | undefined

export function getContainerRuntime(): ContainerRuntime {
  if (!runtime) {
    const {
      dockerHost,
      nativeRuntimeDir,
      nativeSystemdUnitDir,
      runtimeMode,
    } = getServerContainerConfig()
    if (runtimeMode === 'native') {
      runtime = new NativeSystemdRuntime({
        runtimeDir: nativeRuntimeDir,
        unitDir: nativeSystemdUnitDir,
      })
    }
    else if (isPanelManagedProcessRuntimeMode(runtimeMode)) {
      runtime = new EmbeddedProcessRuntime({
        runtimeDir: nativeRuntimeDir,
        deploymentKind: runtimeMode === 'desktop' ? 'desktop' : 'embedded-container',
      })
    }
    else {
      runtime = new DockerContainerRuntime(dockerHost)
    }
  }
  return runtime
}

export async function shutdownEmbeddedRuntime(timeoutMs = 25_000): Promise<void> {
  if (runtime instanceof EmbeddedProcessRuntime) {
    await runtime.shutdownAll(timeoutMs)
  }
}

export function getEmbeddedProcessRuntime(): EmbeddedProcessRuntime | null {
  const current = getContainerRuntime()
  return current instanceof EmbeddedProcessRuntime ? current : null
}

export type { RunningInstanceActivity } from './embedded-process-runtime'

export * from './types'
export * from './naming'
export {
  runSteamcmdAppUpdateInContainer,
  runSteamcmdAppInfoInContainer,
  cancelSteamcmdInstallContainer,
  hasUnconfirmedSteamcmdJob,
  cleanupOrphanedSteamcmdInstallContainers,
  cleanupAllRunningSteamcmdInstallContainers,
  isSteamcmdJobRunning,
  isSteamcmdImagePresent,
  pullSteamcmdImage,
} from './steamcmd-runner'
export { clearSteamcmdJobCancelFlag } from './steamcmd-job'
export { clearNativeSteamcmdCancelFlag } from './native-steamcmd-runner'
export {
  assessHostMemoryForHeavyOperation,
  readHostMemoryAvailableMb,
  resolveMinHostAvailableMbForOperation,
  resolveSteamcmdPlanningMb,
} from './host-resource-guard'
export type { HeavyHostOperation, HostMemoryPressureFailure, HostMemoryPressureResult } from './host-resource-guard'
export {
  formatGameDstImageError,
  isGameDstImagePresent,
  pullGameDstImage,
} from './game-dst-image'
export { ensureSteamcmdImage } from './runtime-images'
