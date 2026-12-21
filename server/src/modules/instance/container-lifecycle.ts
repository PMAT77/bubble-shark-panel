import fs from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import {
  assessHostMemoryForHeavyOperation,
  ensureSteamcmdImage,
  formatGameDstImageError,
  getContainerRuntime,
  isSteamcmdImagePresent,
  pullGameDstImage,
} from '../../infra/container'
import { ensureWindowsSteamcmdReady } from '../../infra/container/windows-steamcmd-installer'
import type { ImagePreparationOptions } from '../../infra/container/image-candidates'
import { resolveDstContainerResourceLimits } from '../../infra/container/dst-container-resources'
import type { HostMemoryPressureFailure } from '../../infra/container/host-resource-guard'
import { DST_MEMORY_SLICE, sampleHostResources, sampleRuntimeResources } from '../../infra/container/memory-budget'
import { buildCavesContainerName, buildMasterContainerName } from '../../infra/container/naming'
import { isSteamcmdAppUpdateBusy } from '../../infra/container/steamcmd-app-update-queue'
import { resolveInstanceContainerBind } from '../../infra/container/steamcmd-install-bind'
import type { ContainerInspect, ContainerRef, ContainerRuntime, ShardContainerSpec } from '../../infra/container/types'
import { resolveDockerStatus } from '../../infra/docker'
import { createDockerClient } from '../../infra/docker-connect'
import { ensureDstCavesShardConfig } from '../../infra/game-adapter/dst/cluster-config'
import { parseClusterIni } from '../../infra/game-adapter/dst/cluster-ini'
import { resolveClusterPaths } from '../../infra/game-adapter/dst/cluster-service'
import { DST_APP_ID } from '../../infra/game-adapter/dst/constants'
import {
  buildDstStartBlockedMessage,
  diagnoseDstInstallReadiness,
} from '../../infra/game-adapter/dst/install-readiness'
import { validateShardPortsForStart } from '../../infra/game-adapter/dst/port-conflict'
import {
  buildDstCavesShardContainerSpec,
  buildDstMasterShardContainerSpec,
} from '../../infra/game-adapter/dst/runtime-spec'
import {
  ensureDockerShardInterconnectConfig,
  ensureNativeShardInterconnectConfig,
} from '../../infra/game-adapter/dst/shard-network-config'
import {
  isCavesShardConfigured,
  readCavesServerIniFields,
  readClusterShardEnabledFromInstall,
  readMasterServerIniFields,
} from '../../infra/game-adapter/dst/shard-service'
import { assertLegacyWorldLayout, hasInstanceWorldManifest } from '../../infra/game-adapter/dst/world-registry'
import { isSteamcmdRuntimeReady, resolveRuntimeStatus } from '../../infra/runtime'
import { isPanelManagedProcessRuntimeMode, type RuntimeMode } from '../../shared/config'
import { getServerContainerConfig } from '../../shared/config/container'
import type { DbGameInstance } from '../../shared/db'
import { getGameInstanceById, listInstanceMods, updateGameInstanceRuntime } from '../../shared/db/index'
import { LOCAL_NODE_ID } from '../../shared/dst/local-dst-instance'
import { withInstanceContentActivity } from '../../shared/instance-content/operation'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { withDstPortOperation } from '../../shared/instance/dst-port-operation'
import { scheduleWorldSeedProbes } from '../console/world-seed-probe'
import { syncInstanceModFilesFromDb } from '../mod/mod-file-sync-service'
import {
  findManagedWorldRuntimeFatalFailure,
  findManagedWorldStartupFailure,
  findShardRuntimeFatalFailure,
  findShardStartupFailure,
  queryStartupShard,
  reportLoadedModsAfterStart,
} from './container-log-probe'
import { protectInstanceMemory } from './container-memory-guard'
import {
  bumpCavesStartGeneration,
  cavesStartGenerations,
  ensureInstanceContainerLogFollow,
  hostGuardReading,
  isCurrentCavesStartGeneration,
  measuredStartupDemand,
  memoryProtectionInFlight,
  readRecentContainerLogs,
  shardLogProbeCache,
  startManagedWorldLogFollow,
  startShardLogFollow,
  stopAndRemoveShard,
  stopShardLogFollow,
} from './container-runtime-refs'
import { collectReservedDstPortsOnNode } from './dst-port-service'
import { resolveInstanceResourceSettings } from './resource-settings'
import { runStartupMonitor } from './startup-monitor'
import {
  changeStartupPhase,
  createStartupTask,
  currentStartupTask,
  enqueueStartupTask,
  initializeStartupWorlds,
  isCurrentStartupTask,
  persistStartupTask,
  recordStartupSwapAdvice,
  releaseStartupTask,
  startupIsActive,
  type StartupTask,
} from './startup-state'
import { checkWorldStart, readStartupWorlds, runPreparedWorldStart } from './world-start-service'

export {
  removeInstanceContainer,
  sendInstanceContainerCommand,
  stopInstanceContainer,
} from './container-stop-command'

export {
  classifyMasterProbe,
  findManagedWorldLuaFailure,
  findManagedWorldRuntimeFatalFailure,
  findManagedWorldStartupFailure,
  findShardLuaFailure,
  findShardRuntimeFatalFailure,
  findShardStartupFailure,
  hasMasterReadyMarker,
  isHealthyRuntimeForResurrect,
  isShardPortBound,
  type MasterProbeVerdict,
  type MasterReadyOutcome,
  queryStartupShard,
  readClusterMasterPort,
  resolveShardReadyWaitSec,
  summarizeLoadedMods,
  waitForMasterShardReady,
} from './container-log-probe'

export {
  protectExitedShardOom,
  protectInstanceMemory,
  stopFailedCaves,
} from './container-memory-guard'

export {
  bumpCavesStartGeneration,
  type ConsoleCommandShard,
  ensureInstanceContainerLogFollow,
  inspectInstanceShardRuntime,
  type InstanceShardRuntimeProbe,
  instanceRuntimeGeneration,
  isCavesContainerRunning,
  isCurrentCavesStartGeneration,
  isInstanceContainerRunning,
  isInstanceStopping,
  isMemoryProtectionInFlight,
  readRecentInstanceContainerLogLines,
  resolveCavesContainerRef,
  resolveInstanceContainerRef,
  runtimeMemoryEpoch,
  startContainerLogFollow,
  startManagedWorldLogFollow,
} from './container-runtime-refs'

