import type { FastifyInstance } from 'fastify'
import type { DbGameInstance } from '../../shared/db'
import type { ContainerRef } from '../../infra/container/types'
import type { MemoryProtectionStop, ResourceSnapshot } from '../../../../shared/contracts/instance-resources'
import { listGameInstances } from '../../shared/db'
import { getContainerRuntime, buildMasterContainerName, buildCavesContainerName } from '../../infra/container'
import { DST_MEMORY_SLICE, sampleHostResources, sampleRuntimeResources } from '../../infra/container/memory-budget'
import { readBrandEnv } from '../../../../shared/brand-env'
import { LOCAL_NODE_ID } from '../../shared/dst/local-dst-instance'
import { currentStartupTask, getStartupSnapshot, refreshStartupProgress, startupIsActive } from './startup-state'
import { protectInstanceMemory, protectExitedShardOom } from './container-lifecycle'
import { MemoryPressureWindow, confirmedOom, shardPressure } from './memory-pressure'
import { findRecordedWorldRef } from './world-runtime-state'

const windows = new Map<string, Map<string, { identity: string | null, pressure: MemoryPressureWindow, baseline: ResourceSnapshot | null }>>()
const poolWindow = new MemoryPressureWindow()
const hostWindow = new MemoryPressureWindow()
let timer: NodeJS.Timeout | undefined
let inFlight = false
type WorldSample = { id: string, label: string, primary: boolean, protected: boolean, loading: boolean, ref?: ContainerRef, resources: ResourceSnapshot | null, baseline?: ResourceSnapshot }
type Sample = { instance: DbGameInstance, worlds: WorldSample[], refs: ContainerRef[], master: ResourceSnapshot | null, caves: ResourceSnapshot | null, loading: boolean, progress?: number }

