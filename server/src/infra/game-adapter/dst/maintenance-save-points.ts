import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { maintenanceSavePointSchema, type MaintenanceSavePoint } from '../../../../../shared/contracts/world-maintenance'
import type { WorldDefinition } from '../../../../../shared/contracts/world'
import { resolveClusterPaths } from './cluster-service'
import { readWorldSnapshots } from './world-maintenance'
import { writeFileAtomic } from './atomic-write'

const POINT_LIMIT = 128
const pointsFile = (installPath: string) => path.join(resolveClusterPaths(installPath).clusterRoot, '.bsp-save-points.json')

export function readMaintenanceSavePoints(installPath: string): MaintenanceSavePoint[] {
  const file = pointsFile(installPath)
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error('整房间存档点记录无效')
    return z.array(maintenanceSavePointSchema).max(POINT_LIMIT).parse(JSON.parse(fs.readFileSync(file, 'utf8')))
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export function recordMaintenanceSavePoint(installPath: string, point: MaintenanceSavePoint): void {
  const points = readMaintenanceSavePoints(installPath)
  const otherPoints = points.filter(item => item.id !== point.id && JSON.stringify(item.worlds) !== JSON.stringify(point.worlds))
  writeFileAtomic(pointsFile(installPath), JSON.stringify([...otherPoints, maintenanceSavePointSchema.parse(point)].slice(-POINT_LIMIT)))
}

export function listMaintenanceSavePoints(installPath: string, worlds: WorldDefinition[]) {
  const enabled = worlds.filter(world => world.enabled)
  const primary = enabled.find(world => world.role === 'master')
  const snapshots = new Map(enabled.map(world => [world.id, readWorldSnapshots(installPath, world.id)]))
  return readMaintenanceSavePoints(installPath).reverse().map(point => {
    const complete = primary?.id === point.primaryWorldId && point.worlds.length === enabled.length
      && enabled.every(world => point.worlds.some(target => target.worldId === world.id))
    let reason: string | null = complete ? null : '此存档点的世界集合与当前启用世界不同'
    if (complete) {
      const missing = point.worlds.find(target => !snapshots.get(target.worldId)?.some(row => row.sessionId === target.sessionId && row.snapshotId === target.snapshotId))
      if (missing) reason = `${enabled.find(world => world.id === missing.worldId)?.displayName ?? missing.worldId}的会话已改变或快照已过期`
    }
    return { ...point, unavailableReason: reason }
  })
}
