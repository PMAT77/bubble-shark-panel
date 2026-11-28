import fs from 'node:fs'
import path from 'node:path'
import { DST_DEFAULT_GAME_PORT } from './constants'
import { isCavesShardConfigured, resolveCavesServerIniPath, resolveMasterServerIniPath, resolveClusterRoot } from './shard-layout'
import { inspectClusterWorlds } from './world-catalog'
import { parseClusterIni } from './cluster-ini'
import { assertLegacyWorldLayout, hasInstanceWorldManifest } from './world-registry'
import {
  buildServerIni,
  collectPortSet,
  defaultCavesServerIniFields,
  defaultMasterServerIniFields,
  parseServerIni,
  type ServerIniFields,
} from './server-ini'

/** 相邻实例端口块步进（主世界 3 端口 + 洞穴 3 端口，块间留空） */
export const DST_PORT_BLOCK_STRIDE = 5

function collectPortsFromIniFile(iniPath: string, shardId: 'master' | 'caves'): number[] {
  if (!fs.existsSync(iniPath)) {
    return []
  }
  try {
    const content = fs.readFileSync(iniPath, 'utf8')
    const { fields } = parseServerIni(content, shardId)
    return collectPortSet(fields)
  }
  catch {
    return []
  }
}

export interface DstPortReservationInstance {
  id: string
  status: string
  installPath: string | null
  gamePort?: number | null
  gameCode?: string
}

export interface CollectReservedDstPortsOptions {
  /**
   * 为 true 时仅统计运行中实例（启动前探测用）；
   * 为 false 时统计全部实例配置（新建实例分配端口块用）。
   */
  onlyRunning?: boolean
}

export function shouldReserveInstanceDstPorts(
  status: string,
  options?: CollectReservedDstPortsOptions,
): boolean {
  if (!options?.onlyRunning) {
    return true
  }
  return status === 'running'
}

/** 读取给定实例列表已占用的 UDP 端口（来自各实例 server.ini，纯函数无 DB） */
export function collectReservedDstPortsFromInstances(
  instances: DstPortReservationInstance[],
  excludeInstanceId?: string,
  options?: CollectReservedDstPortsOptions,
): Set<number> {
  const used = new Set<number>()
  for (const instance of instances) {
    if (excludeInstanceId && instance.id === excludeInstanceId) {
      continue
    }
    if (!shouldReserveInstanceDstPorts(instance.status, options)) {
      continue
    }
    const installPath = instance.installPath?.trim()
    const hasManifest = !!installPath && hasInstanceWorldManifest(installPath)
    // 在安装写入 INI 之前，数据库里的端口块就是该实例的预留。
    if (instance.gamePort != null && (instance.gameCode === undefined || instance.gameCode === '343050')
      && !hasManifest && (!installPath || !fs.existsSync(resolveMasterServerIniPath(installPath)))) {
      for (const port of collectDstPortBlock(instance.gamePort)) used.add(port)
    }
    if (!installPath || !fs.existsSync(installPath)) {
      continue
    }
    const masterPorts = collectPortsFromIniFile(resolveMasterServerIniPath(installPath), 'master')
    for (const port of masterPorts) {
      used.add(port)
    }
    if (isCavesShardConfigured(installPath)) {
      for (const port of collectPortsFromIniFile(resolveCavesServerIniPath(installPath), 'caves')) {
        used.add(port)
      }
    }
    else if (!hasManifest && masterPorts.length === 3 && !options?.onlyRunning) {
      const [game, auth, steam] = masterPorts as [number, number, number]
      for (const port of [game + 1, auth + 2, steam + 2]) used.add(port)
    }
    // 未接管或停用的世界也保留端口，避免另一个实例占走其配置。
    for (const world of inspectClusterWorlds(resolveClusterRoot(installPath))) {
      if (world.directory === 'Master' || world.directory === 'Caves') continue
      for (const port of [world.settings.serverPort, world.settings.steamAuthPort, world.settings.steamMasterPort]) {
        if (port !== null) used.add(port)
      }
    }
    const clusterIni = path.join(resolveClusterRoot(installPath), 'cluster.ini')
    if (fs.existsSync(clusterIni)) {
      const fields = parseClusterIni(fs.readFileSync(clusterIni, 'utf8')).fields
      if (fields.shardEnabled) used.add(fields.masterPort)
    }
  }
  return used
}

export function collectDstPortBlock(gamePort: number): number[] {
  const master = defaultMasterServerIniFields(gamePort)
  return [...collectPortSet(master), ...collectPortSet(defaultCavesServerIniFields(master))]
}

/** 在已收集的占用端口集合上分配未占用的主世界游戏端口块 */
export function allocateDstGamePortFromReserved(reserved: Set<number>): number {
  for (let block = 0; block < 200; block++) {
    const gamePort = DST_DEFAULT_GAME_PORT + block * DST_PORT_BLOCK_STRIDE
    if (collectDstPortBlock(gamePort).every(port => !reserved.has(port))) {
      return gamePort
    }
  }
  throw new Error('同节点无可用 DST 端口块，请释放实例或手动指定 gamePort')
}

/** 将端口块写入 Master/Caves 的 server.ini（启动前与 DB gamePort 对齐） */
export function applyDstPortBlockToInstall(installPath: string, gamePort: number): void {
  assertLegacyWorldLayout(installPath)
  const masterFields = defaultMasterServerIniFields(gamePort)
  const masterIniPath = resolveMasterServerIniPath(installPath)
  const originalMaster = fs.existsSync(masterIniPath) ? fs.readFileSync(masterIniPath, 'utf8') : ''
  masterFields.shardName = parseServerIni(originalMaster, 'master').fields.shardName
  fs.mkdirSync(path.dirname(masterIniPath), { recursive: true })
  fs.writeFileSync(masterIniPath, buildServerIni(masterFields, originalMaster), 'utf8')
  if (isCavesShardConfigured(installPath)) {
    const cavesFields = defaultCavesServerIniFields(masterFields)
    const cavesIniPath = resolveCavesServerIniPath(installPath)
    const originalCaves = fs.readFileSync(cavesIniPath, 'utf8')
    cavesFields.shardName = parseServerIni(originalCaves, 'caves').fields.shardName
    fs.mkdirSync(path.dirname(cavesIniPath), { recursive: true })
    fs.writeFileSync(cavesIniPath, buildServerIni(cavesFields, originalCaves), 'utf8')
  }
}

export function findPortOverlapWithReserved(
  master: ServerIniFields,
  caves: ServerIniFields | null,
  reserved: Set<number>,
): number[] {
  const ports = collectPortSet(master)
  if (caves) {
    ports.push(...collectPortSet(caves))
  }
  return [...new Set(ports.filter(port => reserved.has(port)))]
}
