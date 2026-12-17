import type { ContainerInspect, ContainerRef, ContainerRuntime } from '../../infra/container/types'
import type { HostResourceSnapshot, InstanceStartupDiagnosis, InstanceStartupSnapshot } from '../../../../shared/contracts/instance-resources'
import type { DbGameInstance } from '../../shared/db'
import { worldIdSchema, type WorldDefinition, type WorldId } from '../../../../shared/contracts/world'
import { getContainerRuntime } from '../../infra/container'
import { buildCavesContainerName, buildMasterContainerName } from '../../infra/container/naming'
import { DST_CLUSTER_NAME, DST_CONF_DIR, DST_STORAGE_DIR } from '../../infra/game-adapter/dst/constants'
import { hasInstanceWorldManifest, resolveInstanceWorld } from '../../infra/game-adapter/dst/world-registry'
import { getGameInstanceById } from '../../shared/db/index'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { cancelStartupTask } from './startup-state'
import { findRecordedWorldRef, recordedInstanceWorlds } from './world-runtime-state'

export type ConsoleCommandShard = WorldId

export interface InstanceShardRuntimeProbe {
  /** 该分片是否存在运行时单元（从未创建或已被移除时为 false） */
  unitExists: boolean
  /** 运行时快照；运行时不可达时为 null（此时不能据此判定已停止） */
  snapshot: ContainerInspect | null
}

export interface CachedShardLogProbe {
  logPath: string
  startedAt: string | null | undefined
  fingerprint: string
  ready: boolean
  failure: InstanceStartupDiagnosis | null
}

const CONSOLE_SHARD_LABEL: Record<'master' | 'caves', string> = {
  master: '地上',
  caves: '洞穴',
}

/**
 * 分片日志来源已改为 systemd 直接追加到面板可读的文件（见 NativeSystemdRuntime），
 * 不再依赖 journald 权限。这里保留一条兜底：万一文件读不到，至少告诉用户去哪找
 * 游戏自己写的 server_log.txt。
 */
const JOURNAL_PERMISSION_HINT = /No journal files were opened|insufficient permissions/i

export const memoryProtectionInFlight = new Set<string>()
export const stoppingInstances = new Map<string, number>()
export const shardLogProbeCache = new Map<string, CachedShardLogProbe>()
export const cavesStartGenerations = new Map<string, number>()
const logFollowAbortControllers = new Map<string, AbortController>()

export const isMemoryProtectionInFlight = (id: string) => memoryProtectionInFlight.has(id)
export const isInstanceStopping = (id: string) => stoppingInstances.has(id)
export const runtimeMemoryEpoch = (instance: DbGameInstance) => `${instance.containerId ?? ''}|${instance.runtimeStartedAt ?? ''}|${instance.lastStartupReport?.taskId ?? ''}`
export const instanceRuntimeGeneration = (instanceId: string) => cavesStartGenerations.get(instanceId) ?? 0

export function hostGuardReading(host: HostResourceSnapshot) {
  return {
    ...host,
    poolAvailableMb: host.budget.state === 'protected' && host.budget.maxMb != null && host.budget.currentMb != null
      ? Math.max(0, host.budget.maxMb - host.budget.currentMb)
      : null,
  }
}

export function measuredStartupDemand(report: InstanceStartupSnapshot | null | undefined, caves: boolean) {
  const master = report?.planningDemand?.masterMb ?? report?.master.memoryAndSwapPeakMb
  const cave = report?.planningDemand?.cavesMb ?? report?.caves.memoryAndSwapPeakMb
  return master == null && cave == null ? null : (master ?? 0) + (caves ? cave ?? 0 : 0)
}

/**
 * 每次启动/停止自增的代号，用来作废还在等待中的洞穴启动任务。
 *
 * 后台任务要等主世界就绪（可能好几分钟）才动手。这段时间里用户完全可能又点了一次
 * 停止或重新启动：旧任务若不感知，就会在实例已经被停机之后把洞穴拉起来、还会顺手挂上
 * 一个再也停不掉的日志跟随。代号变了就静默退出，并把已经起来的残留分片收掉。
 */