export interface ContainerRuntimeReadyOptions extends ImagePreparationOptions {
  /** 仅安装/更新/检查更新需要 SteamCMD；桌面模式下普通运行/删除/指标只检查本地运行环境，不触发下载 */
  requireSteamcmd?: boolean
  onLogLine?: (line: string) => void
}

export async function ensureContainerRuntimeReady(options: ContainerRuntimeReadyOptions = {}): Promise<{ ok: boolean, message?: string }> {
  const { runtimeMode, nativeSteamcmdPath } = getServerContainerConfig()
  if (runtimeMode === 'embedded') {
    if (!(await isSteamcmdRuntimeReady())) {
      return { ok: false, message: '内置 SteamCMD 未就绪，请检查 /data/steamcmd 目录写权限后重试' }
    }
    return { ok: true }
  }
  if (runtimeMode === 'desktop') {
    if ((await resolveRuntimeStatus()) !== 'running') {
      return { ok: false, message: '桌面直管运行环境不可用，请检查数据目录写权限' }
    }
    if (!options.requireSteamcmd) {
      return { ok: true }
    }
    if (process.platform === 'win32') {
      const ready = await ensureWindowsSteamcmdReady({ onLogLine: options.onLogLine })
      if (!ready.ok) {
        return { ok: false, message: ready.reason || `桌面端 SteamCMD 准备失败：${nativeSteamcmdPath}` }
      }
      return { ok: true }
    }
    if (!(await isSteamcmdRuntimeReady())) {
      return { ok: false, message: `桌面端 SteamCMD 尚未准备：${nativeSteamcmdPath}` }
    }
    return { ok: true }
  }
  if (runtimeMode === 'native') {
    if ((await resolveRuntimeStatus()) !== 'running') {
      return { ok: false, message: '无法连接 systemd 用户服务管理器，请确认 bsp 用户已启用 linger 且 user bus 正常' }
    }
    if (!(await isSteamcmdRuntimeReady())) {
      return { ok: false, message: 'SteamCMD 未就绪，请检查 BSP_NATIVE_STEAMCMD_PATH 或重新运行 Native 安装器' }
    }
    return { ok: true }
  }
  if ((await resolveDockerStatus()) !== 'running') {
    return { ok: false, message: '无法连接 Docker，请确认面板已挂载 docker.sock（或 Windows 下 Docker Desktop 已启动）' }
  }
  const pullResult = await ensureSteamcmdImage(options)
  if (!pullResult.ok) {
    return {
      ok: false,
      message: `SteamCMD 镜像未就绪：${pullResult.error}。请检查网络或 panel.env 中的 BSP_STEAMCMD_IMAGE`,
    }
  }
  return { ok: true }
}

export function resolveDefaultInstanceInstallPath(instanceId: string): string {
  const { instancesRoot } = getServerContainerConfig()
  return path.join(instancesRoot, instanceId)
}

/**
 * 镜像类错误只在 Docker 模式翻译：Native 模式没有镜像，它的报错原文里带着
 * unit 诊断（systemd 的原始抱怨、unit 文件内容），必须原样透出，不能被镜像文案顶掉。
 */
function formatShardStartError(raw: string, gameDstImage: string, runtimeMode: RuntimeMode): string {
  return runtimeMode === 'docker' ? formatGameDstImageError(raw, gameDstImage) : raw
}

export async function startSingleShardContainer(
  runtime: ContainerRuntime,
  spec: ShardContainerSpec,
  gameDstImage: string,
  runtimeMode: RuntimeMode,
): Promise<{ ok: true, ref: ContainerRef, inspect: ContainerInspect } | { ok: false, message: string, ref?: ContainerRef }> {
  let ref: ContainerRef
  try {
    ref = await runtime.createShardContainer(spec)
  }
  catch (error) {
    const raw = error instanceof Error ? error.message : '创建分片运行时失败'
    return { ok: false, message: formatShardStartError(raw, gameDstImage, runtimeMode) }
  }
  try {
    await runtime.start(ref)
  }
  catch (error) {
    const raw = error instanceof Error ? error.message : '分片运行时启动失败'
    try { await runtime.remove(ref) }
    catch { return { ok: false, message: `${formatShardStartError(raw, gameDstImage, runtimeMode)}；分片清理未完成`, ref } }
    return { ok: false, message: formatShardStartError(raw, gameDstImage, runtimeMode) }
  }
  const inspect = await runtime.inspect(ref).catch(() => ({ ...ref, running: false, probeFailed: true } as ContainerInspect))
  if (inspect.runtimeIdentity) ref.runtimeIdentity = inspect.runtimeIdentity
  if (!inspect.running && !inspect.probeFailed) {
    const logTail = await readRecentContainerLogs(runtime, ref)
    const hint = logTail || '分片启动后立即退出，请检查安装目录与分片配置'
    try { await runtime.remove(ref) }
    catch { return { ok: false, message: `${hint}；分片清理未完成`, ref } }
    return { ok: false, message: hint }
  }
  return { ok: true, ref, inspect }
}

/** 启用中且内容已就绪的 Mod 数量：内存估算的直接输入 */
export async function countEnabledInstanceMods(instanceId: string): Promise<number> {
  try {
    const mods = await listInstanceMods(instanceId)
    return mods.filter(mod => mod.enabled && mod.installStatus === 'ready').length
  }
  catch {
    return 0
  }
}

async function startInstanceContainerUnlocked(
  app: FastifyInstance,
  input: {
    instanceId: string
    gameCode: string
    installPath: string
    instanceName: string
    gamePort: number | null
    source?: 'manual' | 'automatic'
    target?: 'all' | 'master' | 'caves'
  },
  task: StartupTask,
  generation: number,
): Promise<
  | { ok: true, ref: ContainerRef, displayCommand: string, completion: Promise<void> }
  | { ok: false, message: string, hostMemoryPressure?: HostMemoryPressureFailure }
