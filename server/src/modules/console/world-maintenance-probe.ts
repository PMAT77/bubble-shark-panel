import { randomUUID } from 'node:crypto'
import type { ShardId } from '../../../../shared/contracts/shard'
import type { WorldId } from '../../../../shared/contracts/world'
import { abortable } from '../../shared/abort'
import { readInstanceWorldRegistry } from '../../infra/game-adapter/dst/world-registry'
import { buildMaintenanceProbe, parseMaintenanceProbe, type MaintenanceWorldProbe, type WorldProbeByShard } from '../../infra/game-adapter/dst/maintenance-probe'
import { buildSaveAdvance, buildSaveCleanup, buildSaveObserver, buildSaveTrigger } from '../../infra/game-adapter/dst/save-observer'
import { readWorldSnapshots, readShardSessionId } from '../../infra/game-adapter/dst/world-maintenance'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { sendInstanceContainerCommand } from '../instance/container-lifecycle'
import { recordMaintenanceSavePoint } from '../../infra/game-adapter/dst/maintenance-save-points'
import type { MaintenanceSavePoint } from '../../../../shared/contracts/world-maintenance'

type MaintenanceSnapshot = MaintenanceSavePoint['worlds'][number]

export const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
export const consoleCursor = (id: string) => instanceConsoleLogStore.listLogs(id).at(-1)?.id ?? 0
export function outputLines(id: string, shard: WorldId, after: number): string[] {
  return instanceConsoleLogStore.listLogs(id, after, 2000).filter(line => line.stream === 'stdout' && (line.worldId ?? line.shard) === shard).map(line => line.text.replace(/^\[\d+:\d+:\d+\]:\s*/, '').trim())
}
export async function waitMaintenanceAcknowledgement(instanceId: string, shard: WorldId, token: string, after: number): Promise<'accepted' | 'rejected' | 'unknown'> {
  const until = Date.now() + 3000
  while (Date.now() < until) {
    for (const line of outputLines(instanceId, shard, after)) {
      for (const state of ['accepted', 'rejected', 'unknown'] as const) if (line === `BSPMAINT:${token}:${state}`) return state
    }
    await pause(100)
  }
  return 'unknown'
}
export async function queryMaintenanceWorld(instanceId: string, shard: WorldId, remoteShardId?: string): Promise<MaintenanceWorldProbe | null> {
  const token = randomUUID()
  const after = consoleCursor(instanceId)
  const result = await sendInstanceContainerCommand(instanceId, buildMaintenanceProbe(token, remoteShardId), shard, { silent: true })
  if (!result.ok) return null
  const until = Date.now() + 1500
  while (Date.now() < until) {
    for (const line of outputLines(instanceId, shard, after)) {
      const probe = parseMaintenanceProbe(line, token)
      if (probe) return probe
    }
    await pause(100)
  }
  return null
}
export async function queryRoomWorlds(instanceId: string, shards: ShardId[]): Promise<WorldProbeByShard> {
  const master = await queryMaintenanceWorld(instanceId, 'master')
  const caves = shards.includes('caves') && master?.shardId ? await queryMaintenanceWorld(instanceId, 'caves', master.shardId) : null
  return { ...(master ? { master } : {}), ...(caves ? { caves } : {}) }
}

export async function queryManagedRoomWorlds(instanceId: string, shards: WorldId[], primaryId: WorldId) {
  const primary = await queryMaintenanceWorld(instanceId, primaryId)
  const secondaryIds = shards.filter(id => id !== primaryId)
  const peers = primary?.shardId ? await Promise.all(secondaryIds.map(async id => [id, await queryMaintenanceWorld(instanceId, id, primary.shardId!)] as const)) : []
  return Object.fromEntries([[primaryId, primary], ...peers]) as Partial<Record<WorldId, MaintenanceWorldProbe | null>>
}

async function waitForSave<T>(read: () => T | undefined, timeoutMs: number): Promise<T | undefined> {
  const deadline = performance.now() + timeoutMs
  for (;;) {
    const result = read()
    if (result !== undefined) return result
    const remaining = deadline - performance.now()
    if (remaining <= 0) return undefined
    await pause(Math.min(100, remaining))
  }
}

