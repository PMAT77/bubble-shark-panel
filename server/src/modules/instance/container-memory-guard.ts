import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { InstanceStartupDiagnosis, InstanceStartupSnapshot, MemoryProtectionStop } from '../../../../shared/contracts/instance-resources'
import { getContainerRuntime } from '../../infra/container'
import { sampleHostResources, sampleRuntimeResources } from '../../infra/container/memory-budget'
import { buildCavesContainerName, buildMasterContainerName } from '../../infra/container/naming'
import type { ContainerInspect, ContainerRef } from '../../infra/container/types'
import type { DbGameInstance } from '../../shared/db'
import { getGameInstanceById, updateGameInstanceRuntime } from '../../shared/db/index'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { emitPanelEvent } from '../notify/events'
import {
  bumpCavesStartGeneration,
  instanceRuntimeGeneration,
  isCurrentCavesStartGeneration,
  isInstanceStopping,
  memoryProtectionInFlight,
  resolveCavesContainerRef,
  runtimeMemoryEpoch,
  stopAndRemoveShard,
  stopLogFollow,
  stopShardLogFollow,
} from './container-runtime-refs'
import { currentStartupTask, getStartupSnapshot, persistStartupTask, startupIsActive } from './startup-state'
import { protectManagedWorldMemory } from './world-memory-protection'
import { recordedInstanceWorlds } from './world-runtime-state'

