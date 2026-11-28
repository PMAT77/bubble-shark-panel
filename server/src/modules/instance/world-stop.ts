import type { ContainerRuntime } from '../../infra/container/types'
import type { DbGameInstance } from '../../shared/db'
import { buildShardContainerName } from '../../infra/container/naming'
import { readInstanceWorldRegistry, hasInstanceWorldManifest } from '../../infra/game-adapter/dst/world-registry'
import { updateGameInstanceRuntime } from '../../shared/db'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { currentStartupTask, linkStartupWorldProjections, persistStartupTask, releaseStartupTask } from './startup-state'
import { cleanupWorldRuntime } from './world-runtime-cleanup'

export function hasManagedWorldState(instance: DbGameInstance): boolean {
  return !!(currentStartupTask(instance.id)?.snapshot.worlds ?? instance.lastStartupReport?.worlds)
    || !!instance.installPath && hasInstanceWorldManifest(instance.installPath)
}

/** 整实例停止包含所有清单与检查点世界；清单损坏时仍能依据本轮持久化的身份清理。 */
export async function stopManagedInstanceWorlds(instance: DbGameInstance, runtime: ContainerRuntime, cancelled: () => boolean): Promise<boolean> {
  const task = currentStartupTask(instance.id)
  const report = task?.snapshot ?? instance.lastStartupReport
  const worlds = new Map<string, { primary: boolean, name?: string }>()
  let unknownWorldSet = false
  if (instance.installPath) {
    try {
      for (const world of readInstanceWorldRegistry(instance.id, instance.installPath).worlds) worlds.set(world.id, { primary: world.role === 'master' })
    }
    catch {
      unknownWorldSet = !report?.worlds
      instanceConsoleLogStore.appendSystem(instance.id, '世界清单暂不可读，按已记录的世界身份执行停止')
    }
  }
  for (const [id, world] of Object.entries(report?.worlds ?? {})) worlds.set(id, { primary: world.role === 'master', name: world.runtimeRef?.name })
  if (!worlds.has('master')) worlds.set('master', { primary: true })
  if (!worlds.has('caves')) worlds.set('caves', { primary: false })
  const checkpoint = async () => {
    if (!report || cancelled()) return
    linkStartupWorldProjections(report)
    if (task && currentStartupTask(instance.id) === task) { task.snapshot = report; await persistStartupTask(task) }
    else if (!currentStartupTask(instance.id)) await updateGameInstanceRuntime(instance.id, { lastStartupReport: report,
      whereStartupTaskId: report.taskId })
  }
  const entries = [...worlds].sort(([, a], [, b]) => Number(a.primary) - Number(b.primary))
  const failed: string[] = []
  for (const [id, world] of entries) {
    if (cancelled()) return false
    const canonical = buildShardContainerName(instance.id, id)
    const acceptedNames = new Set([canonical, canonical.replace(/^(bsp|gsh)-/, 'bsp-'), canonical.replace(/^(bsp|gsh)-/, 'gsh-')])
    let cleaned = false
    const state = report?.worlds?.[id]
    try {
      const ref = world.name && acceptedNames.has(world.name) ? await runtime.findByName(world.name) ?? await runtime.findByName(canonical) : await runtime.findByName(canonical)
      if (cancelled()) return false
      if (state) { state.cleanupCompleted = false; if (ref) state.runtimeRef = ref }
      await checkpoint()
      cleaned = (!ref || await cleanupWorldRuntime(runtime, ref, cancelled)) && !state?.creationPending
    }
    catch (error) { instanceConsoleLogStore.appendSystem(instance.id, `${state?.displayName ?? id}停止失败：${error instanceof Error ? error.message : '运行时不可达'}`) }
    if (cancelled()) return false
    if (state) {
      state.cleanupCompleted = cleaned
      if (cleaned) {
        state.state = state.protectionStop ? 'failed' : !state.enabled ? 'disabled' : 'stopped'
        state.readyAt = null; state.deadlineAt = null; delete state.runtimeRef
        if (state.protectionStop) state.protectionStop.cleanupCompleted = true
      }
    }
    if (!cleaned) failed.push(id)
    await checkpoint()
  }
  if (unknownWorldSet) failed.push('世界清单不可读，无法确认全部世界')
  if (failed.length) {
    const message = `世界清理未完成：${failed.join('、')}，请检查运行时后再次停止`
    await updateGameInstanceRuntime(instance.id, { status: 'error', lastError: message, runtimeWarning: message,
      ...(report ? { whereStartupTaskId: report.taskId } : {}) })
    throw new Error(message)
  }
  if (cancelled()) return false
  await runtime.removeShardNetwork(instance.id)
  if (cancelled()) return false
  if (report?.protectionStop) report.protectionStop.cleanupCompleted = true
  await checkpoint()
  if (cancelled()) return false
  await updateGameInstanceRuntime(instance.id, { status: 'stopped', containerId: null, runtimePid: null,
    runtimeStartedAt: null, runtimeReadyAt: null, lastError: instance.runtimeFailureKind === 'memory_protection' ? instance.lastError : null,
    runtimeWarning: null, runtimeFailureKind: instance.runtimeFailureKind === 'memory_protection' ? 'memory_protection' : null,
    ...(report ? { whereStartupTaskId: report.taskId } : {}) })
  if (task && currentStartupTask(instance.id) === task) releaseStartupTask(task)
  return true
}
