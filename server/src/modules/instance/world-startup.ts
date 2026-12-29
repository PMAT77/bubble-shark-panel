import type { FastifyInstance } from 'fastify'
import type { ContainerInspect, ContainerRef, ContainerRuntime, ShardContainerSpec } from '../../infra/container/types'
import type { DstStartupProbe } from '../../infra/game-adapter/dst/startup-probe'
import type { InstanceStartupDiagnosis, InstanceStartupSnapshot } from '../../../../shared/contracts/instance-resources'
import { worldManifestSchema, type WorldDefinition } from '../../../../shared/contracts/world'
import { buildShardContainerName } from '../../infra/container/naming'
import { resolveDstContainerResourceLimits, resolveInstanceResourceSettings } from '../../infra/container/dst-container-resources'
import { assessHostMemoryForHeavyOperation } from '../../infra/container/host-resource-guard'
import { DST_MEMORY_SLICE, sampleHostResources } from '../../infra/container/memory-budget'
import { getGameInstanceById, updateGameInstanceRuntime } from '../../shared/db'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { recordGoodBootModVersions } from '../mod/mod-version-service'
import { cleanupWorldRuntime } from './world-runtime-cleanup'
import { runStartupMonitor } from './startup-monitor'
import { changeStartupPhase, currentStartupTask, initializeStartupWorlds, isCurrentStartupTask, persistStartupTask, recordStartupSwapAdvice, type StartupTask } from './startup-state'

export interface WorldStartupPlan {
  world: WorldDefinition
  spec?: ShardContainerSpec
  waitSec: number
}

/** 世界覆盖只影响本轮启动，CPU 配额及宿主共享预算继续使用现有服务器设置。 */
export function resolveWorldStartupSettings(world: WorldDefinition, defaults = resolveInstanceResourceSettings()) {
  const memoryMb = world.resources?.memoryMb ?? (world.id === 'caves' ? defaults.cavesMemoryMb : defaults.masterMemoryMb)
  return { waitSec: world.resources?.readyWaitSec ?? defaults.shardReadyWaitSec,
    resourceLimits: resolveDstContainerResourceLimits({ memory: (memoryMb ?? 0) * 1024 * 1024 }) ?? { memory: 0 } }
}

/**
 * 集群启动协调：所有世界共用原监控器，主世界先就绪，每个从世界各有一次完整等待预算。
 * 调用方负责内容锁、镜像/绑定、互联配置及 Mod 同步。
 */
