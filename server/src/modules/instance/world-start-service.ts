import fs from 'node:fs'
import type { FastifyInstance } from 'fastify'
import type { DbGameInstance } from '../../shared/db'
import type { ContainerRef } from '../../infra/container/types'
import type { InstanceStartupDiagnosis } from '../../../../shared/contracts/instance-resources'
import type { WorldDefinition } from '../../../../shared/contracts/world'
import { worldDefinitionSchema } from '../../../../shared/contracts/world'
import { getContainerRuntime, pullGameDstImage } from '../../infra/container'
import { isDirectProcessRuntimeMode } from '../../shared/config'
import { getServerContainerConfig } from '../../shared/config/container'
import { createDockerClient } from '../../infra/docker-connect'
import { resolveInstanceContainerBind } from '../../infra/container/steamcmd-install-bind'
import { readInstanceWorldRegistry, resolveWorldDirectory, validateWorldManifestOnDisk } from '../../infra/game-adapter/dst/world-registry'
import path from 'node:path'
import { readServerIni } from '../../infra/game-adapter/dst/server-ini'
import { validateDstNetworkGamePort } from '../../infra/game-adapter/dst/constants'
import { buildDstWorldContainerSpec } from '../../infra/game-adapter/dst/runtime-spec'
import { resolveClusterPaths } from '../../infra/game-adapter/dst/cluster-service'
import { parseClusterIni } from '../../infra/game-adapter/dst/cluster-ini'
import { ensureDockerShardInterconnectConfig, ensureNativeShardInterconnectConfig } from '../../infra/game-adapter/dst/shard-network-config'
import { findHostUdpPortConflicts, formatCrossInstancePortConflictMessage, formatPortConflictMessage } from '../../infra/game-adapter/dst/port-conflict'
import { isSteamcmdAppUpdateBusy } from '../../infra/container/steamcmd-app-update-queue'
import { listInstanceMods, updateGameInstanceRuntime } from '../../shared/db'
import { syncInstanceModFilesFromDb } from '../mod/mod-file-sync-service'
import { collectReservedDstPortsOnNode } from './dst-port-service'
import { changeStartupPhase, initializeStartupWorlds, isCurrentStartupTask, persistStartupTask, releaseStartupTask, type StartupTask } from './startup-state'
import { findRecordedWorldRef } from './world-runtime-state'
import { runWorldStartup, resolveWorldStartupSettings } from './world-startup'

export function readStartupWorlds(instance: DbGameInstance): WorldDefinition[] {
  if (!instance.installPath || instance.gameCode.trim() !== '343050') throw new Error('多世界启动需要已安装的饥荒实例')
  const registry = readInstanceWorldRegistry(instance.id, instance.installPath)
  if (registry.source !== 'manifest') throw new Error('请先建立世界清单')
  return validateWorldManifestOnDisk(instance.installPath, { version: 1,
    worlds: registry.worlds.map(world => worldDefinitionSchema.strip().parse(world)) }).worlds
}

/** 接受请求前只读核对；部分运行的集群必须先整组停止，避免覆盖既有运行身份。 */
export async function checkWorldStart(instance: DbGameInstance, worlds: WorldDefinition[], manual: boolean): Promise<string | undefined> {
  const runtime = getContainerRuntime()
  const ids = new Set([...worlds.map(world => world.id), ...Object.keys(instance.lastStartupReport?.worlds ?? {}), 'master', 'caves'])
  for (const id of ids) {
    const previous = instance.lastStartupReport?.worlds?.[id]
    if (previous?.creationPending) return '世界仍在创建，请先停止实例并等待清理'
    if (previous?.protectionStop && !manual) return '世界已内存保护停止，需要用户手动启动或重启'
    const ref = await findRecordedWorldRef(runtime, instance.id, id, previous)
    if (ref) return '仍存在世界运行资源，请先停止实例后启动全部世界'
    if (previous?.cleanupCompleted === false) return '世界清理未完成，请先停止实例'
  }
}

