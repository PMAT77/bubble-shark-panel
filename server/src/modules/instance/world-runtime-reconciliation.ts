import type { FastifyInstance } from 'fastify'
import type { InstanceStartupDiagnosis } from '../../../../shared/contracts/instance-resources'
import type { DbGameInstance } from '../../shared/db'
import { getGameInstanceById, updateGameInstanceRuntime } from '../../shared/db'
import { getContainerRuntime } from '../../infra/container'
import { currentStartupTask, getStartupSnapshot, linkStartupWorldProjections, persistStartupTask } from './startup-state'
import { findRecordedWorldRef } from './world-runtime-state'
import { cleanupWorldRuntime } from './world-runtime-cleanup'
import { ensureInstanceContainerLogFollow, findManagedWorldRuntimeFatalFailure, instanceRuntimeGeneration, isCurrentCavesStartGeneration, isInstanceStopping, isMemoryProtectionInFlight, protectExitedShardOom, runtimeMemoryEpoch, stopInstanceContainer } from './container-lifecycle'
import { emitPanelEvent } from '../notify/events'
import { handleShardUnexpectedExit } from './crash-recovery-service'

const reconciling = new Set<string>()

/** 返回 null 表示有未知探测，调用方应让下轮重新对账。失败从世界不影响健康兄弟世界。 */
export async function reconcileManagedWorldRuntime(app: FastifyInstance, instance: DbGameInstance): Promise<boolean | null> {
  if (reconciling.has(instance.id) || isMemoryProtectionInFlight(instance.id)) return null
  reconciling.add(instance.id)
  const generation = instanceRuntimeGeneration(instance.id)
  const stale = () => !isCurrentCavesStartGeneration(instance.id, generation) || isInstanceStopping(instance.id) || isMemoryProtectionInFlight(instance.id)
  try {
    const runtime = getContainerRuntime()
    const report = structuredClone(getStartupSnapshot(instance.id, instance.lastStartupReport)!)
    const worlds = Object.entries(report.worlds!).sort(([, a], [, b]) => Number(b.role === 'master') - Number(a.role === 'master'))
    let changed = false
    let unknown = false
    for (const [id, world] of worlds) {
      if (!world.enabled || world.protectionStop || world.state !== 'ready') continue
      const ref = await findRecordedWorldRef(runtime, instance.id, id, world)
      const inspected = ref ? await runtime.inspect(ref) : null
      if (stale()) return null
      if (inspected?.probeFailed) { unknown = true; continue }
      if (ref && inspected && (!inspected.running || inspected.restarting) && (inspected.oomKilled || inspected.exitResult === 'oom-kill')) {
        if (await protectExitedShardOom(app, instance, ref, inspected)) return true
        unknown = true; continue
      }
      const failure = instance.installPath && world.directory ? findManagedWorldRuntimeFatalFailure(instance.id, instance.installPath,
        { id, directory: world.directory, displayName: world.displayName }, world.startedAt ?? instance.runtimeStartedAt) : null
      if (!failure && inspected?.running && !inspected.restarting) continue
      const current = await getGameInstanceById(instance.id)
      if (!current || stale() || runtimeMemoryEpoch(current) !== runtimeMemoryEpoch(instance)) return null
      const message = failure?.message || `${world.displayName}异常退出${world.role === 'master' ? '，已停止全部世界' : '，其他世界继续运行'}；请手动重启实例`
      const diagnosis: InstanceStartupDiagnosis = failure ?? { code: 'world_exited', message }
      if (world.role === 'master') {
        if (!await stopInstanceContainer(instance.id, runtimeMemoryEpoch(instance))) return null
        const stopped = await getGameInstanceById(instance.id)
        if (!stopped || stopped.lastStartupReport?.taskId !== report.taskId || stopped.status !== 'stopped') return null
        const stoppedReport = stopped.lastStartupReport!
        const primary = stoppedReport.worlds?.[id]
        if (primary) { primary.state = 'failed'; primary.diagnosis = { ...diagnosis } }
        stoppedReport.status = 'failed'; stoppedReport.phase = 'failed'; stoppedReport.phaseDeadlineAt = null
        stoppedReport.diagnosis = { ...diagnosis }
        linkStartupWorldProjections(stoppedReport)
        await updateGameInstanceRuntime(instance.id, { status: 'error', lastStartupReport: stoppedReport,
          lastError: message, lastErrorPhase: 'runtime', runtimeWarning: message, whereStartupTaskId: report.taskId, whereStatus: 'stopped' })
      }
      else {
        world.state = 'failed'; world.readyAt = null; world.cleanupCompleted = false
        world.diagnosis = { ...diagnosis }
        report.status = 'failed'; report.phase = 'failed'; report.phaseDeadlineAt = null; report.updatedAt = new Date().toISOString()
        report.diagnosis = world.diagnosis
        const save = async () => {
          if (stale()) return
          linkStartupWorldProjections(report)
          const task = currentStartupTask(instance.id)
          if (task?.snapshot.taskId === report.taskId) { task.snapshot = report; await persistStartupTask(task) }
          await updateGameInstanceRuntime(instance.id, { lastStartupReport: report, runtimeWarning: message, lastError: message,
            lastErrorPhase: 'runtime', runtimeFailureKind: 'not_ready', whereStartupTaskId: report.taskId, whereStatus: 'running' })
        }
        if (ref && inspected?.runtimeIdentity) ref.runtimeIdentity = inspected.runtimeIdentity
        if (ref) world.runtimeRef = { ...ref }
        await save()
        world.cleanupCompleted = !ref || await cleanupWorldRuntime(runtime, ref, stale)
        if (stale()) return null
        if (world.cleanupCompleted) delete world.runtimeRef
        await save()
      }
      changed = true
      emitPanelEvent({ type: 'instance_exited_unexpectedly', subjectId: instance.id, subjectName: instance.name, severity: 'critical',
        at: new Date().toISOString(), occurrenceKey: `world:${report.taskId}:${id}`, message })
      void handleShardUnexpectedExit(app, {
        instanceId: instance.id,
        target: world.role === 'master' ? 'all' : id,
        targetLabel: world.displayName,
        reason: message,
        crashKey: `world:${report.taskId}:${id}:${world.startedAt ?? ''}`,
      })
      if (world.role === 'master') return true
    }
    if (!stale()) await ensureInstanceContainerLogFollow(instance.id)
    return unknown ? null : changed
  }
  catch (err) { app.log.debug({ instanceId: instance.id, err }, '世界运行时暂时不可达，保留当前状态'); return null }
  finally { reconciling.delete(instance.id) }
}
