import { DST_APP_ID } from '../../infra/game-adapter/dst/constants'
import fs from 'node:fs'
import path from 'node:path'
import { findHostUdpPortConflicts, formatPortConflictMessage } from '../../infra/game-adapter/dst/port-conflict'
import {
  applyDstPortBlockToInstall,
  findPortOverlapWithReserved,
} from '../../infra/game-adapter/dst/port-allocation'
import { allocateDstGamePort, collectReservedDstPortsOnNode } from './dst-port-service'
import { collectPortSet } from '../../infra/game-adapter/dst/server-ini'
import { isCavesShardConfigured, resolveCavesServerIniPath, resolveClusterRoot, resolveMasterServerIniPath } from '../../infra/game-adapter/dst/shard-layout'
import { defaultCavesServerIniFields } from '../../infra/game-adapter/dst/server-ini'
import {
  readCavesServerIniFields,
  readMasterServerIniFields,
} from '../../infra/game-adapter/dst/shard-service'
import { getGameInstanceById, updateGameInstanceRuntime } from '../../shared/db/index'
import { withDstPortOperation } from '../../shared/instance/dst-port-operation'
import { markContentRecoveryFailed, withInstanceContentOperation } from '../../shared/instance-content/operation'
import { beginContentTransaction, rollbackContentSnapshot } from '../../shared/instance-content/state'
import { assertInstanceRuntimeStopped } from '../../infra/container/instance-stopped'
import { hasInstanceWorldManifest } from '../../infra/game-adapter/dst/world-registry'
import { inspectClusterWorlds } from '../../infra/game-adapter/dst/world-catalog'
import { resolveClusterPaths, resolveInstanceInstallPath } from '../../infra/game-adapter/dst/cluster-service'
import { parseClusterIni } from '../../infra/game-adapter/dst/cluster-ini'

export interface DstPortConflictProbe {
  hasConflict: boolean
  conflictingPorts: number[]
  suggestedGamePort: number | null
  currentGamePort: number
  userMessage: string
}

function buildDstPortConflictMessage(conflictingPorts: number[], suggestedGamePort: number | null): string {
  const portList = conflictingPorts.sort((a, b) => a - b).join('、')
  const suggest = suggestedGamePort != null
    ? `系统可为您自动分配一组未占用端口（建议主世界游戏端口 ${suggestedGamePort}）。`
    : '系统可为您自动分配一组未占用端口。'
  return `无法启动：端口 ${portList} 已被同节点上运行中的其他实例占用。您可前往「世界设置 → 网络」自行修改，或选择由系统自动分配。${suggest}`
}

export async function probeDstPortConflictForStart(input: {
  instanceId: string
  nodeId: string
  gameCode: string
  installPath: string
  gamePort: number | null
}): Promise<DstPortConflictProbe> {
  const master = readMasterServerIniFields(input.installPath, input.gamePort)
  const currentGamePort = master.serverPort
  if (input.gameCode.trim() !== DST_APP_ID) {
    return {
      hasConflict: false,
      conflictingPorts: [],
      suggestedGamePort: null,
      currentGamePort,
      userMessage: '',
    }
  }
  const reserved = await collectReservedDstPortsOnNode(input.nodeId, input.instanceId, {
    onlyRunning: true,
  })
  const caves = isCavesShardConfigured(input.installPath)
    ? (readCavesServerIniFields(input.installPath) ?? defaultCavesServerIniFields(master))
    : null
  const overlap = findPortOverlapWithReserved(master, caves, reserved)
  const portsToProbe = collectPortSet(master)
  if (caves) {
    portsToProbe.push(...collectPortSet(caves))
  }
  const hostConflicts = await findHostUdpPortConflicts([...new Set(portsToProbe)])
  const conflictingPorts = [...new Set([...overlap, ...hostConflicts])]
  if (conflictingPorts.length === 0) {
    return {
      hasConflict: false,
      conflictingPorts: [],
      suggestedGamePort: null,
      currentGamePort,
      userMessage: '',
    }
  }
  let suggestedGamePort: number | null = null
  try {
    suggestedGamePort = await allocateDstGamePort(input.nodeId, input.instanceId)
  }
  catch {
    suggestedGamePort = null
  }
  const userMessage = overlap.length > 0
    ? buildDstPortConflictMessage(conflictingPorts, suggestedGamePort)
    : `无法启动：${formatPortConflictMessage(hostConflicts)}`
  return {
    hasConflict: true,
    conflictingPorts,
    suggestedGamePort,
    currentGamePort,
    userMessage,
  }
}

