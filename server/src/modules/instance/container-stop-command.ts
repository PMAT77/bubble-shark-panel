import { getContainerRuntime } from '../../infra/container'
import type { ContainerRef } from '../../infra/container/types'
import { getGameInstanceById, updateGameInstanceRuntime } from '../../shared/db/index'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import {
  bumpCavesStartGeneration,
  type ConsoleCommandShard,
  isCurrentCavesStartGeneration,
  isInstanceStopping,
  memoryProtectionInFlight,
  resolveCavesContainerRef,
  resolveConsoleCommandContainerRef,
  resolveInstanceContainerRef,
  runtimeMemoryEpoch,
  stopAndRemoveShard,
  stopLogFollow,
  stoppingInstances,
} from './container-runtime-refs'
import {
  cancelStartupTask,
  createStartupTask,
  currentStartupTask,
  getStartupSnapshot,
  persistStartupTask,
  releaseStartupTask,
  startupIsActive,
} from './startup-state'
import { hasManagedWorldState, stopManagedInstanceWorlds } from './world-stop'

export async function stopInstanceContainer(instanceId: string, expectedEpoch?: string): Promise<boolean> {
  if (memoryProtectionInFlight.has(instanceId)) throw new Error('内存保护正在清理分片，请稍后再试')
  if (expectedEpoch !== undefined) {
    const observed = await getGameInstanceById(instanceId)
    if (isInstanceStopping(instanceId) || !observed || runtimeMemoryEpoch(observed) !== expectedEpoch || startupIsActive(getStartupSnapshot(instanceId, observed.lastStartupReport))) return false
  }
  const generation = bumpCavesStartGeneration(instanceId)
  stoppingInstances.set(instanceId, generation)
  const stale = () => !isCurrentCavesStartGeneration(instanceId, generation)
  stopLogFollow(instanceId)
  try {
    const instance = await getGameInstanceById(instanceId)
    if (stale()) return false
    if (startupIsActive(instance?.lastStartupReport) && !currentStartupTask(instanceId)) {
      const task = createStartupTask(instanceId, instance!.lastStartupReport!)
      cancelStartupTask(instanceId)
      await persistStartupTask(task)
      if (stale()) return false
    }
    const runtime = getContainerRuntime()
    if (instance && hasManagedWorldState(instance)) return await stopManagedInstanceWorlds(instance, runtime, stale)
    const cavesRef = await resolveCavesContainerRef(instanceId)
    if (stale()) return false
    const masterRef = await resolveInstanceContainerRef(instanceId)
    if (stale()) return false
    const cleanupReport = currentStartupTask(instanceId)?.snapshot ?? instance?.lastStartupReport
    if (cleanupReport && (masterRef || cavesRef)) {
      cleanupReport.master.cleanupCompleted = false
      cleanupReport.caves.cleanupCompleted = false
      if (cleanupReport.protectionStop) cleanupReport.protectionStop.cleanupCompleted = false
      if (cleanupReport.caves.protectionStop) cleanupReport.caves.protectionStop.cleanupCompleted = false
      const cached = currentStartupTask(instanceId)
      if (cached) {
        cached.snapshot = cleanupReport
        await persistStartupTask(cached)
      }
      if (stale()) return false
      await updateGameInstanceRuntime(instanceId, { lastStartupReport: cleanupReport })
      if (stale()) return false
    }
    if (cavesRef) {
      instanceConsoleLogStore.appendSystem(instanceId, '正在停止并移除洞穴分片以释放内存')
    }
    const cavesRemoved = await stopAndRemoveShard(runtime, cavesRef, instanceId, stale)
    if (stale()) return false
    if (masterRef) {
      instanceConsoleLogStore.appendSystem(instanceId, '正在停止并移除主世界分片以释放内存')
    }
    const masterRemoved = await stopAndRemoveShard(runtime, masterRef, instanceId, stale)
    if (stale()) return false
    if (!cavesRemoved || !masterRemoved) throw new Error('分片清理未完成，请检查运行时连接与控制台后再次停止')
    if (masterRef) {
      instanceConsoleLogStore.appendSystem(instanceId, '实例运行时已删除')
    }
    await runtime.removeShardNetwork(instanceId)
    if (stale()) return false
    const report = currentStartupTask(instanceId)?.snapshot ?? instance?.lastStartupReport
    if (report) {
      report.master.state = 'stopped'
      report.master.readyAt = null
      report.master.cleanupCompleted = true
      report.caves.state = report.caves.protectionStop ? 'failed' : report.caves.state === 'disabled' ? 'disabled' : 'stopped'
      report.caves.readyAt = null
      report.caves.cleanupCompleted = true
      if (report.caves.protectionStop) report.caves.protectionStop.cleanupCompleted = true
      if (report.protectionStop) report.protectionStop.cleanupCompleted = true
      const task = currentStartupTask(instanceId)
      if (task) {
        task.snapshot = report
        await persistStartupTask(task)
        releaseStartupTask(task)
      }
      if (stale()) return false
      await updateGameInstanceRuntime(instanceId, { lastStartupReport: report, runtimeReadyAt: null })
    }
    if (!masterRef && !cavesRef) {
      if (instance?.status === 'running' || instance?.runtimeFailureKind === 'memory_protection') {
        await updateGameInstanceRuntime(instanceId, {
          status: 'stopped',
          containerId: null,
          runtimePid: null,
          runtimeStartedAt: null,
          lastError: instance.runtimeFailureKind === 'memory_protection' ? instance.lastError : null,
          runtimeWarning: null,
          runtimeFailureKind: instance.runtimeFailureKind === 'memory_protection' ? 'memory_protection' : null,
        })
      }
      return true
    }
    await updateGameInstanceRuntime(instanceId, {
      status: 'stopped',
      containerId: null,
      runtimePid: null,
      runtimeStartedAt: null,
      lastError: instance?.runtimeFailureKind === 'memory_protection' ? instance.lastError : null,
      runtimeWarning: null,
      runtimeFailureKind: instance?.runtimeFailureKind === 'memory_protection' ? 'memory_protection' : null,
    })
  }
  catch (error) {
    if (!stale()) throw error
    return false
  }
  finally {
    if (stoppingInstances.get(instanceId) === generation) stoppingInstances.delete(instanceId)
  }
  return !stale()
}