export function bumpCavesStartGeneration(instanceId: string, target: 'all' | 'master' | 'caves' = 'all'): number {
  cancelStartupTask(instanceId)
  if (target !== 'caves') shardLogProbeCache.delete(`${instanceId}:master`)
  if (target !== 'master') shardLogProbeCache.delete(`${instanceId}:caves`)
  const next = (cavesStartGenerations.get(instanceId) ?? 0) + 1
  cavesStartGenerations.set(instanceId, next)
  return next
}

export function isCurrentCavesStartGeneration(instanceId: string, generation: number): boolean {
  return (cavesStartGenerations.get(instanceId) ?? 0) === generation
}

function logFollowKey(instanceId: string, shard: string) {
  return `${instanceId}:${shard}`
}

export function stopLogFollow(instanceId: string) {
  for (const [key, controller] of logFollowAbortControllers.entries()) {
    if (key === instanceId || key.startsWith(`${instanceId}:`)) {
      controller.abort()
      logFollowAbortControllers.delete(key)
    }
  }
}

export function stopShardLogFollow(instanceId: string, shard: string) {
  const key = logFollowKey(instanceId, shard)
  logFollowAbortControllers.get(key)?.abort()
  logFollowAbortControllers.delete(key)
}

/** 实例目录内游戏自己写的启动日志（面板读不到分片日志时，用户据此排查崩溃原因） */
function resolveShardGameLogHint(shard: ConsoleCommandShard): string {
  const shardDir = shard === 'caves' ? 'Caves' : 'Master'
  return `${DST_STORAGE_DIR}/${DST_CONF_DIR}/${DST_CLUSTER_NAME}/${shardDir}/server_log.txt`
}

export function startShardLogFollow(
  instanceId: string,
  ref: ContainerRef,
  shard: string,
  world?: Pick<WorldDefinition, 'displayName' | 'directory'>,
) {
  stopShardLogFollow(instanceId, shard)
  const key = logFollowKey(instanceId, shard)
  const controller = new AbortController()
  logFollowAbortControllers.set(key, controller)
  const legacyShard = shard === 'master' || shard === 'caves' ? shard : null
  const label = world?.displayName ?? (legacyShard ? CONSOLE_SHARD_LABEL[legacyShard] : shard)
  instanceConsoleLogStore.appendSystem(instanceId, `已连接${label}运行时，开始采集控制台输出`, legacyShard, legacyShard ? undefined : shard)
  void (async () => {
    const runtime = getContainerRuntime()
    let permissionHintShown = false
    try {
      for await (const line of runtime.logs(ref, { follow: true, tail: 100, signal: controller.signal })) {
        if (controller.signal.aborted) {
          break
        }
        if (JOURNAL_PERMISSION_HINT.test(line.text)) {
          // 万一还是读到了系统日志的报错（不是游戏输出）：换成一句能指导排查的说明，
          // 否则控制台看起来像「服务器什么都没说」，把真正的崩溃原因藏起来。
          if (!permissionHintShown) {
            permissionHintShown = true
            instanceConsoleLogStore.appendSystem(
              instanceId,
              `${label}分片日志暂时取不到。请查看实例目录的 ${world ? `${DST_STORAGE_DIR}/${DST_CONF_DIR}/${DST_CLUSTER_NAME}/${world.directory}/server_log.txt` : resolveShardGameLogHint(legacyShard ?? 'master')}，或服务器上的 systemctl --user status 输出`,
              legacyShard,
              legacyShard ? undefined : shard,
            )
          }
          continue
        }
        if (legacyShard) instanceConsoleLogStore.appendDockerLine(instanceId, line.text, legacyShard)
        else instanceConsoleLogStore.appendWorldLine(instanceId, line.text, shard)
      }
    }
    catch (error) {
      if (!controller.signal.aborted) {
        const message = error instanceof Error ? error.message : String(error)
        instanceConsoleLogStore.appendSystem(instanceId, `${label}日志流中断: ${message}`, legacyShard, legacyShard ? undefined : shard)
      }
    }
  })()
}

