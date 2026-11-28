import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { HostResourceSnapshot, InstanceStartupSnapshot } from '../../../../shared/contracts/instance-resources'
import type { WorldDefinition } from '../../../../shared/contracts/world'
import { buildStartupSwapAdvice } from '../../infra/container/host-resource-guard'
import { updateGameInstanceRuntime } from '../../shared/db'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { abortableDelay } from '../../shared/abort'
import { getGameInstanceById } from '../../shared/db'

export interface StartupTask {
  instanceId: string
  controller: AbortController
  snapshot: InstanceStartupSnapshot
}

/** 恢复 JSON 检查点后重建投影引用，不能让两个旧字段覆盖动态世界表。 */
export function linkStartupWorldProjections(snapshot: InstanceStartupSnapshot): void {
  if (!snapshot.worlds) return
  const primary = snapshot.primaryWorldId && snapshot.worlds[snapshot.primaryWorldId]
  if (primary) snapshot.master = primary
  snapshot.caves = snapshot.worlds.caves ?? { state: 'disabled', memoryPeakMb: null }
}

export function initializeStartupWorlds(task: StartupTask, worlds: WorldDefinition[]): void {
  if (task.snapshot.worlds) {
    if (worlds.length !== Object.keys(task.snapshot.worlds).length || worlds.some(world => {
      const recorded = task.snapshot.worlds![world.id]
      return !recorded || recorded.role !== world.role || recorded.kind !== world.kind || recorded.enabled !== world.enabled
        || recorded.directory != null && recorded.directory !== world.directory
    })) throw new Error('世界集合已改变，不能恢复旧启动任务')
  }
  else task.snapshot.worlds = Object.fromEntries(worlds.map(world => [world.id, {
    displayName: world.displayName, directory: world.directory, kind: world.kind, role: world.role, enabled: world.enabled,
    state: world.enabled ? 'pending' as const : 'disabled' as const, memoryPeakMb: null,
  }]))
  const primary = worlds.find(world => world.role === 'master')
  if (!primary || !primary.enabled || worlds.filter(world => world.role === 'master').length !== 1) throw new Error('启动任务必须恰好有一个启用的主世界')
  task.snapshot.primaryWorldId = primary.id
  linkStartupWorldProjections(task.snapshot)
}

const tasks = new Map<string, StartupTask>()
const writes = new Map<string, Promise<void>>()
const progressCursors = new WeakMap<StartupTask, { lastId: number, seen: Set<string> }>()

export function refreshStartupProgress(task: StartupTask): void {
  let cursor = progressCursors.get(task)
  if (!cursor) { cursor = { lastId: 0, seen: new Set() }; progressCursors.set(task, cursor) }
  for (const line of instanceConsoleLogStore.listLogs(task.instanceId, cursor.lastId, 2000)) {
    cursor.lastId = Math.max(cursor.lastId, line.id)
    const worldId = line.worldId ?? line.shard
    if (task.snapshot.worlds && worldId) {
      if (worldId !== task.snapshot.activeWorldId || task.snapshot.worlds[worldId]?.state === 'ready') continue
    }
    else if (line.shard && task.snapshot[line.shard].state === 'ready') continue
    if (line.stream !== 'stdout' || Date.parse(line.at) < Date.parse(task.snapshot.startedAt)
      || /SteamNetworkingSockets|IsP2PPacketAvailable|IPC function call|BSPSTART:|RemoteCommandInput/.test(line.text)) continue
    // 去除时间前缀，重复 IPC / 查询或同样的加载行不算新进展。
    const text = line.text.replace(/^\[\d+:\d+:\d+\]:\s*/, '')
    if (cursor.seen.has(text)) continue
    cursor.seen.add(text)
    if (cursor.seen.size > 4000) cursor.seen.delete(cursor.seen.values().next().value!)
    task.snapshot.lastProgressAt = line.at
  }
}
const queue: Array<{ task: StartupTask, run: () => Promise<void> }> = []
let draining = false

export function startupIsActive(snapshot: InstanceStartupSnapshot | null | undefined): boolean {
  return snapshot?.status === 'queued' || snapshot?.status === 'running'
}

export function currentStartupTask(instanceId: string): StartupTask | undefined {
  return tasks.get(instanceId)
}

export function releaseStartupTask(task: StartupTask): void {
  if (tasks.get(task.instanceId) === task) tasks.delete(task.instanceId)
}

/** 面板退出只中断监控，保留检查点供下次恢复原期限。 */
export async function suspendStartupTasks(): Promise<void> {
  await Promise.all([...tasks.values()].map(async (task) => {
    task.controller.abort()
    if (startupIsActive(task.snapshot)) await persistStartupTask(task).catch(() => {})
    releaseStartupTask(task)
  }))
}

export function isCurrentStartupTask(task: StartupTask): boolean {
  return tasks.get(task.instanceId) === task && !task.controller.signal.aborted
}

export function startupSummary(snapshot: InstanceStartupSnapshot, now = Date.now()): InstanceStartupSnapshot {
  linkStartupWorldProjections(snapshot)
  const at = startupIsActive(snapshot) ? now : Date.parse(snapshot.updatedAt)
  return {
    ...snapshot,
    elapsedSeconds: Math.max(0, Math.floor((at - Date.parse(snapshot.startedAt)) / 1000)),
    remainingSeconds: startupIsActive(snapshot) && snapshot.phaseDeadlineAt
      ? Math.max(0, Math.ceil((Date.parse(snapshot.phaseDeadlineAt) - now) / 1000))
      : null,
  }
}