/** 复用公共启动队列与内容锁；恢复已有进程时不重写它们正在使用的配置。 */
export async function runPreparedWorldStart(app: FastifyInstance, instance: DbGameInstance, task: StartupTask, hooks: {
  cancelled: () => boolean
  probe: Parameters<typeof runWorldStartup>[1]['probe']
  startupFailure: (world: WorldDefinition) => InstanceStartupDiagnosis | null
  runtimeFatalFailure: (world: WorldDefinition) => InstanceStartupDiagnosis | null
  protectOom: (worldId: string) => Promise<void>
  onStarted: (world: WorldDefinition, ref: ContainerRef) => void
}) {
  const runtime = getContainerRuntime()
  const stale = () => !isCurrentStartupTask(task) || hooks.cancelled()
  let recoveringRuntime = false
  try {
    if (stale()) return
    const worlds = readStartupWorlds(instance)
    initializeStartupWorlds(task, worlds)
    const resuming = task.snapshot.phase !== 'queued' && task.snapshot.phase !== 'prepare'
      || Object.values(task.snapshot.worlds!).some(world => world.runtimeRef || world.creationPending)
    recoveringRuntime = resuming
    const cluster = parseClusterIni(fs.readFileSync(resolveClusterPaths(instance.installPath!).clusterIniPath, 'utf8')).fields
    if (resuming) for (const [id, world] of Object.entries(task.snapshot.worlds!)) {
      if (!world.runtimeRef) continue
      const ref = await findRecordedWorldRef(runtime, instance.id, id, world)
      if (ref && (await runtime.inspect(ref)).probeFailed) throw new Error('运行时探测暂不可用')
    }
    if (!resuming) {
      const blocked = await checkWorldStart(instance, worlds, true)
      if (blocked) throw new Error(blocked)
      await changeStartupPhase(task, 'prepare')
      if (isSteamcmdAppUpdateBusy()) throw new Error('当前正在安装或更新游戏文件，请完成后再启动')
      const registry = readInstanceWorldRegistry(instance.id, instance.installPath!)
      const ports = registry.worlds.filter(world => world.enabled).flatMap(world => {
        const directory = resolveWorldDirectory(instance.installPath!, world)
        const { serverPort } = readServerIni(fs.readFileSync(path.join(directory, 'server.ini'), 'utf8'))
        if (serverPort !== null) validateDstNetworkGamePort(cluster.networkMode, serverPort)
        // 完整磁盘校验已在 readStartupWorlds 中执行；规格统一读取真实端口。
        const spec = buildDstWorldContainerSpec({ instanceId: instance.id, hostInstallPath: instance.installPath!, image: '', worldId: world.id })
        if (!spec) throw new Error('游戏文件不完整，请重新安装或修复游戏')
        return (spec.ports ?? []).map(port => port.hostPort)
      })
      const { runtimeMode } = getServerContainerConfig()
      if (isDirectProcessRuntimeMode(runtimeMode) && cluster.shardEnabled) ports.push(cluster.masterPort)
      const reserved = await collectReservedDstPortsOnNode(instance.nodeId, instance.id, { onlyRunning: true })
      const overlap = ports.filter(port => reserved.has(port))
      if (overlap.length) throw new Error(formatCrossInstancePortConflictMessage(overlap))
      const conflicts = await findHostUdpPortConflicts(ports)
      if (conflicts.length) throw new Error(formatPortConflictMessage(conflicts))
      if (stale()) return
      await syncInstanceModFilesFromDb(instance.id, instance.installPath!)
    }
    const { runtimeMode, gameDstImage, instancesRoot } = getServerContainerConfig()
    let containerGameRoot = instance.installPath!
    let hostBinds: string[] | undefined
    if (runtimeMode === 'docker') {
      const bind = await resolveInstanceContainerBind(createDockerClient(), instance.installPath!, instancesRoot)
      if (bind.error) throw new Error(bind.error)
      containerGameRoot = bind.containerGameRoot; hostBinds = bind.hostBinds
      if (!resuming) {
        const image = await pullGameDstImage()
        if (!image.ok) throw new Error(image.error)
      }
    }
    if (stale()) return
    const primary = worlds.find(world => world.role === 'master')!
    if (!resuming) {
      if (runtimeMode === 'docker') ensureDockerShardInterconnectConfig(instance.installPath!, instance.id, primary.id)
      else ensureNativeShardInterconnectConfig(instance.installPath!)
    }
    const networkName = await runtime.ensureShardNetwork(instance.id)
    const plans = worlds.map(world => {
      const settings = resolveWorldStartupSettings(world, task.snapshot.settings)
      const spec = world.enabled ? buildDstWorldContainerSpec({ instanceId: instance.id, hostInstallPath: instance.installPath!, image: gameDstImage, containerGameRoot, worldId: world.id }) : undefined
      if (world.enabled && !spec) throw new Error('游戏文件不完整，请重新安装或修复游戏')
      if (spec) { spec.hostBinds = hostBinds; spec.networkName = networkName; spec.resourceLimits = settings.resourceLimits }
      return { world, spec, waitSec: settings.waitSec }
    })
    if (resuming) for (const world of worlds) {
      const checkpoint = task.snapshot.worlds![world.id]!
      if (!checkpoint.runtimeRef) continue
      const ref = await findRecordedWorldRef(runtime, instance.id, world.id, checkpoint)
      if (ref && !stale()) hooks.onStarted(world, ref)
    }
    if (stale()) return
    if (resuming && (task.snapshot.phase === 'prepare' || task.snapshot.phase === 'queued')) {
      const primaryState = task.snapshot.worlds![primary.id]!
      task.snapshot.activeWorldId = primary.id
      task.snapshot.phase = 'master_loading'
      task.snapshot.phaseStartedAt = primaryState.startedAt ?? task.snapshot.phaseStartedAt
      primaryState.deadlineAt ??= new Date(Date.parse(task.snapshot.phaseStartedAt) + resolveWorldStartupSettings(primary, task.snapshot.settings).waitSec * 1000).toISOString()
      task.snapshot.phaseDeadlineAt = primaryState.deadlineAt
      await persistStartupTask(task)
    }
    await runWorldStartup(app, { task, runtime, plans, modCount: (await listInstanceMods(instance.id)).filter(mod => mod.enabled).length,
      previousReport: instance.lastStartupReport, publicLobby: cluster.networkMode === 'public',
      masterLogPath: path.join(resolveWorldDirectory(instance.installPath!, primary), 'server_log.txt'),
      isCancelled: hooks.cancelled, probe: hooks.probe,
      startupFailure: id => hooks.startupFailure(worlds.find(world => world.id === id)!),
      runtimeFatalFailure: id => hooks.runtimeFatalFailure(worlds.find(world => world.id === id)!),
      protectOom: hooks.protectOom, onStarted: hooks.onStarted })
  }
  catch (error) {
    if (stale()) return
    const message = error instanceof Error ? error.message : '多世界启动准备失败'
    if (recoveringRuntime) {
      task.snapshot.diagnosis = { code: 'probe_unavailable', message: '运行时探测暂不可用，保留原启动期限' }
      await persistStartupTask(task)
      const deadline = task.snapshot.phaseDeadlineAt ?? task.snapshot.worlds?.[task.snapshot.activeWorldId ?? '']?.deadlineAt
        ?? new Date(Date.parse(task.snapshot.phaseStartedAt) + task.snapshot.settings!.shardReadyWaitSec * 1000).toISOString()
      app.log.warn({ instanceId: instance.id, err: error }, '恢复多世界任务时运行时不可用')
      if (Date.now() < Date.parse(deadline)) { releaseStartupTask(task); return }
    }
    task.snapshot.diagnosis = { code: 'world_prepare_failed', message }
    await changeStartupPhase(task, 'failed')
    await persistStartupTask(task)
    await updateGameInstanceRuntime(instance.id, { status: Object.values(task.snapshot.worlds ?? {}).some(world => world.runtimeRef) ? 'running' : 'error',
      lastError: message, runtimeWarning: message, lastErrorPhase: 'runtime', whereStartupTaskId: task.snapshot.taskId })
  }
}