export async function removeInstanceContainer(instanceId: string): Promise<void> {
  const instance = await getGameInstanceById(instanceId)
  if (instance && hasManagedWorldState(instance)) {
    if (!await stopInstanceContainer(instanceId)) throw new Error('世界清理被新操作替换，实例删除已中止')
    return
  }
  bumpCavesStartGeneration(instanceId)
  stopLogFollow(instanceId)
  const runtime = getContainerRuntime()
  const cavesRef = await resolveCavesContainerRef(instanceId)
  await stopAndRemoveShard(runtime, cavesRef, instanceId)
  const masterRef = await resolveInstanceContainerRef(instanceId)
  if (masterRef) {
    await stopAndRemoveShard(runtime, masterRef, instanceId)
    instanceConsoleLogStore.appendSystem(instanceId, '实例运行时已删除')
  }
  await runtime.removeShardNetwork(instanceId)
}

export async function sendInstanceContainerCommand(
  instanceId: string,
  command: string,
  shard: ConsoleCommandShard = 'master',
  options?: { silent?: boolean },
): Promise<{ ok: boolean, message?: string }> {
  const trimmed = command.trim()
  if (!trimmed) {
    return { ok: false, message: '命令不能为空' }
  }
  let ref: ContainerRef | undefined
  try { ref = await resolveConsoleCommandContainerRef(instanceId, shard) }
  catch (error) { return { ok: false, message: error instanceof Error ? error.message : '无法解析世界目标' } }
  if (!ref) {
    return {
      ok: false,
      message: shard === 'caves' ? '洞穴分片未运行，无法发送命令' : '实例未运行，无法发送命令',
    }
  }
  const runtime = getContainerRuntime()
  const inspect = await runtime.inspect(ref)
  if (!inspect.running || inspect.probeFailed || inspect.restarting) {
    return {
      ok: false,
      message: shard === 'caves' ? '洞穴分片未运行，无法发送命令' : '实例未运行，无法发送命令',
    }
  }
  const result = await runtime.execStdin(ref, trimmed)
  if (!options?.silent) {
    instanceConsoleLogStore.appendSystem(instanceId, `> ${trimmed}`, shard === 'master' || shard === 'caves' ? shard : null, shard)
  }
  if (result.exitCode !== 0) {
    return { ok: false, message: result.output || '命令发送失败' }
  }
  return { ok: true }
}