export function startContainerLogFollow(instanceId: string, ref: ContainerRef) {
  startShardLogFollow(instanceId, ref, 'master')
}

export function startManagedWorldLogFollow(instanceId: string, ref: ContainerRef, world: WorldDefinition) {
  startShardLogFollow(instanceId, ref, world.id, world)
}

export async function readRecentContainerLogLines(runtime: ContainerRuntime, ref: ContainerRef, tail = 20): Promise<string[]> {
  const lines: string[] = []
  try {
    for await (const line of runtime.logs(ref, { tail })) {
      lines.push(line.text)
    }
  }
  catch {
    return []
  }
  return lines.slice(-tail)
}

export async function readRecentContainerLogs(runtime: ContainerRuntime, ref: ContainerRef, tail = 20): Promise<string> {
  return readRecentContainerLogLines(runtime, ref, tail).then(rows => rows.join('\n').trim())
}

export async function resolveInstanceContainerRef(instanceId: string): Promise<ContainerRef | undefined> {
  const instance = await getGameInstanceById(instanceId)
  const primary = instance && recordedInstanceWorlds(instance).find(world => world.checkpoint.role === 'master')
  if (primary) return findRecordedWorldRef(getContainerRuntime(), instanceId, primary.id, primary.checkpoint)
  const existing = await getContainerRuntime().findByName(buildMasterContainerName(instanceId))
  if (existing) return existing
  if (instance?.containerId) {
    return {
      id: instance.containerId,
      name: instance.containerId.endsWith('.service') ? instance.containerId.slice(0, -8) : buildMasterContainerName(instanceId),
    }
  }
  const runtime = getContainerRuntime()
  return runtime.findByName(buildMasterContainerName(instanceId))
}

export async function resolveCavesContainerRef(instanceId: string): Promise<ContainerRef | undefined> {
  const runtime = getContainerRuntime()
  return runtime.findByName(buildCavesContainerName(instanceId))
}

export async function resolveConsoleCommandContainerRef(
  instanceId: string,
  shard: ConsoleCommandShard,
): Promise<ContainerRef | undefined> {
  worldIdSchema.parse(shard)
  const instance = await getGameInstanceById(instanceId)
  const hasManifest = !!instance?.installPath && hasInstanceWorldManifest(instance.installPath)
  if (hasManifest || instance?.lastStartupReport?.worlds) {
    if (!instance?.installPath) throw new Error('实例安装目录不存在')
    if (!hasManifest) throw new Error('世界清单缺失，无法确认命令目标')
    const world = resolveInstanceWorld(instanceId, instance.installPath, shard)
    if (!world.enabled) return undefined
    return findRecordedWorldRef(getContainerRuntime(), instanceId, world.id, instance.lastStartupReport?.worlds?.[world.id])
  }
  if (shard === 'caves') {
    return resolveCavesContainerRef(instanceId)
  }
  if (shard === 'master') return resolveInstanceContainerRef(instanceId)
  throw new Error('该实例不存在指定世界')
}

export async function isInstanceContainerRunning(
  instanceId: string,
  shard?: ConsoleCommandShard,
): Promise<boolean> {
  const ref = shard === undefined ? await resolveInstanceContainerRef(instanceId) : await resolveConsoleCommandContainerRef(instanceId, shard)
  if (!ref) {
    return false
  }
  const runtime = getContainerRuntime()
  const inspect = await runtime.inspect(ref)
  return inspect.running
}

export async function isCavesContainerRunning(instanceId: string): Promise<boolean> {
  const ref = await resolveCavesContainerRef(instanceId)
  if (!ref) {
    return false
  }
  const runtime = getContainerRuntime()
  const inspect = await runtime.inspect(ref)
  return inspect.running
}

/**
 * 分片运行时快照：状态对账用它区分「运行中 / 崩溃后等待重启 / 真的停了 / 问不到」。
 * 把这四种情况压成一个布尔值正是实例状态在运行与停止之间来回跳的根源。
 */
