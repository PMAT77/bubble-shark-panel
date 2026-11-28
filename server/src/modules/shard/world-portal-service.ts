import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { portalSnapshotSchema, type PortalEndpoint, type PortalPair, type PortalSnapshot, type WorldPortalList } from '../../../../shared/contracts/world-management'
import { worldIdSchema } from '../../../../shared/contracts/world'
import type { DbGameInstance } from '../../shared/db'
import { withInstanceContentOperation } from '../../shared/instance-content/operation'
import { queryInstanceWorldRuntime } from '../../shared/instance/world-query-plan'
import { resolveClusterRoot } from '../../infra/game-adapter/dst/shard-layout'
import { hasInstanceWorldManifest } from '../../infra/game-adapter/dst/world-registry'
import { readShardSessionId } from '../../infra/game-adapter/dst/world-maintenance'
import { queryGamePortals } from '../../infra/game-adapter/dst/world-portals'
import { writeFileAtomic } from '../../infra/game-adapter/dst/atomic-write'
import { saveRoomConfirmed } from '../console/world-maintenance-probe'

type Installed = DbGameInstance & { installPath: string }
const cacheSchema = z.object({ version: z.literal(1), worlds: z.record(worldIdSchema, portalSnapshotSchema) })
const PORTAL_PAIR_LOCK_WAIT_MS = 2000
const PORTAL_SAVE_TIMEOUT_SEC = 30

export class PortalPairPersistenceError extends Error {}
function cachePath(installPath: string) { return path.join(resolveClusterRoot(installPath), '.bsp-world-portals.json') }
function readCache(installPath: string) {
  const file = cachePath(installPath)
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('入口记录文件无效')
    return cacheSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8'))).worlds
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error('入口记录文件无效，请检查集群中的入口记录')
  }
}

export async function listWorldPortals(instance: Installed): Promise<WorldPortalList> {
  if (!hasInstanceWorldManifest(instance.installPath)) throw new Error('请先将实例纳入世界管理')
  const runtime = await queryInstanceWorldRuntime(instance)
  const cache = readCache(instance.installPath)
  return { worlds: await Promise.all(runtime.map(async world => {
    const base = { worldId: world.id, displayName: world.displayName }
    let message = !world.enabled ? '已停用' : world.state === 'unknown' ? '运行状态未知' : '未运行'
    if (world.enabled && world.state === 'running') {
      try { return { ...base, live: true, message: null, snapshot: await queryGamePortals(instance.id, world.id) } }
      catch (error) { message = error instanceof Error ? error.message : '读取入口失败' }
    }
    const prior = cache[world.id]
    const snapshot = prior && prior.session === readShardSessionId(instance.installPath, world.id) ? prior : null
    return { ...base, live: false, message, snapshot }
  })) }
}

function liveEndpoint(list: WorldPortalList, expected: PortalEndpoint) {
  const world = list.worlds.find(item => item.worldId === expected.worldId)
  const snapshot = world?.snapshot
  const portal = snapshot?.portals.find(item => item.id === expected.id)
  if (!world?.live || !snapshot || snapshot.session !== expected.session || !portal) throw new Error('目标世界、存档会话或入口已改变，请刷新入口')
  return { expected, snapshot, portal, name: world.displayName }
}

export function pairWorldPortals(instance: Installed, pair: PortalPair) {
  return withInstanceContentOperation(instance.id, async () => {
    const list = await listWorldPortals(instance)
    const left = liveEndpoint(list, pair.from)
    const right = liveEndpoint(list, pair.to)
    const ends = [[left, right], [right, left]] as const
    const matches = (snapshot: PortalSnapshot, local: PortalEndpoint, remote: typeof right) =>
      snapshot.session === local.session && snapshot.portals.some(p => p.id === local.id && !p.automatic && p.destination === remote.snapshot.gameId && p.receives === remote.portal.id)
    for (const [local, remote] of ends) {
      if (matches(local.snapshot, local.expected, remote)) continue
      if (local.portal.destination !== local.expected.destination || local.portal.receives !== local.expected.receives || local.portal.automatic !== local.expected.automatic) {
        throw new Error(`${local.name}入口 ${local.portal.id} 的原路线已改变，请重新确认`)
      }
    }
    const verified: string[] = []
    let current: WorldPortalList
    try {
      // Read each endpoint again after both writes. DST itself is the authority for the actual route.
      for (const [local, remote] of ends) {
        if (!matches(local.snapshot, local.expected, remote)) {
          const observed = await queryGamePortals(instance.id, local.expected.worldId, {
            local: local.expected, gameId: remote.snapshot.gameId, remotePortal: remote.portal.id,
          })
          if (!matches(observed, local.expected, remote)) throw new Error(`${local.name}入口 ${local.portal.id} 未确认变更`)
        }
        verified.push(`${local.name} #${local.portal.id}`)
      }
      current = await listWorldPortals(instance)
      for (const [local, remote] of ends) {
        const observed = liveEndpoint(current, local.expected)
        if (!matches(observed.snapshot, local.expected, remote) || !observed.portal.available) throw new Error('双向路线尚未同时确认')
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '操作中断'
      throw new Error(`${message}。已核对 ${verified.join('、') || '0 个入口'}，请刷新后重试`)
    }
    try {
      await saveRoomConfirmed(instance.id, instance.installPath, PORTAL_SAVE_TIMEOUT_SEC)
    } catch (error) {
      const message = error instanceof Error ? error.message : '保存中断'
      throw new PortalPairPersistenceError(`双向路线已生效，存档尚未确认。${message}。可重试保存。`)
    }
    try {
      const cache = readCache(instance.installPath)
      for (const world of current.worlds) if (world.live && world.snapshot) cache[world.worldId] = world.snapshot
      writeFileAtomic(cachePath(instance.installPath), JSON.stringify({ version: 1, worlds: cache }))
    } catch {
      throw new PortalPairPersistenceError('存档已保存，面板入口记录写入失败。请检查存档目录的写入权限后重试。')
    }
    return current
  }, { waitMs: PORTAL_PAIR_LOCK_WAIT_MS, description: '确认并保存入口配对' })
}