> {
  const stale = () => !isCurrentStartupTask(task) || !isCurrentCavesStartGeneration(input.instanceId, generation) || memoryProtectionInFlight.has(input.instanceId)
  if (stale()) return { ok: false, message: '启动已取消' }
  const previous = await getGameInstanceById(input.instanceId)
  const reuseMaster = task.snapshot.master.state === 'ready' && task.snapshot.target !== 'master'
  if (previous?.runtimeFailureKind === 'memory_protection' && input.source !== 'manual') return { ok: false, message: '实例已因内存保护停止，需要手动检查资源后启动' }
  await changeStartupPhase(task, 'prepare')
  if (isSteamcmdAppUpdateBusy()) return { ok: false, message: '当前正在安装或更新游戏文件，请完成后再启动' }
  const settings = task.snapshot.settings ?? resolveInstanceResourceSettings()
  if (input.gameCode.trim() !== DST_APP_ID) {
    return { ok: false, message: '当前仅支持饥荒（343050）实例启动' }
  }
  const { gameDstImage, instancesRoot, runtimeMode } = getServerContainerConfig()
  let containerGameRoot = input.installPath
  let hostBinds: string[] = []
  let bindMode = 'native'
  if (runtimeMode === 'docker') {
    const docker = createDockerClient()
    const bindPlan = await resolveInstanceContainerBind(docker, input.installPath, instancesRoot)
    if (bindPlan.error) {
      return { ok: false, message: bindPlan.error }
    }
    containerGameRoot = bindPlan.containerGameRoot
    hostBinds = bindPlan.hostBinds
    bindMode = bindPlan.mode
  }
  const clusterInput = {
    instanceName: input.instanceName,
    gamePort: input.gamePort,
  }
  const masterSpec = buildDstMasterShardContainerSpec({
    instanceId: input.instanceId,
    hostInstallPath: input.installPath,
    image: gameDstImage,
    containerGameRoot,
    clusterInput,
  })
  if (!masterSpec) {
    const readiness = diagnoseDstInstallReadiness(input.installPath)
    const steamcmdImageReady = runtimeMode === 'docker'
      ? await isSteamcmdImagePresent()
      : await isSteamcmdRuntimeReady()
    return {
      ok: false,
      message: buildDstStartBlockedMessage(readiness, steamcmdImageReady, {
        instanceStatus: 'error',
      }),
    }
  }
  const shardEnabled = task.snapshot.target !== 'master' && readClusterShardEnabledFromInstall(input.installPath)
  if (shardEnabled && !isCavesShardConfigured(input.installPath)) {
    await withDstPortOperation(LOCAL_NODE_ID, async () => ensureDstCavesShardConfig(input.installPath, input.gamePort ?? undefined))
    try {
      // 洞穴目录新建后需重写 Caves modoverrides（与启动前全量 sync 条件不同）
      await syncInstanceModFilesFromDb(input.instanceId, input.installPath)
    }
    catch (error) {
      const message = error instanceof Error ? error.message : '同步 Mod 配置失败'
      return { ok: false, message }
    }
  }
  const cavesConfigured = shardEnabled && isCavesShardConfigured(input.installPath)
  const runtimeForGuard = getContainerRuntime()
  const host = await sampleHostResources(runtimeForGuard)
  const memoryPressure = assessHostMemoryForHeavyOperation('dst-container-start', {
    shardCount: reuseMaster ? 1 : cavesConfigured ? 2 : 1,
    modCount: await countEnabledInstanceMods(input.instanceId),
    memoryCapMb: reuseMaster ? settings.cavesMemoryMb : settings.masterMemoryMb,
    measuredDemandMb: reuseMaster ? task.snapshot.planningDemand?.cavesMb : measuredStartupDemand(previous?.lastStartupReport, cavesConfigured),
  }, host ? hostGuardReading(host) : undefined)
  await recordStartupSwapAdvice(task, host, memoryPressure.requiredMb)
  if (!memoryPressure.ok) {
    return { ok: false, message: memoryPressure.detail, hostMemoryPressure: memoryPressure }
  }
  if (memoryPressure.warning) {
    instanceConsoleLogStore.appendSystem(input.instanceId, `内存提示：${memoryPressure.warning.summary}`)
  }
  if (shardEnabled && !cavesConfigured) {
    return { ok: false, message: '已开启洞穴分片但无法准备洞穴配置，请检查安装目录权限后重试' }
  }
  const masterFields = readMasterServerIniFields(input.installPath, input.gamePort)
  const cavesFields = shardEnabled && cavesConfigured
    ? readCavesServerIniFields(input.installPath)
    : null
  const reservedPorts = await collectReservedDstPortsOnNode(LOCAL_NODE_ID, input.instanceId, {
    onlyRunning: true,
  })
  const portError = await validateShardPortsForStart(reuseMaster ? null : masterFields, cavesFields, {
    reservedPorts,
  })
  if (portError) {
    return { ok: false, message: portError }
  }
  let cavesSpec: ShardContainerSpec | undefined
  if (shardEnabled && cavesConfigured) {
    cavesSpec = buildDstCavesShardContainerSpec({
      instanceId: input.instanceId,
      hostInstallPath: input.installPath,
      image: gameDstImage,
      containerGameRoot,
      clusterInput,
    })
    if (!cavesSpec) {
      return { ok: false, message: '无法构建洞穴分片运行规格，请检查游戏文件是否完整' }
    }
  }
  if (runtimeMode === 'docker') {
    app.log.info({ gameDstImage, bindMode, hostBinds, shardEnabled }, '确保 DST 运行镜像可用')
    const imagePull = await pullGameDstImage()
    if (!imagePull.ok) {
      return { ok: false, message: imagePull.error }
    }
    masterSpec.hostBinds = hostBinds
    if (cavesSpec) {
      cavesSpec.hostBinds = hostBinds
    }
  }
  else {
    const startRuntimeLabel = runtimeMode === 'embedded'
      ? '使用单容器嵌入式子进程运行 DST'
      : runtimeMode === 'desktop'
        ? '使用桌面端直管子进程运行 DST'
        : '使用 Native systemd 运行 DST'
    app.log.info(
      { runtimeMode, installPath: input.installPath, shardEnabled },
      startRuntimeLabel,
    )
  }
  const runtime = getContainerRuntime()
  let shardNetworkName: string | undefined
  if (readClusterShardEnabledFromInstall(input.installPath)) {
    const interconnectChanged = reuseMaster
      ? false
      : runtimeMode === 'docker'
        ? ensureDockerShardInterconnectConfig(input.installPath, input.instanceId)
        : ensureNativeShardInterconnectConfig(input.installPath)
    if (interconnectChanged) {
      instanceConsoleLogStore.appendSystem(
        input.instanceId,
        '已自动配置地上与洞穴互联地址',
      )
    }
    shardNetworkName = await runtime.ensureShardNetwork(input.instanceId)
    masterSpec.networkName = shardNetworkName
    if (cavesSpec) {
      cavesSpec.networkName = shardNetworkName
    }
  }
  if (stale()) return { ok: false, message: '启动已取消' }
  if (host?.budget.state === 'protected') {
    masterSpec.memoryParent = DST_MEMORY_SLICE
    if (cavesSpec) cavesSpec.memoryParent = DST_MEMORY_SLICE
  }
  else if (!isPanelManagedProcessRuntimeMode(runtimeMode)) {
    instanceConsoleLogStore.appendSystem(input.instanceId, host?.budget.message ?? '共享内存保护无法核验，按现有配置启动')
  }
  masterSpec.resourceLimits = resolveDstContainerResourceLimits({ memory: (settings.masterMemoryMb ?? 0) * 1024 * 1024 }) ?? { memory: 0 }
  if (cavesSpec) cavesSpec.resourceLimits = resolveDstContainerResourceLimits({ memory: (settings.cavesMemoryMb ?? 0) * 1024 * 1024 }) ?? { memory: 0 }
  const startedAt = reuseMaster ? task.snapshot.master.startedAt ?? previous?.runtimeStartedAt ?? task.snapshot.startedAt : new Date().toISOString()
  if (!reuseMaster) task.snapshot.master.startedAt = startedAt
  await changeStartupPhase(task, reuseMaster ? 'caves_loading' : 'master_loading', new Date(Date.now() + settings.shardReadyWaitSec * 1000).toISOString())
  if (stale()) return { ok: false, message: '启动已取消' }
  const existingMaster = reuseMaster ? await runtime.findByName(masterSpec.name) : undefined
  if (reuseMaster && !existingMaster) {
    task.snapshot.master.state = 'failed'
    task.snapshot.master.readyAt = null
    return { ok: false, message: '主世界已退出，请先启动主世界' }
  }
  const masterStart = existingMaster ? { ok: true as const, ref: existingMaster, inspect: await runtime.inspect(existingMaster) } : await startSingleShardContainer(runtime, masterSpec, gameDstImage, runtimeMode)
  if (stale()) {
    if (masterStart.ok && !reuseMaster) await stopAndRemoveShard(runtime, masterStart.ref, input.instanceId)
    return { ok: false, message: '启动已取消' }
  }
  if (!masterStart.ok) {
    if (masterStart.ref) task.snapshot.master.cleanupCompleted = false
    return { ok: false, message: `主世界：${masterStart.message}` }
  }
  const ref = masterStart.ref
  if (reuseMaster && !masterStart.inspect.probeFailed) {
    if (!masterStart.inspect.running || masterStart.inspect.restarting) {
      task.snapshot.master.state = 'failed'
      task.snapshot.master.readyAt = null
      return { ok: false, message: '主世界已退出，请先启动主世界' }
    }
    if (task.snapshot.master.resources?.runtimeIdentity && masterStart.inspect.runtimeIdentity && task.snapshot.master.resources.runtimeIdentity !== masterStart.inspect.runtimeIdentity) return { ok: false, message: '主世界运行轮次已变化，请刷新后重试' }
  }
  delete task.snapshot.protectionStop
  if (!reuseMaster) task.snapshot.master.restartBaseline = masterStart.inspect.probeFailed ? null : masterStart.inspect.restarts ?? 0
  await persistStartupTask(task)
  const displayCommand = masterSpec.cmd.join(' ')
  await updateGameInstanceRuntime(input.instanceId, {
    status: 'running',
    containerId: ref.id,
    ...(!reuseMaster ? { runtimePid: null, runtimeStartedAt: startedAt, lastCommand: displayCommand, lastExitCode: null, runtimeReadyAt: null, unexpectedExitAt: null } : {}),
    lastError: null,
    runtimeWarning: null,
    runtimeFailureKind: null,
    whereStartupTaskId: task.snapshot.taskId,
  })
  app.log.info({
    instanceId: input.instanceId,
    containerId: ref.id,
    name: ref.name,
    command: displayCommand,
    shardEnabled,
  }, '实例运行时已启动')
  if (!reuseMaster) startShardLogFollow(input.instanceId, ref, 'master')
  if (!reuseMaster) {
    void reportLoadedModsAfterStart({
      instanceId: input.instanceId,
      installPath: input.installPath,
      signal: task.controller.signal,
    }).catch((error) => {
      app.log.warn({ instanceId: input.instanceId, err: error }, 'Mod 加载情况上报失败')
    })
  }

  instanceConsoleLogStore.appendSystem(input.instanceId, reuseMaster
    ? '主世界已就绪，正在启动洞穴分片'
    : cavesSpec
      ? '主世界正在加载，就绪后再启动洞穴分片'
      : '主世界正在加载，等待游戏确认就绪', 'master')
  const completion = startCavesAfterMasterReady(app, {
    instanceId: input.instanceId,
    installPath: input.installPath,
    masterRef: ref,
    cavesSpec,
    generation,
    baselineRestarts: task.snapshot.master.restartBaseline ?? null,
    startedAt,
    task,
    startCaves: cavesSpec
      ? async () => {
          const caveHost = await sampleHostResources(runtime)
          const pressure = assessHostMemoryForHeavyOperation('dst-container-start', {
            shardCount: 1,
            modCount: await countEnabledInstanceMods(input.instanceId),
            memoryCapMb: settings.cavesMemoryMb,
            measuredDemandMb: previous?.lastStartupReport?.planningDemand?.cavesMb ?? previous?.lastStartupReport?.caves.memoryAndSwapPeakMb,
          }, caveHost ? hostGuardReading(caveHost) : undefined)
          await recordStartupSwapAdvice(task, caveHost, pressure.requiredMb)
          if (!pressure.ok) return { ok: false as const, message: pressure.detail }
          task.snapshot.caves.startedAt = new Date().toISOString()
          await persistStartupTask(task)
          if (stale()) return { ok: false as const, message: '启动已取消' }
          const result = await startSingleShardContainer(runtime, cavesSpec, gameDstImage, runtimeMode)
          if (result.ok && stale()) {
            await stopAndRemoveShard(runtime, result.ref, input.instanceId)
            return { ok: false as const, message: '启动已取消' }
          }
          if (result.ok) {
            delete task.snapshot.caves.protectionStop
            delete task.snapshot.caves.cleanupCompleted
            task.snapshot.caves.diagnosis = null
            startShardLogFollow(input.instanceId, result.ref, 'caves')
          }
          return result.ok
            ? { ok: true as const, ref: result.ref, baselineRestarts: result.inspect.probeFailed ? null : result.inspect.restarts ?? 0 }
            : { ok: false as const, message: `洞穴：${result.message}`, ref: result.ref }
        }
      : undefined,
  })
  return { ok: true, ref, displayCommand, completion }
}