export async function inspectInstanceShardRuntime(
  instanceId: string,
  shard: ConsoleCommandShard = 'master',
): Promise<InstanceShardRuntimeProbe> {
  const ref = await resolveConsoleCommandContainerRef(instanceId, shard)
  if (!ref) {
    return { unitExists: false, snapshot: null }
  }
  try {
    const snapshot = await getContainerRuntime().inspect(ref)
    return { unitExists: true, snapshot: snapshot.probeFailed ? null : snapshot }
  }
  catch {
    return { unitExists: true, snapshot: null }
  }
}

/** 读取指定分片容器最近日志行（不依赖面板内存日志流，面板重启后仍可用） */
export async function readRecentInstanceContainerLogLines(
  instanceId: string,
  tail = 80,
  shard: ConsoleCommandShard = 'master',
): Promise<string[]> {
  const ref = await resolveConsoleCommandContainerRef(instanceId, shard)
  if (!ref) {
    return []
  }
  const runtime = getContainerRuntime()
  const inspect = await runtime.inspect(ref)
  if (!inspect.running) {
    return []
  }
  return readRecentContainerLogLines(runtime, ref, tail)
}

/** 面板重启后，为仍在运行的实例重新挂载 Docker 日志流 */
export async function ensureInstanceContainerLogFollow(instanceId: string): Promise<void> {
  const runtime = getContainerRuntime()
  const instance = await getGameInstanceById(instanceId)
  if (instance?.lastStartupReport?.worlds) {
    for (const { id, checkpoint } of recordedInstanceWorlds(instance)) {
      if (!checkpoint.enabled || checkpoint.protectionStop) continue
      const ref = await findRecordedWorldRef(runtime, instance.id, id, checkpoint)
      if (ref && (await runtime.inspect(ref)).running && !logFollowAbortControllers.has(logFollowKey(instance.id, id))) {
        startShardLogFollow(instance.id, ref, id, {
          displayName: checkpoint.displayName,
          directory: checkpoint.directory ?? (id === 'master' ? 'Master' : id === 'caves' ? 'Caves' : id),
        })
      }
    }
    return
  }
  const masterRef = await resolveInstanceContainerRef(instanceId)
  if (masterRef) {
    const inspect = await runtime.inspect(masterRef)
    if (inspect.running && !logFollowAbortControllers.has(logFollowKey(instanceId, 'master'))) {
      startShardLogFollow(instanceId, masterRef, 'master')
    }
  }
  const cavesRef = await resolveCavesContainerRef(instanceId)
  if (cavesRef) {
    const inspect = await runtime.inspect(cavesRef)
    if (inspect.running && !logFollowAbortControllers.has(logFollowKey(instanceId, 'caves'))) {
      startShardLogFollow(instanceId, cavesRef, 'caves')
    }
  }
}

function describeLifecycleError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 停止并移除分片。
 *
 * 两步都是 best-effort：失败不能阻断停机流程，否则一个卡住的容器会让实例永远停在
 * 「停止中」。但失败不再完全静默 —— 停止失败意味着分片可能仍在运行，而面板会继续
 * 往下走到「已停止」，控制台必须留下痕迹，否则「界面说停了、进程其实还在跑」不会
 * 被任何人看到（日志目录不可写这类成因另由环境自检覆盖）。
 */
export async function stopAndRemoveShard(
  runtime: ContainerRuntime,
  ref: ContainerRef | undefined,
  instanceId: string,
  isCancelled?: () => boolean,
) {
  if (isCancelled?.()) return false
  if (!ref) return true
  try {
    await runtime.stop(ref, 15)
  }
  catch (error) {
    if (isCancelled?.()) return false
    instanceConsoleLogStore.appendSystem(instanceId, `停止分片失败：${describeLifecycleError(error)}，面板将继续尝试清理`)
  }
  if (isCancelled?.()) return false
  try {
    await runtime.remove(ref)
    return true
  }
  catch (error) {
    if (isCancelled?.()) return false
    instanceConsoleLogStore.appendSystem(instanceId, `移除分片失败：${describeLifecycleError(error)}`)
    return false
  }
}