/** 先写保护锁与现场，再取消旧任务。清理失败保留引用，手动重试前不能新建分片。 */
export async function protectInstanceMemory(
  app: FastifyInstance,
  observed: DbGameInstance,
  evidence: Omit<MemoryProtectionStop, 'at' | 'cleanupCompleted'>,
  observedRefs?: ContainerRef[],
  scope: 'instance' | 'caves' | { worldId: string } = 'instance',
): Promise<void> {
  const id = observed.id
  if (memoryProtectionInFlight.has(id)) return
  memoryProtectionInFlight.add(id)
  try {
    const current = await getGameInstanceById(id)
    if (!current || current.runtimeFailureKind === 'memory_protection' || (scope === 'caves' && current.lastStartupReport?.caves.protectionStop) || runtimeMemoryEpoch(current) !== runtimeMemoryEpoch(observed)) return
    const runtime = getContainerRuntime()
    if (getStartupSnapshot(id, current.lastStartupReport)?.worlds) {
      const observedGeneration = instanceRuntimeGeneration(id)
      await protectManagedWorldMemory(app, current, runtime, evidence, observedRefs, typeof scope === 'object' ? scope.worldId : scope === 'caves' ? 'caves' : undefined, (worldId) => {
        const generation = bumpCavesStartGeneration(id)
        if (worldId) stopShardLogFollow(id, worldId)
        else stopLogFollow(id)
        return () => !isCurrentCavesStartGeneration(id, generation)
      }, () => !isCurrentCavesStartGeneration(id, observedGeneration) || isInstanceStopping(id))
      return
    }
    if (scope !== 'instance' && scope !== 'caves') return
    const refs = (await Promise.all((scope === 'caves' ? [buildCavesContainerName(id)] : [buildMasterContainerName(id), buildCavesContainerName(id)]).map(name => runtime.findByName(name)))).filter((r): r is ContainerRef => !!r)
    if (observedRefs?.some(ref => !refs.some(actual => actual.id === ref.id))) return
    for (const ref of refs) {
      const before = ref.name.endsWith('-caves') ? evidence.caves : evidence.master
      const now = await runtime.resourceSnapshot?.(ref)
      if (before?.runtimeIdentity && before.runtimeIdentity !== now?.runtimeIdentity) return
      if (now?.runtimeIdentity) ref.runtimeIdentity = now.runtimeIdentity
    }
    const at = new Date().toISOString()
    const stop: MemoryProtectionStop = { ...evidence, at, cleanupCompleted: false }
    const task = currentStartupTask(id)
    const report = structuredClone(task?.snapshot ?? current.lastStartupReport ?? {
      taskId: randomUUID(),
      startedAt: current.runtimeStartedAt ?? at,
      updatedAt: at,
      phaseStartedAt: at,
      status: 'success',
      phase: 'ready',
      phaseDeadlineAt: null,
      elapsedSeconds: 0,
      remainingSeconds: null,
      master: { state: 'ready', memoryPeakMb: null },
      caves: { state: 'disabled', memoryPeakMb: null },
      diagnosis: null,
    } satisfies InstanceStartupSnapshot)
    if (scope === 'caves') {
      report.caves.protectionStop = stop
      report.caves.state = 'failed'
      report.caves.cleanupCompleted = false
      report.caves.diagnosis = { code: evidence.code, message: evidence.message }
      report.caves.readyAt = null
    }
    else {
      report.protectionStop = stop
      report.master.state = 'failed'
      report.master.readyAt = null
      report.master.diagnosis = { code: evidence.code, message: evidence.message }
      if (report.caves.state !== 'disabled') {
        report.caves.state = 'stopped'
        report.caves.readyAt = null
      }
    }
    if (startupIsActive(report)) {
      report.status = 'failed'
      report.phase = 'failed'
      report.phaseDeadlineAt = null
      report.diagnosis = { code: evidence.code, message: evidence.message }
      report.updatedAt = at
    }
    if (task) {
      task.snapshot = report
      await persistStartupTask(task)
    }
    await updateGameInstanceRuntime(id, {
      status: scope === 'caves' ? 'running' : 'error',
      runtimeFailureKind: scope === 'caves' ? 'memory' : 'memory_protection',
      runtimeWarning: evidence.message,
      lastError: evidence.message,
      lastErrorPhase: 'runtime',
      lastStartupReport: report,
    })
    const generation = bumpCavesStartGeneration(id, scope === 'caves' ? 'caves' : 'all')
    if (scope === 'caves') stopShardLogFollow(id, 'caves')
    else stopLogFollow(id)
    const stale = () => !isCurrentCavesStartGeneration(id, generation)
    const outcomes = await Promise.allSettled(refs.map(async (ref) => {
      if (stale()) throw new Error('保护清理轮次已失效')
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          runtime.emergencyRemove ? runtime.emergencyRemove(ref) : runtime.remove(ref),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('保护清理超时')), 20_000) }),
        ])
        if (stale()) throw new Error('保护清理轮次已失效')
        const remains = await runtime.findByName(ref.name)
        if (remains) throw new Error('分片仍存在，保留引用')
      }
      finally { clearTimeout(timer) }
    }))
    if (stale()) return
    const errors = outcomes.filter(result => result.status === 'rejected').map(result => String((result as PromiseRejectedResult).reason))
    stop.cleanupCompleted = errors.length === 0
    if (scope === 'caves') {
      report.caves.protectionStop = stop
      report.caves.cleanupCompleted = stop.cleanupCompleted
    }
    else {
      report.protectionStop = stop
    }
    if (task) task.snapshot = report
    if (scope === 'instance' && stop.cleanupCompleted) {
      await runtime.removeShardNetwork(id).catch(error => app.log.warn({ err: error, instanceId: id }, '保护停机网络清理失败'))
    }
    await updateGameInstanceRuntime(id, {
      lastStartupReport: report,
      ...(stop.cleanupCompleted
        ? scope === 'instance'
          ? { containerId: null, runtimePid: null, runtimeStartedAt: null, runtimeReadyAt: null }
          : {}
        : { lastError: `${evidence.message}；清理未完成：${errors.join('；')}` }),
    })
    const mb = (value: number | null | undefined) => value == null ? '未知' : `${Math.round(value)} MiB`
    emitPanelEvent({
      type: 'instance_exited_unexpectedly',
      subjectId: id,
      subjectName: current.name,
      severity: 'critical',
      at,
      occurrenceKey: `memory:${report.taskId}:${at}`,
      message: `实例「${current.name}」内存保护停止：${evidence.message}。主世界 ${mb(evidence.master?.memoryCurrentMb)}/${mb(evidence.master?.memoryMaxMb)}，洞穴 ${mb(evidence.caves?.memoryCurrentMb)}/${mb(evidence.caves?.memoryMaxMb)}，共享预算 ${mb(evidence.host?.budget.maxMb)}，可用 swap ${mb(evidence.host?.swapFreeMb)}。请在服务器 panel.env 检查限额，或以 root 追加 swap 后手动启动。${errors.length ? '分片清理失败，请先再次停止。' : ''}`,
    })
    instanceConsoleLogStore.appendSystem(id, `内存保护停止：${evidence.message}${errors.length ? '；清理未完成' : scope === 'caves' ? '；洞穴已清理，主世界继续运行' : '；两片已清理'}`)
  }
  finally { memoryProtectionInFlight.delete(id) }
}

/** 当前分片确认 OOM 时按分片隔离；主世界 OOM 才停止失去依赖的洞穴。 */
export async function protectExitedShardOom(
  app: FastifyInstance,
  instance: DbGameInstance,
  ref: ContainerRef,
  inspected?: ContainerInspect,
): Promise<boolean> {
  const runtime = getContainerRuntime()
  const state = inspected ?? await runtime.inspect(ref)
  if (state.probeFailed || (state.running && !state.restarting) || (state.oomKilled !== true && state.exitResult !== 'oom-kill')) return false
  const resources = await sampleRuntimeResources(runtime, ref)
  if (resources?.oomKilled !== true || (state.runtimeIdentity && state.runtimeIdentity !== resources.runtimeIdentity)) return false
  const worlds = recordedInstanceWorlds(instance)
  if (worlds.length) {
    const target = worlds.find(world => world.checkpoint.runtimeRef?.id === ref.id || world.checkpoint.runtimeRef?.name === ref.name)
    if (!target) return false
    await protectInstanceMemory(app, instance, {
      code: 'oom',
      message: `${target.checkpoint.displayName}因 OOM 退出，已保护停止${target.checkpoint.role === 'master' ? '全部世界' : '该世界'}`,
      master: target.checkpoint.role === 'master' ? resources : null,
      caves: target.id === 'caves' ? resources : null,
      worlds: { [target.id]: resources },
      host: await sampleHostResources(runtime),
    }, [ref], target.checkpoint.role === 'master' ? 'instance' : { worldId: target.id })
    const saved = await getGameInstanceById(instance.id)
    return !!saved?.lastStartupReport?.worlds?.[target.id]?.protectionStop
  }
  const isCaves = ref.name.endsWith('-caves')
  const other = await runtime.findByName(isCaves ? buildMasterContainerName(instance.id) : buildCavesContainerName(instance.id))
  const peer = other ? await sampleRuntimeResources(runtime, other) : null
  await protectInstanceMemory(app, instance, {
    code: 'oom',
    message: isCaves ? '洞穴因 OOM 退出，已保护停止洞穴，主世界继续运行' : '主世界因 OOM 退出，已保护停止实例',
    master: isCaves ? peer : resources,
    caves: isCaves ? resources : peer,
    host: await sampleHostResources(runtime),
  }, isCaves ? [ref] : [ref, ...(other ? [other] : [])], isCaves ? 'caves' : 'instance')
  const saved = await getGameInstanceById(instance.id)
  return saved?.runtimeFailureKind === 'memory_protection' || !!saved?.lastStartupReport?.caves.protectionStop
}