export async function saveRoomConfirmed(instanceId: string, installPath: string, timeoutSec: number): Promise<void> {
  const deadline = performance.now() + timeoutSec * 1000
  const budget = (limit: number) => Math.max(1, Math.min(limit, Math.floor(deadline - performance.now())))
  const registry = readInstanceWorldRegistry(instanceId, installPath)
  const worlds = registry.worlds.filter(world => world.enabled)
  const primary = worlds.find(world => world.role === 'master')
  if (!primary) throw new Error('主世界配置缺失，无法确认保存范围')
  const shards = new Set(worlds.map(world => world.id))
  const initial = await abortable(queryManagedRoomWorlds(instanceId, [...shards], primary.id), AbortSignal.timeout(budget(5000)))
    .catch(error => { throw new Error('未能确认启用世界的保存状态', { cause: error }) })
  if (worlds.some(({ id }) => !initial[id]?.ready || !initial[id]?.remoteConnected || !initial[id]?.sessionId)) {
    throw new Error('保存需要所有启用世界加载完成并连接')
  }

  const token = randomUUID()
  const armed = new Set<WorldId>()
  const receipts = new Map<WorldId, MaintenanceSnapshot>()
  let requestedSnapshot: number | undefined
  const unsubscribe = instanceConsoleLogStore.subscribe(instanceId, (line) => {
    const worldId = line.worldId ?? line.shard
    if (line.stream !== 'stdout' || !worldId || !shards.has(worldId)) return
    const text = line.text.replace(/^\[\d+:\d+:\d+\]:\s*/, '').trim()
    const [marker, session, snapshot] = text.split('|')
    if (marker === `BSPSAVEARM:${token}`) armed.add(worldId)
    else if (marker === `BSPSAVESTART:${token}` && worldId === primary.id && requestedSnapshot === undefined && session && /^[1-9]\d{0,9}$/.test(session)) {
      requestedSnapshot = Number(session)
    }
    else if (marker === `BSPSAVED:${token}` && session === initial[worldId]?.sessionId && snapshot && /^[1-9]\d{0,9}$/.test(snapshot)) {
      const snapshotId = Number(snapshot)
      if (snapshotId > (receipts.get(worldId)?.snapshotId ?? 0)) receipts.set(worldId, { worldId, sessionId: session, snapshotId })
    }
  })
  const send = async (world: typeof primary, command: string, action: string, timeout = budget(4000)) => {
    const result = await abortable(sendInstanceContainerCommand(instanceId, command, world.id, { silent: true }), AbortSignal.timeout(timeout))
      .catch(() => ({ ok: false }))
    if (!result.ok) throw new Error(`${world.displayName}${action}失败`)
  }
  try {
    const prepared = await Promise.allSettled(worlds.map(world => send(world, buildSaveObserver(token, timeoutSec + 2), '准备保存')))
    for (const result of prepared) if (result.status === 'rejected') throw result.reason
    if (!await waitForSave(() => armed.size === worlds.length ? true : undefined, budget(2000))) {
      throw new Error(`未确认以下世界已准备保存：${worlds.filter(world => !armed.has(world.id)).map(world => world.displayName).join('、')}`)
    }

    await send(primary, buildSaveTrigger(token), '发送保存指令')
    const snapshot = await waitForSave(() => requestedSnapshot, budget(2000))
    if (snapshot === undefined) throw new Error('主世界没有确认已发起保存')
    const advanced = await Promise.allSettled(worlds.map(world => send(world, buildSaveAdvance(token, snapshot), '提交保存目标')))
    for (const result of advanced) if (result.status === 'rejected') throw result.reason

    const confirmed = new Map<WorldId, MaintenanceSnapshot>()
    const targets = await waitForSave(() => {
      for (const shard of shards) {
        const receipt = receipts.get(shard)
        if (confirmed.has(shard) || !receipt || receipt.snapshotId < snapshot || receipt.snapshotId <= (initial[shard]?.snapshotId ?? 0)) continue
        if (readShardSessionId(installPath, shard) === receipt.sessionId
          && readWorldSnapshots(installPath, shard).some(item => item.snapshotId === receipt.snapshotId)) confirmed.set(shard, receipt)
      }
      if (confirmed.size === shards.size) return worlds.map(world => confirmed.get(world.id)!)
    }, budget(timeoutSec * 1000))
    if (!targets) {
      throw new Error(`保存超时，未确认以下世界的存档落盘：${worlds.filter(world => !confirmed.has(world.id)).map(world => world.displayName).join('、')}`)
    }
    if (registry.source === 'manifest') {
      const point: MaintenanceSavePoint = { id: token, savedAt: new Date().toISOString(), primaryWorldId: primary.id, worlds: targets }
      recordMaintenanceSavePoint(installPath, point)
    }
  } finally {
    unsubscribe()
    await Promise.allSettled(worlds.map(world => send(world, buildSaveCleanup(token), '清理保存观察', 2000)))
  }
}
