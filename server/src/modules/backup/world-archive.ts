import fs from 'node:fs'
import path from 'node:path'
import { readServerIni, buildServerIni } from '../../infra/game-adapter/dst/server-ini'
import { inspectClusterWorlds } from '../../infra/game-adapter/dst/world-catalog'
import { parseClusterIni } from '../../infra/game-adapter/dst/cluster-ini'
import { createWorldPortAllocator } from '../../infra/game-adapter/dst/world-port-allocation'
import { readArchiveWorlds } from '../../infra/game-adapter/dst/world-archive'
import { collectReservedDstPortsOnNode } from '../instance/dst-port-service'
import { findHostUdpPortConflicts } from '../../infra/game-adapter/dst/port-conflict'
import type { DbGameInstance } from '../../shared/db'

/** 源端口只留在报告；目标按所有目录分配端口，清单、角色、游戏 ID 与世界内容原样保留。 */
export async function rewriteArchiveWorldPorts(clusterRoot: string, instance: DbGameInstance): Promise<number> {
  const registry = readArchiveWorlds(clusterRoot)
  const reserved = await collectReservedDstPortsOnNode(instance.nodeId, instance.id)
  const take = createWorldPortAllocator(reserved)
  const iniPath = path.join(clusterRoot, 'cluster.ini')
  let cluster = fs.readFileSync(iniPath, 'utf8')
  const settings = parseClusterIni(cluster).fields
  if (settings.shardEnabled) {
    const port = await take(settings.masterPort)
    // 在原 SHARD 节内补写，保留集群的扩展字段。
    cluster = cluster.replace(/(^\s*\[SHARD\]\s*$)([\s\S]*?)(?=^\s*\[|$(?![\s\S]))/im, (_all, header: string, body: string) => `${header}\n${body.replace(/^\s*master_port\s*=.*$/gim, '')}\nmaster_port = ${port}\n`)
    fs.writeFileSync(iniPath, cluster)
  }
  let primaryPort: number | undefined
  const primaryDirectory = registry.worlds.find(world => world.role === 'master')!.directory
  const worlds = inspectClusterWorlds(clusterRoot).sort((a, b) => Number(b.directory === primaryDirectory) - Number(a.directory === primaryDirectory))
  for (const world of worlds) {
    if (!world.configured || world.settings.isMaster === null) throw new Error(`${world.directory}：世界角色或配置缺失，无法安全重写端口`)
    const file = path.join(clusterRoot, world.directory, 'server.ini')
    const original = fs.readFileSync(file, 'utf8'); const fields = readServerIni(original)
    const serverPort = await take(world.directory === primaryDirectory ? instance.gamePort : undefined, settings.networkMode !== 'public')
    const steamAuthPort = await take(); const steamMasterPort = await take()
    fs.writeFileSync(file, buildServerIni({ isMaster: fields.isMaster!, shardName: fields.shardName ?? world.directory, serverPort, steamAuthPort, steamMasterPort }, original, { resetShardNetwork: true }))
    if (world.directory === primaryDirectory) primaryPort = serverPort
  }
  readArchiveWorlds(clusterRoot)
  await assertArchivePortsAvailable(clusterRoot, instance)
  if (primaryPort === undefined) throw new Error('源存档主世界缺失')
  return primaryPort
}

export async function assertArchivePortsAvailable(clusterRoot: string, instance: DbGameInstance): Promise<void> {
  const reserved = await collectReservedDstPortsOnNode(instance.nodeId, instance.id)
  const ports = inspectClusterWorlds(clusterRoot).flatMap(world => [world.settings.serverPort, world.settings.steamAuthPort, world.settings.steamMasterPort]).filter((port): port is number => port !== null)
  const clusterIni = path.join(clusterRoot, 'cluster.ini')
  if (fs.existsSync(clusterIni)) { const fields = parseClusterIni(fs.readFileSync(clusterIni, 'utf8')).fields; if (fields.shardEnabled) ports.push(fields.masterPort) }
  if (ports.some(port => reserved.has(port))) throw new Error('备份端口已被同节点其他实例预留，请先调整冲突实例的端口')
  if ((await findHostUdpPortConflicts([...new Set(ports)])).length) throw new Error('备份端口已被占用，请先释放端口再恢复')
}