export async function startCavesAfterMasterReady(
  app: FastifyInstance,
  input: {
    instanceId: string
    installPath: string
    masterRef: ContainerRef
    cavesSpec?: ShardContainerSpec
    generation: number
    baselineRestarts: number | null
    startedAt: string
    task?: StartupTask
    cavesRef?: ContainerRef
    startCaves?: () => Promise<{ ok: true, ref: ContainerRef, baselineRestarts?: number | null } | { ok: false, message: string, ref?: ContainerRef }>
  },
): Promise<void> {
  const stale = () => !isCurrentCavesStartGeneration(input.instanceId, input.generation)
  if (stale()) return
  const task = input.task ?? createStartupTask(input.instanceId)
  task.snapshot.settings ??= resolveInstanceResourceSettings()
  if (!input.task) await persistStartupTask(task)
  const runtime = getContainerRuntime()
  let publicLobby = false
  try {
    const { clusterIniPath } = resolveClusterPaths(input.installPath)
    publicLobby = parseClusterIni(fs.readFileSync(clusterIniPath, 'utf8')).fields.networkMode === 'public'
  }
  catch { /* 启动按原配置继续，缺少可靠的联网模式时不判定大厅注册。 */ }
  await runStartupMonitor(app, {
    ...input,
    task,
    runtime,
    publicLobby,
    masterLogPath: path.join(resolveClusterPaths(input.installPath).clusterRoot, 'Master', 'server_log.txt'),
    waitSec: task.snapshot.settings.shardReadyWaitSec,
    isCancelled: stale,
    startupFailure: shard => findShardStartupFailure(input.instanceId, input.installPath, task.snapshot[shard ?? 'master'].startedAt ?? input.startedAt, shard),
    runtimeFatalFailure: shard => findShardRuntimeFatalFailure(input.instanceId, input.installPath, task.snapshot[shard ?? 'master'].startedAt ?? input.startedAt, shard),
    probe: (ref, shard, remoteShardId, context) => queryStartupShard(ref, input.instanceId, shard, context.signal, remoteShardId, context.deadline),
    protectOom: async (shard) => {
      const current = await getGameInstanceById(input.instanceId)
      if (!current || stale() || !isCurrentStartupTask(task)) return
      await protectInstanceMemory(app, current, {
        code: 'oom',
        message: shard === 'caves' ? '洞穴发生 OOM，已保护停止洞穴，主世界继续运行' : '主世界发生 OOM，已保护停止实例',
        master: task.snapshot.master.resources ?? null,
        caves: task.snapshot.caves.resources ?? null,
        host: await sampleHostResources(runtime),
      }, shard === 'caves' ? undefined : [input.masterRef], shard === 'caves' ? 'caves' : 'instance')
    },
    cleanup: async (refs) => {
      if (stale() || !isCurrentStartupTask(task)) return
      for (const ref of refs) {
        const shard = ref.id === input.masterRef.id ? 'master' : 'caves'
        ref.runtimeIdentity ??= task.snapshot[shard].resources?.runtimeIdentity ?? undefined
        stopShardLogFollow(input.instanceId, shard)
      }
      const removed = await Promise.all(refs.map(ref => stopAndRemoveShard(runtime, ref, input.instanceId, () => stale() || !isCurrentStartupTask(task))))
      if (removed.some(value => !value)) throw new Error('分片清理未完成，保留上一轮引用')
      if (stale() || !isCurrentStartupTask(task)) return
      const remaining = await Promise.all([runtime.findByName(buildMasterContainerName(input.instanceId)), runtime.findByName(buildCavesContainerName(input.instanceId))])
      if (stale() || !isCurrentStartupTask(task)) return
      if (remaining.every(ref => !ref)) await runtime.removeShardNetwork(input.instanceId)
      for (const ref of refs) shardLogProbeCache.delete(input.instanceId + (ref.id === input.masterRef.id ? ':master' : ':caves'))
    },
  })
}