/**
 * 单独拉起多世界实例中一个已清理完成的非主从世界（用于崩溃自动恢复，绝不影响其他健康运行中的世界）。
 */
export async function startSingleManagedWorld(
  app: FastifyInstance,
  instance: DbGameInstance,
  worldId: string,
): Promise<{ ok: boolean, message?: string }> {
  try {
    if (!instance.installPath || !instance.lastStartupReport?.worlds) {
      return { ok: false, message: '缺少多世界运行快照，无法单独拉起从世界' }
    }
    const worlds = readStartupWorlds(instance)
    const targetWorld = worlds.find(world => world.id === worldId && world.enabled)
    if (!targetWorld || targetWorld.role === 'master') {
      return { ok: false, message: '仅支持对已启用的从世界执行单独拉起' }
    }
    const primary = worlds.find(world => world.role === 'master')
    if (!primary) return { ok: false, message: '未找到主世界定义' }

    const runtime = getContainerRuntime()
    const report = structuredClone(instance.lastStartupReport)
    const primaryState = report.worlds?.[primary.id]
    const targetState = report.worlds?.[worldId]
    if (!primaryState || !targetState) {
      return { ok: false, message: '多世界运行态不完整' }
    }
    if (targetState.protectionStop) {
      return { ok: false, message: '该世界已触发内存保护停机，必须手动重启' }
    }
    const primaryRef = await findRecordedWorldRef(runtime, instance.id, primary.id, primaryState)
    const primaryInspect = primaryRef ? await runtime.inspect(primaryRef) : null
    if (!primaryInspect?.running || primaryInspect.restarting) {
      return { ok: false, message: '主世界未在运行，无法单独拉起从世界' }
    }
    const existingRef = await findRecordedWorldRef(runtime, instance.id, worldId, targetState)
    if (existingRef) {
      const inspected = await runtime.inspect(existingRef)
      if (inspected.running && !inspected.restarting) {
        return { ok: true, message: `${targetWorld.displayName}已在运行` }
      }
      return { ok: false, message: `${targetWorld.displayName}旧运行资源尚未清理完成` }
    }

    const { runtimeMode, gameDstImage, instancesRoot } = getServerContainerConfig()
    let containerGameRoot = instance.installPath
    let hostBinds: string[] | undefined
    if (runtimeMode === 'docker') {
      const bind = await resolveInstanceContainerBind(createDockerClient(), instance.installPath, instancesRoot)
      if (bind.error) return { ok: false, message: bind.error }
      containerGameRoot = bind.containerGameRoot
      hostBinds = bind.hostBinds
    }
    const networkName = await runtime.ensureShardNetwork(instance.id)
    const settings = resolveWorldStartupSettings(targetWorld, report.settings)
    const spec = buildDstWorldContainerSpec({
      instanceId: instance.id,
      hostInstallPath: instance.installPath,
      image: gameDstImage,
      containerGameRoot,
      worldId: targetWorld.id,
    })
    if (!spec) return { ok: false, message: '游戏文件不完整，无法重建从世界' }
    spec.hostBinds = hostBinds
    spec.networkName = networkName
    spec.resourceLimits = settings.resourceLimits

    const ref = await runtime.createShardContainer(spec)
    await runtime.start(ref)
    const inspected = await runtime.inspect(ref).catch(() => ({ ...ref, running: true, probeFailed: false }))
    if (inspected.runtimeIdentity) ref.runtimeIdentity = inspected.runtimeIdentity

    const now = new Date().toISOString()
    targetState.state = 'ready'
    targetState.startedAt = now
    targetState.readyAt = now
    targetState.cleanupCompleted = false
    targetState.diagnosis = null
    targetState.runtimeRef = { ...ref }
    report.status = 'success'
    report.phase = 'ready'
    report.diagnosis = null
    report.updatedAt = now
    await updateGameInstanceRuntime(instance.id, {
      lastStartupReport: report,
      runtimeWarning: null,
      lastError: null,
      runtimeFailureKind: null,
      whereStatus: 'running',
    })
    app.log.info({ instanceId: instance.id, worldId }, '已单独拉起崩溃从世界')
    return { ok: true, message: `${targetWorld.displayName}已重新拉起` }
  }
  catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '单独拉起从世界失败' }
  }
}
