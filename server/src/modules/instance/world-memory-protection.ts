import type { FastifyInstance } from 'fastify'
import type { MemoryProtectionStop } from '../../../../shared/contracts/instance-resources'
import type { DbGameInstance } from '../../shared/db'
import type { ContainerRef, ContainerRuntime } from '../../infra/container/types'
import { updateGameInstanceRuntime } from '../../shared/db'
import { currentStartupTask, getStartupSnapshot, linkStartupWorldProjections, persistStartupTask } from './startup-state'
import { findRecordedWorldRef } from './world-runtime-state'
import { cleanupWorldRuntime } from './world-runtime-cleanup'
import { emitPanelEvent } from '../notify/events'

/** 在实例统一保护锁内执行，先持久化保护现场，再隔离目标世界。 */
export async function protectManagedWorldMemory(app: FastifyInstance, instance: DbGameInstance, runtime: ContainerRuntime,
  evidence: Omit<MemoryProtectionStop, 'at' | 'cleanupCompleted'>, observedRefs: ContainerRef[] | undefined, scope: string | undefined,
  invalidate: (worldId?: string) => () => boolean, cancelled: () => boolean) {
  const task = currentStartupTask(instance.id)
  const report = structuredClone(getStartupSnapshot(instance.id, instance.lastStartupReport)!)
  const targets = Object.entries(report.worlds!).filter(([id, world]) => (scope === undefined || id === scope) && (world.enabled || world.runtimeRef || world.creationPending))
    .sort(([, a], [, b]) => Number(a.role === 'master') - Number(b.role === 'master'))
  if (!targets.length || scope !== undefined && targets.some(([, world]) => world.protectionStop)) return
  const all = scope === undefined || targets.some(([, world]) => world.role === 'master')
  if (all && scope !== undefined) return // 主世界必须显式按整个实例保护。
  const refs = new Map<string, ContainerRef>()
  for (const [id, world] of targets) {
    if (cancelled()) return
    const ref = await findRecordedWorldRef(runtime, instance.id, id, world)
    if (!ref) continue
    const before = evidence.worlds?.[id] ?? (world.role === 'master' ? evidence.master : id === 'caves' ? evidence.caves : null)
    const now = await runtime.resourceSnapshot?.(ref)
    if (before?.runtimeIdentity && before.runtimeIdentity !== now?.runtimeIdentity) return
    if (now?.runtimeIdentity) ref.runtimeIdentity = now.runtimeIdentity
    refs.set(id, ref)
  }
  if (cancelled()) return
  if (observedRefs?.some(ref => ![...refs.values()].some(actual => actual.id === ref.id))) return
  const stop: MemoryProtectionStop = { ...evidence, at: new Date().toISOString(), cleanupCompleted: false }
  report.status = 'failed'; report.phase = 'failed'; report.phaseDeadlineAt = null
  report.diagnosis = { code: evidence.code, message: evidence.message }; report.updatedAt = stop.at
  if (all) report.protectionStop = stop
  for (const [id, world] of targets) {
    world.state = 'failed'; world.readyAt = null; world.deadlineAt = null; world.cleanupCompleted = false
    world.diagnosis = report.diagnosis
    world.protectionStop = stop
    const ref = refs.get(id)
    if (ref) world.runtimeRef = { ...ref }
  }
  linkStartupWorldProjections(report)
  if (task) { task.snapshot = report; await persistStartupTask(task) }
  await updateGameInstanceRuntime(instance.id, { lastStartupReport: report, status: all ? 'error' : 'running',
    runtimeFailureKind: all ? 'memory_protection' : 'memory', runtimeWarning: evidence.message, lastError: evidence.message,
    lastErrorPhase: 'runtime', whereStartupTaskId: report.taskId })
  const stale = invalidate(all ? undefined : scope)
  const errors: string[] = []
  await Promise.all(targets.map(async ([id, world]) => {
    if (stale()) return
    const ref = refs.get(id)
    let timer: NodeJS.Timeout | undefined
    try {
      const cleaned = !ref || await Promise.race([
        cleanupWorldRuntime(runtime, ref, stale, true),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('保护清理超时')), 20_000) }),
      ])
      if (stale()) return
      if (!cleaned || world.creationPending) throw new Error('世界仍存在或正在创建')
      world.cleanupCompleted = true; delete world.runtimeRef
    }
    catch (error) { errors.push(`${world.displayName}：${error instanceof Error ? error.message : '清理失败'}`) }
    finally { clearTimeout(timer) }
  }))
  if (stale()) return
  stop.cleanupCompleted = errors.length === 0
  for (const [, world] of targets) world.protectionStop = { ...stop, cleanupCompleted: !!world.cleanupCompleted }
  if (all && stop.cleanupCompleted) await runtime.removeShardNetwork(instance.id).catch(err => app.log.warn({ err }, '保护停机网络清理失败'))
  if (stale()) return
  linkStartupWorldProjections(report)
  if (task) task.snapshot = report
  await updateGameInstanceRuntime(instance.id, { lastStartupReport: report,
    ...(all && stop.cleanupCompleted ? { containerId: null, runtimePid: null, runtimeStartedAt: null, runtimeReadyAt: null } : {}),
    ...(errors.length ? { lastError: `${evidence.message}；清理未完成：${errors.join('；')}` } : {}), whereStartupTaskId: report.taskId })
  emitPanelEvent({ type: 'instance_exited_unexpectedly', subjectId: instance.id, subjectName: instance.name, severity: 'critical',
    at: stop.at, occurrenceKey: `memory:${report.taskId}:${scope}:${stop.at}`, message: `实例「${instance.name}」内存保护停止：${evidence.message}${errors.length ? '；清理未完成，请再次停止实例' : ''}` })
}