async function failPreparation(app: FastifyInstance, task: StartupTask, message: string, code = 'prepare_failed') {
  if (!isCurrentStartupTask(task)) return
  task.snapshot.diagnosis = {
    code,
    message: code === 'host_memory_pressure'
      ? '宿主机内存与 swap 余量不足，请按通知中的服务器命令处理后重试'
      : code === 'probe_unavailable'
        ? '运行时查询通道不可用，已超过原启动期限'
        : '启动准备失败，请检查服务器配置与控制台',
  }
  const keepMaster = task.snapshot.master.state === 'ready'
  task.snapshot[keepMaster ? 'caves' : 'master'].state = 'failed'
  task.snapshot[keepMaster ? 'caves' : 'master'].diagnosis = { code, message }
  task.snapshot[keepMaster ? 'caves' : 'master'].cleanupCompleted ??= true
  await changeStartupPhase(task, 'failed')
  if (!isCurrentStartupTask(task)) return
  instanceConsoleLogStore.appendSystem(task.instanceId, `启动失败：${message}`)
  await updateGameInstanceRuntime(task.instanceId, {
    status: keepMaster ? 'running' : 'error',
    lastError: message,
    lastErrorPhase: 'runtime',
    runtimeWarning: message,
    ...(!keepMaster ? { runtimeReadyAt: null } : {}),
    whereStartupTaskId: task.snapshot.taskId,
  })
  app.log.warn({ instanceId: task.instanceId }, message)
}