/** 运行期洞穴失败只清理该分片；保护锁与失败现场留在同一份报告中。 */
export async function stopFailedCaves(
  app: FastifyInstance,
  observed: DbGameInstance,
  code: string,
  message: string,
  evidenceVersion?: InstanceStartupDiagnosis['evidenceVersion'],
): Promise<void> {
  if (memoryProtectionInFlight.has(observed.id) || startupIsActive(currentStartupTask(observed.id)?.snapshot)) return
  const current = await getGameInstanceById(observed.id)
  if (!current || runtimeMemoryEpoch(current) !== runtimeMemoryEpoch(observed)) return
  if (current.lastStartupReport?.caves.state === 'failed') return
  const runtime = getContainerRuntime()
  const ref = await resolveCavesContainerRef(current.id)
  const inspect = ref ? await runtime.inspect(ref) : null
  if (inspect?.probeFailed) return
  if (ref && inspect?.runtimeIdentity) ref.runtimeIdentity = inspect.runtimeIdentity
  const at = new Date().toISOString()
  const report = structuredClone(current.lastStartupReport ?? {
    taskId: randomUUID(),
    status: 'success',
    phase: 'ready',
    startedAt: current.runtimeStartedAt ?? at,
    updatedAt: at,
    phaseStartedAt: at,
    phaseDeadlineAt: null,
    elapsedSeconds: 0,
    remainingSeconds: null,
    master: { state: 'ready', memoryPeakMb: null },
    caves: { state: 'ready', memoryPeakMb: null },
    diagnosis: null,
  } satisfies InstanceStartupSnapshot)
  const recordedIdentity = report.caves.resources?.runtimeIdentity
  if (recordedIdentity && inspect?.runtimeIdentity && recordedIdentity !== inspect.runtimeIdentity) return
  if (isInstanceStopping(current.id)) return
  const generation = bumpCavesStartGeneration(current.id, 'caves')
  const stale = () => !isCurrentCavesStartGeneration(current.id, generation)
  report.caves.state = 'failed'
  report.caves.cleanupCompleted = false
  const diagnosis: InstanceStartupDiagnosis = evidenceVersion ? { code, message, evidenceVersion } : { code, message }
  report.caves.diagnosis = { ...diagnosis }
  report.status = 'failed'
  report.phase = 'failed'
  report.updatedAt = at
  report.phaseDeadlineAt = null
  report.diagnosis = { ...diagnosis }
  const cached = currentStartupTask(current.id)
  if (cached) {
    cached.snapshot = report
    await persistStartupTask(cached)
  }
  if (stale()) return
  await updateGameInstanceRuntime(current.id, { lastStartupReport: report, runtimeWarning: message, lastError: message, lastErrorPhase: 'runtime' })
  stopShardLogFollow(current.id, 'caves')
  const removed = await stopAndRemoveShard(runtime, ref, current.id, stale)
  if (stale()) return
  report.caves.cleanupCompleted = removed
  if (cached) {
    cached.snapshot = report
    await persistStartupTask(cached)
  }
  await updateGameInstanceRuntime(current.id, { lastStartupReport: report, lastError: removed ? message : `${message}；洞穴清理未完成，请先停止实例` })
  instanceConsoleLogStore.appendSystem(current.id, `${message}；主世界继续运行${removed ? '' : '；洞穴清理未完成'}`)
  emitPanelEvent({
    type: 'instance_exited_unexpectedly',
    subjectId: current.id,
    subjectName: current.name,
    severity: 'critical',
    at,
    occurrenceKey: `caves:${report.taskId}:${recordedIdentity ?? ref?.id ?? ''}`,
    message: `实例「${current.name}」${message}；主世界继续运行`,
  })
  app.log.warn({ instanceId: current.id, code, removed }, '洞穴失败已隔离')
}