export async function inspectMemoryProtection(app: FastifyInstance): Promise<void> {
  const runtime = getContainerRuntime()
  const host = await sampleHostResources(runtime)
  const instances = (await listGameInstances()).filter(instance => instance.nodeId === LOCAL_NODE_ID && instance.runtimeFailureKind !== 'memory_protection' && instance.status === 'running')
  for (const key of windows.keys()) if (!instances.some(i => i.id === key)) windows.delete(key)
  const samples: Sample[] = []
  for (const instance of instances) {
    const task = currentStartupTask(instance.id)
    if (task) refreshStartupProgress(task)
    const snapshot = getStartupSnapshot(instance.id, instance.lastStartupReport)
    const worlds: WorldSample[] = snapshot?.worlds ? await Promise.all(Object.entries(snapshot.worlds).filter(([, world]) => world.enabled).map(async ([id, world]) => {
      const ref = await findRecordedWorldRef(runtime, instance.id, id, world).catch(() => undefined)
      return { id, label: world.displayName, primary: world.role === 'master', protected: !!world.protectionStop,
        loading: world.state === 'loading', ref, resources: ref ? await sampleRuntimeResources(runtime, ref) : null, baseline: world.resourceBaseline }
    })) : await Promise.all((['master', 'caves'] as const).map(async id => {
      const ref = await runtime.findByName(id === 'master' ? buildMasterContainerName(instance.id) : buildCavesContainerName(instance.id)).catch(() => undefined)
      return { id, label: id === 'master' ? '主世界' : '洞穴', primary: id === 'master', protected: !!snapshot?.[id].protectionStop,
        loading: snapshot?.[id].state === 'loading', ref, resources: ref ? await sampleRuntimeResources(runtime, ref) : null, baseline: snapshot?.[id].resourceBaseline }
    }))
    const master = worlds.find(world => world.primary)?.resources ?? null
    const caves = worlds.find(world => world.id === 'caves')?.resources ?? null
    const loading = startupIsActive(snapshot)
    samples.push({ instance, worlds, refs: worlds.flatMap(world => world.ref ? [world.ref] : []), master, caves, loading,
      progress: loading ? Date.parse(snapshot?.lastProgressAt ?? snapshot?.phaseStartedAt ?? '') : undefined })
  }
  const at = Date.now()
  const stop = async (sample: Sample, code: MemoryProtectionStop['code'], message: string, target?: WorldSample) => protectInstanceMemory(app, sample.instance,
    { code, message, master: sample.master, caves: sample.caves, host,
      ...(sample.instance.lastStartupReport?.worlds ? { worlds: Object.fromEntries(sample.worlds.map(world => [world.id, world.resources])) } : {}) },
    !target || target.primary ? sample.refs : target.ref ? [target.ref] : [],
    !target || target.primary ? 'instance' : sample.instance.lastStartupReport?.worlds ? { worldId: target.id } : 'caves')
  for (const sample of samples) {
    let state = windows.get(sample.instance.id)
    if (!state) {
      state = new Map()
      windows.set(sample.instance.id, state)
    }
    for (const key of state.keys()) if (!sample.worlds.some(world => world.id === key)) state.delete(key)
    for (const world of sample.worlds) {
      if (world.protected) { state.delete(world.id); continue }
      const identity = world.resources?.runtimeIdentity ?? null
      let window = state.get(world.id)
      if (!window || identity !== window.identity) {
        window = { identity, pressure: new MemoryPressureWindow(), baseline: matchingBaseline(world.resources, world.baseline) }
        state.set(world.id, window)
      }
      if (confirmedOom(world.resources, window.baseline)) {
        await stop(sample, 'oom', `${world.label}发生 OOM，已保护停止${world.primary ? '实例' : `${world.label}，主世界继续运行`}`, world); return
      }
      if (world.ref && world.resources?.oomKilled === true && await protectExitedShardOom(app, sample.instance, world.ref)) return
      if (window.pressure.observe({ at, ...shardPressure(world.resources), requireReclaim: true, lastProgressAt: world.loading ? sample.progress : undefined })) {
        await stop(sample, 'shard_memory_pressure', `${world.label}持续触及实际限额、回收内存并严重停顿至少 15 秒`, world); return
      }
    }
  }
  const eligible = samples.filter(sample => sample.refs.length && sample.master?.memoryCurrentMb != null)
  const select = (candidates: Sample[]) => [...candidates].sort((a, b) => Number(b.loading) - Number(a.loading)
    || b.worlds.reduce((sum, world) => sum + (world.resources?.memoryCurrentMb ?? 0), 0) - a.worlds.reduce((sum, world) => sum + (world.resources?.memoryCurrentMb ?? 0), 0))[0]
  const shared = host?.budget
  const pooled = eligible.filter(sample => sample.worlds.filter(world => world.ref).every(world => world.resources?.memoryParent === DST_MEMORY_SLICE))
  const poolVictim = select(pooled)
  const poolPressure = shared?.state === 'protected' ? shardPressure({ ...sampleEmpty(), memoryCurrentMb: shared.currentMb, memoryMaxMb: shared.maxMb,
    memoryHighMb: shared.highMb, maxEvents: shared.maxEvents, highEvents: shared.highEvents, memoryPressureFullAvg10: shared.memoryPressureFullAvg10 }) : { severe: null, events: null }
  if (poolWindow.observe({ at, ...poolPressure, requireReclaim: true, lastProgressAt: poolVictim?.progress }) && poolVictim) {
    await stop(poolVictim, 'shared_memory_pressure', '游戏共享物理预算持续耗尽并严重停顿至少 15 秒'); poolWindow.reset(); hostWindow.reset(); return
  }
  const headroom = Number(readBrandEnv('BSP_HOST_MEMORY_HEADROOM_MB')) || 512
  const severe = !host || host.source === 'unknown' || host.availableMb == null || host.memoryPressureFullAvg10 == null ? null
    : host.availableMb < Math.max(256, headroom / 2) && host.memoryPressureFullAvg10 >= 20
  if (hostWindow.observe({ at, severe })) {
    const victim = select(eligible)
    if (victim) await stop(victim, 'host_memory_pressure', '宿主机可用内存持续不足且内存严重停顿至少 15 秒')
    hostWindow.reset(); poolWindow.reset()
  }
}
function matchingBaseline(current: ResourceSnapshot | null, recorded?: ResourceSnapshot): ResourceSnapshot | null {
  return current?.runtimeIdentity && current.runtimeIdentity === recorded?.runtimeIdentity ? recorded : current
}
function sampleEmpty(): ResourceSnapshot {
  return { memoryCurrentMb: null, memoryPeakMb: null, memoryMaxMb: null, memoryHighMb: null, swapCurrentMb: null, swapMaxMb: null,
    highEvents: null, maxEvents: null, oomKillCount: null, memoryPressureFullAvg10: null, throttledUsec: null, exitCode: null, restarts: null, oomKilled: null, measuredAt: '' }
}
export function startMemoryProtectionWatch(app: FastifyInstance): void {
  if (timer || process.env.BSP_UNIT_TEST === '1') return
  timer = setInterval(() => {
    if (inFlight) return
    inFlight = true
    void inspectMemoryProtection(app).catch(error => { hostWindow.reset(); poolWindow.reset(); windows.clear(); app.log.warn({ err: error }, '内存保护采样失败，连续压力窗口已重置') }).finally(() => { inFlight = false })
  }, 5000)
  timer.unref()
}
export function stopMemoryProtectionWatch(): void { clearInterval(timer); timer = undefined; windows.clear(); hostWindow.reset(); poolWindow.reset() }