async function queuePreparedStartRun(app: FastifyInstance, input: Parameters<typeof startInstanceContainerUnlocked>[1], task: StartupTask, generation: number) {
  try {
    const result = await withInstanceContentActivity(input.instanceId, () => startInstanceContainerUnlocked(app, input, task, generation))
    if (result.ok) await result.completion
    else await failPreparation(app, task, result.message, result.hostMemoryPressure ? 'host_memory_pressure' : 'prepare_failed')
  }
  catch (error) { await failPreparation(app, task, error instanceof Error ? error.message : '启动准备失败') }
}

function queuePreparedStart(app: FastifyInstance, input: Parameters<typeof startInstanceContainerUnlocked>[1], task: StartupTask, generation: number) {
  enqueueStartupTask(task, () => queuePreparedStartRun(app, input, task, generation))
}

const acceptingStarts = new Set<string>()
export async function startInstanceContainer(app: FastifyInstance, input: Parameters<typeof startInstanceContainerUnlocked>[1]) {
  if (acceptingStarts.has(input.instanceId)) return { ok: false as const, message: '该实例正在受理启动请求' }
  acceptingStarts.add(input.instanceId)
  try { return await acceptInstanceStart(app, input) }
  finally { acceptingStarts.delete(input.instanceId) }
}

async function acceptInstanceStart(app: FastifyInstance, input: Parameters<typeof startInstanceContainerUnlocked>[1]): Promise<
  { ok: true, accepted: true, taskId: string } | { ok: false, message: string }
> {
  const observedGeneration = cavesStartGenerations.get(input.instanceId) ?? 0
  const cancelled = () => !isCurrentCavesStartGeneration(input.instanceId, observedGeneration) || memoryProtectionInFlight.has(input.instanceId)
  if (startupIsActive(currentStartupTask(input.instanceId)?.snapshot)) return { ok: false, message: '该实例正在排队或启动中' }
  const instance = await getGameInstanceById(input.instanceId)
  if (!instance) return { ok: false, message: '实例不存在' }
  if (memoryProtectionInFlight.has(input.instanceId)) return { ok: false, message: '内存保护正在清理分片，请稍后再试' }
  if (instance.runtimeFailureKind === 'memory_protection') {
    if (input.source !== 'manual') return { ok: false, message: '内存保护停止后只能由用户手动启动或重启' }
    if (!instance.lastStartupReport?.protectionStop?.cleanupCompleted) return { ok: false, message: '保护停机清理未完成，请先再次停止实例' }
  }
  if (hasInstanceWorldManifest(input.installPath) || instance.lastStartupReport?.worlds) {
    if (input.target && input.target !== 'all') return { ok: false, message: '多世界实例请使用启动全部世界' }
    try {
      const worlds = readStartupWorlds(instance)
      const blocked = await checkWorldStart(instance, worlds, input.source === 'manual')
      if (blocked) return { ok: false, message: blocked }
      if (cancelled()) return { ok: false, message: '启动请求已取消' }
      const generation = bumpCavesStartGeneration(instance.id)
      const task = createStartupTask(instance.id)
      task.snapshot.target = 'all'
      task.snapshot.settings = resolveInstanceResourceSettings(instance.resourceConfig)
      initializeStartupWorlds(task, worlds)
      await persistStartupTask(task)
      if (instance.runtimeFailureKind === 'memory_protection') {
        await updateGameInstanceRuntime(instance.id, {
          runtimeFailureKind: null,
          runtimeWarning: null,
          whereStartupTaskId: task.snapshot.taskId,
        })
      }
      queueManagedWorldStart(app, instance, task, generation)
      return { ok: true, accepted: true, taskId: task.snapshot.taskId }
    }
    catch (error) { return { ok: false, message: error instanceof Error ? error.message : '无法核对世界清单' } }
  }
  try { assertLegacyWorldLayout(input.installPath) }
  catch (error) { return { ok: false, message: error instanceof Error ? error.message : '无法核对世界清单' } }
  const target = input.target ?? 'all'
  const runtime = getContainerRuntime()
  const masterRef = await runtime.findByName(buildMasterContainerName(instance.id))
  const masterInspect = masterRef ? await runtime.inspect(masterRef) : null
  if (masterInspect?.probeFailed) return { ok: false, message: '无法确认主世界状态，请稍后重试' }
  const reuseMaster = masterInspect?.running === true && !masterInspect.restarting
  if (target === 'master' && reuseMaster) return { ok: false, message: '主世界已经运行' }
  if (target === 'caves' && !reuseMaster) return { ok: false, message: '请先启动主世界并等待就绪' }
  if (target !== 'master' && !readClusterShardEnabledFromInstall(input.installPath) && target === 'caves') return { ok: false, message: '尚未开启洞穴' }
  const caveLock = instance.lastStartupReport?.caves.protectionStop
  if (instance.lastStartupReport?.master.cleanupCompleted === false) return { ok: false, message: '主世界清理未完成，请先停止实例完成清理' }
  if (target !== 'master' && caveLock && input.source !== 'manual') return { ok: false, message: '洞穴已内存保护停止，只能手动启动或重启' }
  if (target !== 'master' && (caveLock?.cleanupCompleted === false || instance.lastStartupReport?.caves.cleanupCompleted === false)) return { ok: false, message: '洞穴清理未完成，请先停止实例完成清理' }
  if (reuseMaster) {
    await ensureInstanceContainerLogFollow(instance.id)
    const probe = await queryStartupShard(masterRef!, instance.id, 'master', new AbortController().signal)
    if (!probe?.worldReady) return { ok: false, message: '尚未确认主世界就绪，请稍后重试' }
    const cavesRef = await runtime.findByName(buildCavesContainerName(instance.id))
    if (cavesRef) {
      const caveInspect = await runtime.inspect(cavesRef)
      if (caveInspect.probeFailed || caveInspect.running) return { ok: false, message: '洞穴已经运行或状态暂时未知，请刷新后重试' }
      if (cancelled()) return { ok: false, message: '启动请求已取消' }
      if (caveInspect.runtimeIdentity) cavesRef.runtimeIdentity = caveInspect.runtimeIdentity
      if (!await stopAndRemoveShard(runtime, cavesRef, instance.id, cancelled)) return { ok: false, message: '洞穴清理未完成，请先停止实例完成清理' }
    }
  }
  if (instance.runtimeFailureKind === 'memory_protection') {
    if (input.source !== 'manual') return { ok: false, message: '内存保护停止后只能由用户手动启动或重启' }
    if (!instance.lastStartupReport?.protectionStop?.cleanupCompleted) return { ok: false, message: '保护停机清理未完成，请先再次停止实例' }
    const checkRuntime = getContainerRuntime()
    for (const name of [buildMasterContainerName(instance.id), buildCavesContainerName(instance.id)]) {
      const ref = await checkRuntime.findByName(name)
      if (ref) return { ok: false, message: '仍存在上一轮分片，请先停止并完成清理' }
    }
  }
  if (cancelled()) return { ok: false, message: '启动请求已取消' }
  const generation = bumpCavesStartGeneration(input.instanceId, reuseMaster ? 'caves' : target)
  const task = createStartupTask(input.instanceId)
  task.snapshot.target = target
  if (reuseMaster) {
    task.snapshot.master = structuredClone(instance.lastStartupReport?.master ?? { state: 'ready', memoryPeakMb: null })
    task.snapshot.master.state = 'ready'
    task.snapshot.master.startedAt ??= masterInspect?.startedAt ?? instance.runtimeStartedAt ?? task.snapshot.startedAt
    task.snapshot.master.readyAt ??= instance.runtimeReadyAt
    task.snapshot.master.restartBaseline ??= masterInspect?.restarts ?? null
    const resources = await sampleRuntimeResources(runtime, masterRef!)
    if (resources) {
      if (task.snapshot.master.resources?.runtimeIdentity && resources.runtimeIdentity && task.snapshot.master.resources.runtimeIdentity !== resources.runtimeIdentity) {
        task.snapshot.master = {
          state: 'ready',
          startedAt: masterInspect?.startedAt ?? task.snapshot.startedAt,
          readyAt: instance.runtimeReadyAt,
          memoryPeakMb: null,
          restartBaseline: masterInspect?.restarts ?? null,
        }
      }
      task.snapshot.master.resources = resources
      if (resources.runtimeIdentity !== task.snapshot.master.resourceBaseline?.runtimeIdentity) task.snapshot.master.resourceBaseline = resources
    }
  }
  task.snapshot.planningDemand = {
    masterMb: instance.lastStartupReport?.master.memoryAndSwapPeakMb ?? instance.lastStartupReport?.planningDemand?.masterMb ?? null,
    cavesMb: instance.lastStartupReport?.caves.memoryAndSwapPeakMb ?? instance.lastStartupReport?.planningDemand?.cavesMb ?? null,
  }
  if (instance.runtimeFailureKind === 'memory_protection' && instance.lastStartupReport?.protectionStop) task.snapshot.protectionStop = structuredClone(instance.lastStartupReport.protectionStop)
  task.snapshot.settings = resolveInstanceResourceSettings(instance.resourceConfig)
  task.snapshot.caves.state = readClusterShardEnabledFromInstall(input.installPath) ? target === 'master' ? 'stopped' : 'pending' : 'disabled'
  if (target === 'master' && instance.lastStartupReport?.caves) task.snapshot.caves = structuredClone(instance.lastStartupReport.caves)
  if (caveLock) task.snapshot.caves.protectionStop = structuredClone(caveLock)
  await persistStartupTask(task)
  queuePreparedStart(app, input, task, generation)
  return { ok: true, accepted: true, taskId: task.snapshot.taskId }
}