export function getStartupSnapshot(instanceId: string, fallback?: InstanceStartupSnapshot | null): InstanceStartupSnapshot | null {
  const snapshot = tasks.get(instanceId)?.snapshot ?? fallback
  return snapshot ? startupSummary(snapshot) : null
}

/** 复用启动监控自身的阶段期限，等待同一任务真正就绪或失败。 */
export async function waitForStartupTask(instanceId: string, taskId: string, signal?: AbortSignal) {
  for (;;) {
    signal?.throwIfAborted()
    const current = await getGameInstanceById(instanceId)
    const snapshot = getStartupSnapshot(instanceId, current?.lastStartupReport)
    if (!current || snapshot?.taskId !== taskId) throw new Error('启动任务已被替换或实例已删除')
    if (!startupIsActive(snapshot)) return snapshot
    await abortableDelay(250, signal)
  }
}

/** 同实例的检查点按顺序写入；旧任务的迟到写入不能覆盖新启动。 */
export async function persistStartupTask(task: StartupTask): Promise<void> {
  const snapshot = structuredClone(startupSummary(task.snapshot))
  const previous = writes.get(task.instanceId) ?? Promise.resolve()
  const write = previous.catch(() => {}).then(async () => {
    if (tasks.get(task.instanceId) !== task) return
    await updateGameInstanceRuntime(task.instanceId, { lastStartupReport: snapshot })
  })
  writes.set(task.instanceId, write)
  try { await write }
  finally { if (writes.get(task.instanceId) === write) writes.delete(task.instanceId) }
}

/** 保留本轮首次确认的不足现场，快速失败也能通过启动摘要取到命令。 */
export async function recordStartupSwapAdvice(task: StartupTask, host: HostResourceSnapshot | null, requiredMb: number): Promise<void> {
  if (!isCurrentStartupTask(task) || task.snapshot.swapAdvice || !host || host.source === 'unknown') return
  const advice = buildStartupSwapAdvice(host, requiredMb)
  if (!advice) return
  task.snapshot.swapAdvice = advice
  await persistStartupTask(task)
}

export function createStartupTask(instanceId: string, previous?: InstanceStartupSnapshot): StartupTask {
  const at = new Date().toISOString()
  const task: StartupTask = {
    instanceId,
    controller: new AbortController(),
    snapshot: previous ? structuredClone(previous) : {
      taskId: randomUUID(), status: 'queued', phase: 'queued',
      startedAt: at, phaseStartedAt: at, phaseDeadlineAt: null, updatedAt: at,
      elapsedSeconds: 0, remainingSeconds: null, lastProgressAt: at,
      master: { state: 'pending', memoryPeakMb: null },
      caves: { state: 'pending', memoryPeakMb: null }, diagnosis: null,
    },
  }
  tasks.set(instanceId, task)
  linkStartupWorldProjections(task.snapshot)
  return task
}

export async function changeStartupPhase(
  task: StartupTask,
  phase: InstanceStartupSnapshot['phase'],
  deadlineAt: string | null = null,
): Promise<void> {
  if (!isCurrentStartupTask(task)) return
  const at = new Date().toISOString()
  task.snapshot = { ...task.snapshot, phase, phaseStartedAt: at, phaseDeadlineAt: deadlineAt, updatedAt: at,
    status: phase === 'ready' ? 'success' : phase === 'failed' ? 'failed' : phase === 'cancelled' ? 'cancelled' : 'running' }
  await persistStartupTask(task)
}

export function cancelStartupTask(instanceId: string): void {
  const task = tasks.get(instanceId)
  if (!task) return
  task.controller.abort()
  if (!startupIsActive(task.snapshot)) return
  task.snapshot = { ...task.snapshot, status: 'cancelled', phase: 'cancelled',
    phaseDeadlineAt: null, updatedAt: new Date().toISOString(), diagnosis: null }
  // 生命周期调用方会继续执行停机，不让检查点写入阻塞取消信号。
  void persistStartupTask(task).catch(() => {})
}

/** 本地节点同一时间只加载一个实例；排队阶段没有分片 deadline。 */
export function enqueueStartupTask(task: StartupTask, run: () => Promise<void>): void {
  // 队列可能由另一个实例的调用链消费，必须保留本次内容操作的互斥所有者。
  queue.push({ task, run: AsyncLocalStorage.bind(run) })
  if (draining) return
  draining = true
  setImmediate(() => { void drainQueue() })
}

async function drainQueue(): Promise<void> {
  try {
    while (queue.length) {
      const job = queue.shift()!
      if (!isCurrentStartupTask(job.task)) continue
      try { await job.run() }
      catch (error) {
        if (!isCurrentStartupTask(job.task)) continue
        job.task.snapshot.diagnosis = { code: 'startup_internal_error', message: '启动任务发生异常，请查看控制台' }
        await changeStartupPhase(job.task, 'failed').catch(() => {})
        // run 的调用方负责运行时清理与错误记录。
        if (process.env.BSP_UNIT_TEST !== '1') process.stderr.write(`启动任务异常：${String(error)}\n`)
      }
      finally { job.task.controller.abort() }
    }
  }
  finally { draining = false }
}