export async function applyDstPortAutoAllocate(input: {
  instanceId: string
  nodeId: string
  installPath: string
  suggestedGamePort?: number | null
}): Promise<{ ok: true, gamePort: number } | { ok: false, message: string }> {
  return withDstPortOperation(input.nodeId, () => commitLegacyPortAllocation(input))
}

async function commitLegacyPortAllocation(input: Parameters<typeof applyDstPortAutoAllocate>[0]): ReturnType<typeof applyDstPortAutoAllocate> {
  try {
    return await withInstanceContentOperation(input.instanceId, async () => {
      const current = await getGameInstanceById(input.instanceId)
      if (!current || current.nodeId !== input.nodeId || path.resolve(resolveInstanceInstallPath(current)) !== path.resolve(input.installPath)) {
        throw new Error('实例已改变，请刷新后再分配端口')
      }
      if (current.lastStartupReport?.worlds || hasInstanceWorldManifest(input.installPath)) throw new Error('请在世界设置中为各世界指定端口')
      await assertInstanceRuntimeStopped(input.instanceId)
      const ownPorts = inspectClusterWorlds(resolveClusterRoot(input.installPath))
        .filter(world => !['Master', 'Caves'].includes(world.directory))
        .flatMap(world => [world.settings.serverPort, world.settings.steamAuthPort, world.settings.steamMasterPort])
        .filter((port): port is number => port !== null)
      const { clusterIniPath } = resolveClusterPaths(input.installPath)
      if (fs.existsSync(clusterIniPath)) {
        const cluster = parseClusterIni(fs.readFileSync(clusterIniPath, 'utf8')).fields
        if (cluster.shardEnabled) ownPorts.push(cluster.masterPort)
      }
      const gamePort = await allocateDstGamePort(input.nodeId, input.instanceId, { preferred: input.suggestedGamePort, extraReserved: ownPorts })
      const transaction = await beginContentTransaction(input.instanceId, input.installPath)
      try {
        transaction.protect(resolveMasterServerIniPath(input.installPath))
        transaction.protect(resolveCavesServerIniPath(input.installPath))
        applyDstPortBlockToInstall(input.installPath, gamePort)
        if (gamePort !== current.gamePort) await updateGameInstanceRuntime(input.instanceId, { gamePort })
        transaction.commit()
      }
      catch (error) {
        try { transaction.rollback(rollbackContentSnapshot) }
        catch { markContentRecoveryFailed(input.instanceId, true) }
        throw error
      }
      return { ok: true, gamePort }
    })
  }
  catch (error) {
    const message = error instanceof Error ? error.message : '无法分配游戏端口'
    return { ok: false, message }
  }
}

/** 启动前解析 gamePort：冲突时须 autoAllocatePorts；无冲突且未设端口时静默分配 */
export async function resolveDstGamePortForStart(input: {
  instanceId: string
  nodeId: string
  gameCode: string
  installPath: string
  gamePort: number | null
  autoAllocatePorts?: boolean
}): Promise<
  | { ok: true, gamePort: number }
  | { ok: false, kind: 'port_conflict', probe: DstPortConflictProbe }
  | { ok: false, kind: 'alloc_failed', message: string }
> {
  if (input.gameCode.trim() !== DST_APP_ID) {
    return { ok: true, gamePort: input.gamePort ?? 10999 }
  }
  return withDstPortOperation(input.nodeId, async () => {
    const current = await getGameInstanceById(input.instanceId)
    const gamePort = current ? current.gamePort : input.gamePort
    const probe = await probeDstPortConflictForStart({ ...input, gamePort })
    if (probe.hasConflict && !input.autoAllocatePorts) {
      return { ok: false, kind: 'port_conflict', probe }
    }
    if (probe.hasConflict || gamePort == null) {
      const applied = await commitLegacyPortAllocation({
        ...input, suggestedGamePort: probe.hasConflict ? probe.suggestedGamePort : probe.currentGamePort,
      })
      if (!applied.ok) return { ok: false, kind: 'alloc_failed', message: applied.message }
      return { ok: true, gamePort: applied.gamePort }
    }
    return { ok: true, gamePort }
  })
}