function queueManagedWorldStart(app: FastifyInstance, instance: DbGameInstance, task: StartupTask, generation: number) {
  enqueueStartupTask(task, async () => {
    await withInstanceContentActivity(instance.id, () => runPreparedWorldStart(app, instance, task, {
      cancelled: () => !isCurrentCavesStartGeneration(instance.id, generation) || memoryProtectionInFlight.has(instance.id),
      probe: (ref, id, remote, context) => queryStartupShard(ref, instance.id, id, context.signal, remote, context.deadline),
      startupFailure: world => findManagedWorldStartupFailure(instance.id, instance.installPath!, world, task.snapshot.worlds?.[world.id]?.startedAt),
      runtimeFatalFailure: world => findManagedWorldRuntimeFatalFailure(instance.id, instance.installPath!, world, task.snapshot.worlds?.[world.id]?.startedAt),
      protectOom: async (id) => {
        const current = await getGameInstanceById(instance.id)
        if (!current || !isCurrentCavesStartGeneration(instance.id, generation)) return
        const worlds = task.snapshot.worlds!
        await protectInstanceMemory(app, current, {
          code: 'oom',
          message: `${worlds[id]!.displayName}发生 OOM，已保护停止${worlds[id]!.role === 'master' ? '全部世界' : '该世界'}`,
          master: task.snapshot.master.resources ?? null,
          caves: task.snapshot.caves.resources ?? null,
          worlds: Object.fromEntries(Object.entries(worlds).map(([key, world]) => [key, world.resources ?? null])),
          host: await sampleHostResources(getContainerRuntime()),
        }, undefined, worlds[id]!.role === 'master' ? 'instance' : { worldId: id })
      },
      onStarted: (world, ref) => startManagedWorldLogFollow(instance.id, ref, world),
    }))
    if (isCurrentCavesStartGeneration(instance.id, generation)) {
      const ready = Object.entries(task.snapshot.worlds ?? {}).filter(([, world]) => world.enabled && world.state === 'ready').map(([id]) => id)
      const current = await getGameInstanceById(instance.id)
      if (current?.lastStartupReport?.taskId === task.snapshot.taskId) void scheduleWorldSeedProbes(current, ready)
    }
  })
}