export async function runWorldStartup(app: FastifyInstance, input: {
  task: StartupTask
  runtime: ContainerRuntime
  plans: WorldStartupPlan[]
  modCount: number
  isCancelled: () => boolean
  probe: (ref: ContainerRef, worldId: string, remoteShardId: string | undefined, context: { signal: AbortSignal, deadline: number }) => Promise<DstStartupProbe | null>
  startupFailure: (worldId: string) => InstanceStartupDiagnosis | null
  runtimeFatalFailure?: (worldId: string) => InstanceStartupDiagnosis | null
  protectOom?: (worldId: string) => Promise<void>
  onStarted?: (world: WorldDefinition, ref: ContainerRef) => void
  previousReport?: InstanceStartupSnapshot | null
  pollIntervalMs?: number
  publicLobby?: boolean
  lobbyRetryGraceSec?: number
  masterLogPath?: string
}): Promise<void> {
  const { task, runtime } = input
  const manifest = worldManifestSchema.parse({ version: 1, worlds: input.plans.map(plan => plan.world) })
  initializeStartupWorlds(task, manifest.worlds)
  const state = (id: string) => task.snapshot.worlds![id]!
  const primary = input.plans.find(plan => plan.world.role === 'master')!
  const plans = [primary, ...input.plans.filter(plan => plan !== primary)]
  for (const plan of plans) {
    if (!Number.isFinite(plan.waitSec) || plan.waitSec <= 0) throw new Error('世界启动等待期限无效')
    if (plan.world.enabled && (!plan.spec || plan.spec.instanceId !== task.instanceId || plan.spec.shard !== plan.world.id
      || plan.spec.name !== buildShardContainerName(task.instanceId, plan.world.id))) throw new Error('世界启动规格与当前实例不一致')
  }
  const cancelled = () => !isCurrentStartupTask(task) || input.isCancelled()
  const failed = () => task.snapshot.status === 'failed'
  const refs = new Map<string, ContainerRef>()
  const wasResuming = task.snapshot.phase !== 'queued' && task.snapshot.phase !== 'prepare'
  const restored = { phase: task.snapshot.phase, phaseDeadlineAt: task.snapshot.phaseDeadlineAt,
    phaseStartedAt: task.snapshot.phaseStartedAt, activeWorldId: task.snapshot.activeWorldId, diagnosis: task.snapshot.diagnosis }
  if (wasResuming) for (const plan of plans) {
    const recorded = state(plan.world.id).runtimeRef
    if (recorded) refs.set(plan.world.id, recorded)
  }

  const cleanup = async (targets: ContainerRef[]) => {
    const ordered = [...targets].sort((a, b) => Number(a.name === primary.spec!.name) - Number(b.name === primary.spec!.name))
    const errors: string[] = []
    for (const ref of ordered) {
      const id = plans.find(plan => plan.spec?.name === ref.name)?.world.id
      let cleaned = false
      try { cleaned = await cleanupWorldRuntime(runtime, ref) }
      catch (error) { app.log.warn({ instanceId: task.instanceId, err: error }, '世界清理失败') }
      if (id) {
        state(id).cleanupCompleted = cleaned
        if (cleaned) {
          if (state(id).state !== 'failed') state(id).state = 'stopped'
          state(id).readyAt = null
          delete state(id).runtimeRef
          refs.delete(id)
        }
      }
      if (!cleaned) errors.push(id ?? ref.name)
    }
    if (errors.length) throw new Error(`世界清理未完成：${errors.join('、')}`)
  }

  const guard = async (plan: WorldStartupPlan, count = 1) => {
    const host = await sampleHostResources(runtime)
    const reading = host ? { ...host, poolAvailableMb: host.budget.state === 'protected' && host.budget.maxMb != null && host.budget.currentMb != null ? Math.max(0, host.budget.maxMb - host.budget.currentMb) : null } : undefined
    const measured = (item: WorldStartupPlan) => input.previousReport?.worlds?.[item.world.id]?.memoryAndSwapPeakMb
      ?? (item.world.role === 'master' ? input.previousReport?.master.memoryAndSwapPeakMb : item.world.id === 'caves' ? input.previousReport?.caves.memoryAndSwapPeakMb : null)
      ?? state(item.world.id).memoryAndSwapPeakMb ?? 0
    const demand = count === 1 ? measured(plan) : plans.filter(item => item.world.enabled).reduce((sum, item) => sum + measured(item), 0)
    const limits = plan.spec?.resourceLimits ?? resolveWorldStartupSettings(plan.world).resourceLimits
    const pressure = assessHostMemoryForHeavyOperation('dst-container-start', { shardCount: count, modCount: input.modCount,
      memoryCapMb: limits.memory ? limits.memory / 1024 / 1024 : null, measuredDemandMb: demand }, reading)
    await recordStartupSwapAdvice(task, host, pressure.requiredMb)
    return { pressure, protectedPool: host?.budget.state === 'protected' }
  }

  const start = async (plan: WorldStartupPlan) => {
    const checkpoint = state(plan.world.id)
    const existing = await runtime.findByName(plan.spec!.name)
    if (cancelled()) return { ok: false as const, message: '启动已取消' }
    if (existing) {
      if (!wasResuming || !checkpoint.runtimeRef || existing.id !== checkpoint.runtimeRef.id) return { ok: false as const, message: '仍存在未清理的世界，请先停止实例' }
      existing.runtimeIdentity = checkpoint.runtimeRef.runtimeIdentity
      refs.set(plan.world.id, existing)
      return { ok: true as const, ref: existing, baselineRestarts: checkpoint.restartBaseline ?? null }
    }
    if (checkpoint.runtimeRef || checkpoint.state === 'ready') return { ok: false as const, message: '恢复启动时世界运行资源已丢失' }
    const budget = await guard(plan)
    if (cancelled()) return { ok: false as const, message: '启动已取消' }
    if (!budget.pressure.ok) return { ok: false as const, message: budget.pressure.detail }
    const spec = { ...plan.spec!, resourceLimits: plan.spec!.resourceLimits ?? resolveWorldStartupSettings(plan.world).resourceLimits,
      ...(budget.protectedPool ? { memoryParent: DST_MEMORY_SLICE } : {}) }
    checkpoint.startedAt = new Date().toISOString()
    checkpoint.cleanupCompleted = false
    checkpoint.creationPending = true
    await persistStartupTask(task)
    if (cancelled()) { checkpoint.creationPending = false; return { ok: false as const, message: '启动已取消' } }
    let ref: ContainerRef | undefined
    try {
      ref = await runtime.createShardContainer(spec)
      checkpoint.creationPending = false
      refs.set(plan.world.id, ref)
      checkpoint.runtimeRef = ref
      if (!cancelled()) await persistStartupTask(task)
      if (cancelled()) return { ok: false as const, message: '启动已取消', ref }
      await runtime.start(ref)
      if (cancelled()) return { ok: false as const, message: '启动已取消', ref }
      const inspected: ContainerInspect = await runtime.inspect(ref).catch(() => ({ ...ref!, running: false, probeFailed: true }))
      if (inspected.runtimeIdentity) ref.runtimeIdentity = inspected.runtimeIdentity
      checkpoint.runtimeRef = { ...ref }
      checkpoint.restartBaseline = inspected.probeFailed ? null : inspected.restarts ?? 0
      await persistStartupTask(task)
      if (plan === primary) await updateGameInstanceRuntime(task.instanceId, { status: 'running', containerId: ref.id,
        runtimeStartedAt: checkpoint.startedAt, runtimeReadyAt: null, lastError: null, runtimeFailureKind: null, whereStartupTaskId: task.snapshot.taskId })
      if (!cancelled()) input.onStarted?.(plan.world, ref)
      return { ok: true as const, ref, baselineRestarts: checkpoint.restartBaseline }
    }
    catch (error) { checkpoint.creationPending = false; return { ok: false as const, message: error instanceof Error ? error.message : '世界启动失败', ref } }
  }

  try {
    await persistStartupTask(task)
    if (!wasResuming) {
      const budget = await guard(primary, plans.filter(plan => plan.world.enabled).length)
      if (cancelled()) return
      if (!budget.pressure.ok) throw new Error(budget.pressure.detail)
      task.snapshot.activeWorldId = primary.world.id
      await changeStartupPhase(task, 'master_loading', new Date(Date.now() + primary.waitSec * 1000).toISOString())
    }
    const master = await start(primary)
    if (cancelled()) return
    if (!master.ok) throw new Error(master.message)
    const run = (secondary?: WorldStartupPlan) => runStartupMonitor(app, {
      task, runtime, masterRef: master.ref, startedAt: state(primary.world.id).startedAt ?? task.snapshot.startedAt,
      cavesRef: secondary ? refs.get(secondary.world.id) : undefined,
      baselineRestarts: state(primary.world.id).restartBaseline ?? master.baselineRestarts,
      waitSec: secondary?.waitSec ?? primary.waitSec, pollIntervalMs: input.pollIntervalMs,
      isCancelled: input.isCancelled, worldContext: { primaryId: primary.world.id, secondaryId: secondary?.world.id, complete: false },
      publicLobby: input.publicLobby,
      lobbyRetryGraceSec: input.lobbyRetryGraceSec,
      masterLogPath: input.masterLogPath,
      startupFailure: role => input.startupFailure(role === 'caves' && secondary ? secondary.world.id : primary.world.id),
      runtimeFatalFailure: input.runtimeFatalFailure
        ? role => input.runtimeFatalFailure!(role === 'caves' && secondary ? secondary.world.id : primary.world.id)
        : undefined,
      protectOom: input.protectOom ? role => input.protectOom!(role === 'caves' && secondary ? secondary.world.id : primary.world.id) : undefined,
      probe: (ref, role, remote, context) => input.probe(ref, role === 'caves' && secondary ? secondary.world.id : primary.world.id, remote, context),
      startCaves: secondary ? () => start(secondary) : undefined,
      cleanup: targets => cleanup(state(primary.world.id).state === 'failed' ? [...refs.values()] : targets),
    })
    if (!wasResuming || state(primary.world.id).state !== 'ready' || !plans.some(plan => plan !== primary && plan.world.enabled)) await run()
    if (cancelled() || failed()) return
    for (const plan of plans.filter(item => item !== primary && item.world.enabled)) {
      const validatingEarlierWorld = wasResuming && plan.world.id !== restored.activeWorldId && state(plan.world.id).state === 'ready'
      await run(plan)
      if (cancelled() || failed()) return
      if (validatingEarlierWorld) {
        Object.assign(task.snapshot, restored)
        await persistStartupTask(task)
      }
    }
    if (!cancelled()) {
      delete task.snapshot.activeWorldId
      await changeStartupPhase(task, 'ready')
      instanceConsoleLogStore.appendSystem(task.instanceId, '实例已就绪，所有启用世界已完成加载和连接')
      void getGameInstanceById(task.instanceId)
        .then(inst => recordGoodBootModVersions(task.instanceId, inst?.installPath))
        .catch(() => {})
    }
  }
  catch (error) {
    if (!cancelled()) {
      const message = error instanceof Error ? error.message : '世界启动失败'
      state(primary.world.id).state = 'failed'
      state(primary.world.id).diagnosis = { code: 'world_start_failed', message }
      task.snapshot.diagnosis = { code: 'world_start_failed', message }
      await changeStartupPhase(task, 'failed')
      await cleanup([...refs.values()]).catch(cleanupError => app.log.warn({ err: cleanupError }, '启动失败清理未完成'))
      await persistStartupTask(task)
      await updateGameInstanceRuntime(task.instanceId, { status: 'error', lastError: message, lastErrorPhase: 'runtime',
        ...(refs.size === 0 ? { containerId: null, runtimePid: null, runtimeStartedAt: null, runtimeReadyAt: null } : {}),
        whereStartupTaskId: task.snapshot.taskId })
    }
  }
  finally {
    const protectedStop = task.snapshot.protectionStop || Object.values(task.snapshot.worlds!).some(world => world.protectionStop)
    // 面板关闭只暂停监控，保留进程与原期限；用户停止由 cancelled 检查点明确标记。
    const suspended = task.controller.signal.aborted && task.snapshot.status === 'running' && !input.isCancelled()
    if (!protectedStop && !suspended && (task.snapshot.status === 'cancelled' || currentStartupTask(task.instanceId) !== task || input.isCancelled())) {
      task.snapshot.status = 'cancelled'; task.snapshot.phase = 'cancelled'; task.snapshot.phaseDeadlineAt = null
      await cleanup([...refs.values()]).catch(error => app.log.warn({ err: error }, '取消启动后清理未完成'))
    }
    else if (protectedStop && input.isCancelled()) {
      // 保护可能发生在 create 尚未返回时；迟到资源仍须收走，已就绪的健康世界继续运行。
      const targets = plans.filter(plan => state(plan.world.id).protectionStop || state(plan.world.id).state !== 'ready')
      for (const plan of targets) state(plan.world.id).creationPending = false
      await cleanup(targets.flatMap(plan => refs.has(plan.world.id) ? [refs.get(plan.world.id)!] : []))
        .catch(error => app.log.warn({ err: error }, '保护后清理迟到世界未完成'))
      for (const plan of targets) {
        const world = state(plan.world.id)
        if (world.protectionStop) world.protectionStop.cleanupCompleted = !!world.cleanupCompleted
      }
      if (task.snapshot.protectionStop) task.snapshot.protectionStop.cleanupCompleted = Object.values(task.snapshot.worlds!).every(world => !world.enabled || world.cleanupCompleted)
    }
    for (const world of Object.values(task.snapshot.worlds!)) {
      if ((task.snapshot.status === 'failed' || task.snapshot.status === 'cancelled') && world.state === 'pending') world.state = 'stopped'
    }
    if (currentStartupTask(task.instanceId) === task) await persistStartupTask(task)
  }
}