/** 面板重启后继续原来的等待预算，不能再给卡住的世界一个完整的新超时。 */
export async function recoverInstanceStartup(app: FastifyInstance, instance: NonNullable<Awaited<ReturnType<typeof getGameInstanceById>>>) {
  if (instance.runtimeFailureKind === 'memory_protection' || (instance.lastStartupReport?.caves.protectionStop && instance.lastStartupReport.target !== 'master')) return
  const report = instance.lastStartupReport
  if (currentStartupTask(instance.id) || !startupIsActive(report) || !report || !instance.installPath || instance.nodeId !== LOCAL_NODE_ID) return
  const generation = bumpCavesStartGeneration(instance.id, report.target ?? 'all')
  const task = createStartupTask(instance.id, report)
  task.snapshot.settings ??= resolveInstanceResourceSettings(instance.resourceConfig)
  if (report.worlds) {
    queueManagedWorldStart(app, instance, task, generation)
    return
  }
  if (report.phase === 'queued') {
    queuePreparedStart(app, { instanceId: instance.id, gameCode: instance.gameCode, installPath: instance.installPath, instanceName: instance.name, gamePort: instance.gamePort }, task, generation)
    return
  }
  enqueueStartupTask(task, async () => {
    try {
      const runtime = getContainerRuntime()
      const masterRef = await runtime.findByName(buildMasterContainerName(instance.id))
      if (!isCurrentStartupTask(task)) return
      if (report.phase === 'prepare' && !masterRef) {
        await queuePreparedStartRun(app, { instanceId: instance.id, gameCode: instance.gameCode, installPath: instance.installPath!, instanceName: instance.name, gamePort: instance.gamePort }, task, generation)
        return
      }
      if (!masterRef) {
        task.snapshot.master.state = 'failed'
        await failPreparation(app, task, '原启动任务的主世界已不存在')
        return
      }
      if (report.phase === 'prepare') {
        task.snapshot.phase = 'master_loading'
        task.snapshot.phaseStartedAt = instance.runtimeStartedAt ?? report.phaseStartedAt
        task.snapshot.phaseDeadlineAt = new Date(Date.parse(task.snapshot.phaseStartedAt) + task.snapshot.settings!.shardReadyWaitSec * 1000).toISOString()
        await persistStartupTask(task)
      }
      await ensureInstanceContainerLogFollow(instance.id)
      const wantsCaves = report.target !== 'master' && report.caves.state !== 'disabled' && report.caves.state !== 'stopped'
      const cavesRef = wantsCaves ? await runtime.findByName(buildCavesContainerName(instance.id)) : undefined
      const { runtimeMode, gameDstImage, instancesRoot } = getServerContainerConfig()
      const installPath = instance.installPath!
      let containerGameRoot = installPath
      let hostBinds: string[] | undefined
      const needsCavesStart = wantsCaves && !cavesRef
      if (runtimeMode === 'docker' && needsCavesStart) {
        const plan = await resolveInstanceContainerBind(createDockerClient(), installPath, instancesRoot)
        if (plan.error) throw new Error(plan.error)
        containerGameRoot = plan.containerGameRoot
        hostBinds = plan.hostBinds
      }
      const cavesSpec = needsCavesStart
        ? buildDstCavesShardContainerSpec({
            instanceId: instance.id,
            hostInstallPath: installPath,
            containerGameRoot,
            image: gameDstImage,
            clusterInput: { instanceName: instance.name, gamePort: instance.gamePort },
          })
        : undefined
      if (needsCavesStart && !cavesSpec) throw new Error('无法恢复洞穴启动配置')
      if (cavesSpec) {
        cavesSpec.hostBinds = hostBinds
        cavesSpec.networkName = await runtime.ensureShardNetwork(instance.id)
        cavesSpec.resourceLimits = resolveDstContainerResourceLimits({ memory: (task.snapshot.settings!.cavesMemoryMb ?? 0) * 1024 * 1024 }) ?? { memory: 0 }
        const host = await sampleHostResources(runtime)
        const master = await runtime.resourceSnapshot?.(masterRef)
        if (host?.budget.state === 'protected' && master?.memoryParent === DST_MEMORY_SLICE) cavesSpec.memoryParent = DST_MEMORY_SLICE
      }
      await startCavesAfterMasterReady(app, {
        instanceId: instance.id,
        installPath,
        masterRef,
        generation,
        task,
        cavesRef,
        baselineRestarts: report.master.restartBaseline ?? report.master.resources?.restarts ?? null,
        startedAt: instance.runtimeStartedAt ?? report.startedAt,
        startCaves: cavesSpec
          ? async () => {
              const host = await sampleHostResources(runtime)
              const pressure = assessHostMemoryForHeavyOperation('dst-container-start', {
                shardCount: 1,
                modCount: await countEnabledInstanceMods(instance.id),
                memoryCapMb: task.snapshot.settings!.cavesMemoryMb,
                measuredDemandMb: report.planningDemand?.cavesMb,
              }, host ? hostGuardReading(host) : undefined)
              await recordStartupSwapAdvice(task, host, pressure.requiredMb)
              if (!pressure.ok) return { ok: false as const, message: pressure.detail }
              if (!isCurrentStartupTask(task)) return { ok: false as const, message: '启动已取消' }
              task.snapshot.caves.startedAt = new Date().toISOString()
              await persistStartupTask(task)
              const result = await startSingleShardContainer(runtime, cavesSpec, gameDstImage, runtimeMode)
              if (result.ok && !isCurrentStartupTask(task)) {
                await stopAndRemoveShard(runtime, result.ref, instance.id)
                return { ok: false as const, message: '启动已取消' }
              }
              if (result.ok) startShardLogFollow(instance.id, result.ref, 'caves')
              return result.ok
                ? { ok: true as const, ref: result.ref, baselineRestarts: result.inspect.probeFailed ? null : result.inspect.restarts ?? 0 }
                : { ok: false as const, message: result.message, ref: result.ref }
            }
          : undefined,
      })
    }
    catch (error) {
      app.log.warn({ instanceId: instance.id, err: error }, '恢复启动任务时探测不可用')
      if (isCurrentStartupTask(task)) {
        task.snapshot.diagnosis = { code: 'probe_unavailable', message: '运行时探测暂不可用，保留原启动期限' }
        await persistStartupTask(task)
        if (task.snapshot.phaseDeadlineAt && Date.now() >= Date.parse(task.snapshot.phaseDeadlineAt)) {
          await failPreparation(app, task, '已超过原启动期限，运行时查询通道不可用；请恢复运行时后停止或重启实例', 'probe_unavailable')
        }
        else releaseStartupTask(task)
      }
    }
  })
}
