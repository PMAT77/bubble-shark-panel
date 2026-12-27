import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { WorldChange } from '../../../../shared/contracts/world-management'
import { worldDefinitionSchema, type WorldDefinition, type WorldRegistryDto } from '../../../../shared/contracts/world'
import { getGameInstanceById, listInstanceMods } from '../../shared/db'
import { withDstPortOperation } from '../../shared/instance/dst-port-operation'
import { markContentRecoveryFailed, withInstanceContentOperation } from '../../shared/instance-content/operation'
import { beginContentTransaction, rollbackContentSnapshot } from '../../shared/instance-content/state'
import { assertInstanceRuntimeStopped } from '../../infra/container/instance-stopped'
import { assessHostMemoryForHeavyOperation } from '../../infra/container/host-resource-guard'
import { mergeClusterIni, parseClusterIni } from '../../infra/game-adapter/dst/cluster-ini'
import { writeFileAtomic } from '../../infra/game-adapter/dst/atomic-write'
import { resolveClusterRoot } from '../../infra/game-adapter/dst/shard-layout'
import { inspectClusterWorlds } from '../../infra/game-adapter/dst/world-catalog'
import { planWorldShardIds } from '../../infra/game-adapter/dst/world-shard-identity'
import { readInstanceWorldRegistry, resolveWorldDirectory, writeInstanceWorldManifest, WORLD_MANIFEST_FILE } from '../../infra/game-adapter/dst/world-registry'
import { buildWorldgenOverride, isValidWorldgenPreset, stripSurfaceOnlyCaveOverrides } from '../../infra/game-adapter/dst/worldgen-override'
import { findWorldTemplateById } from '../../infra/game-adapter/dst/world-template-service'
import { createWorldPortAllocator } from '../../infra/game-adapter/dst/world-port-allocation'
import { buildServerIni } from '../../infra/game-adapter/dst/server-ini'
import { validateDstNetworkGamePort } from '../../infra/game-adapter/dst/constants'
import { findHostUdpPortConflicts } from '../../infra/game-adapter/dst/port-conflict'
import { assertWorldPanelMetadata } from '../../infra/game-adapter/dst/world-config-service'
import { writeWorldSeed } from '../../infra/game-adapter/dst/panel-config-meta'
import { readArchiveMods, readMatchingWorldMods } from '../../infra/game-adapter/dst/world-archive'
import { collectReservedDstPortsOnNode } from '../instance/dst-port-service'
import { createInstanceBackupUnlocked } from '../backup/backup-service'

function targetWorld(change: WorldChange, registry: WorldRegistryDto): WorldDefinition {
  if (change.action === 'add') {
    const { requestId, displayName, kind, preset } = change.input
    if (!isValidWorldgenPreset(kind === 'surface' ? 'master' : 'caves', preset)) throw new Error('地图类型与预设不匹配')
    return { id: 'world-' + requestId, directory: 'World-' + requestId, kind, displayName, role: 'secondary', enabled: true }
  }
  if (change.action === 'enabled') {
    const world = registry.worlds.find(item => item.id === change.input.worldId)
    if (!world?.configured) throw new Error('世界不存在或未完成配置')
    if (world.role === 'master' && !change.input.enabled) throw new Error('主世界不能停用')
    return { ...worldDefinitionSchema.strip().parse(world), enabled: change.input.enabled }
  }
  const managed = registry.worlds.find(item => item.directory === change.input.directory)
  if (managed) return worldDefinitionSchema.strip().parse(managed)
  const found = registry.unmanaged.find(item => item.directory === change.input.directory)
  if (!found?.kind || found.isMaster !== false || found.issues.length) throw new Error('待接管目录的地图类型、从世界角色或配置异常')
  const id = 'world-' + createHash('sha256').update(found.directory).digest('hex').slice(0, 32)
  return { id, directory: found.directory, kind: found.kind, role: 'secondary', displayName: found.displayName, enabled: true }
}

export async function changeWorldStructure(nodeId: string, change: WorldChange, actor: string, preview = false) {
  const instanceId = change.input.instanceId
  return withDstPortOperation(nodeId, () => withInstanceContentOperation(instanceId, async () => {
    const instance = await getGameInstanceById(instanceId)
    if (!instance?.installPath || instance.nodeId !== nodeId) throw new Error('实例安装位置已改变，请刷新')
    const install = instance.installPath
    const root = resolveClusterRoot(install)
    const registry = readInstanceWorldRegistry(instanceId, install)
    if (instance.lastStartupReport?.worlds && registry.source !== 'manifest') throw new Error('清单缺失，无法确认原有世界')
    const world = targetWorld(change, registry)
    const directory = resolveWorldDirectory(install, world)
    const previous = registry.worlds.find(item => item.id === world.id)
    if (previous && (previous.directory !== world.directory || previous.kind !== world.kind || previous.displayName !== world.displayName)) throw new Error('该操作标识已用于其他世界')
    if (registry.source === 'manifest' && previous?.enabled === world.enabled) return { worldId: world.id, changed: false }
    await assertInstanceRuntimeStopped(instanceId, [world.id])
    const definitions = registry.worlds.filter(item => registry.source === 'manifest' || item.configured)
      .map(item => item.id === world.id ? world : worldDefinitionSchema.strip().parse(item))
    if (!definitions.some(item => item.id === world.id)) definitions.push(world)
    const primary = definitions.find(item => item.role === 'master')
    if (!primary) throw new Error('请先完成主世界配置')
    const installedMods = await listInstanceMods(instanceId)
    if (world.enabled) {
      const resources = assessHostMemoryForHeavyOperation('dst-container-start', { shardCount: definitions.filter(item => item.enabled).length,
        modCount: installedMods.filter(item => item.enabled).length })
      if (!resources.ok) throw new Error(resources.detail)
    }
    const clusterIni = path.join(root, 'cluster.ini')
    const original = fs.readFileSync(clusterIni, 'utf8')
    const cluster = parseClusterIni(original).fields
    const inspections = inspectClusterWorlds(root)
    const external = await collectReservedDstPortsOnNode(nodeId, instanceId)
    const reserved = new Set(external)
    const localPorts = new Set<number>()
    const assigned = new Map<number, string>()
    for (const item of inspections) for (const port of [item.settings.serverPort, item.settings.steamAuthPort, item.settings.steamMasterPort]) {
      if (port === null) continue
      const other = assigned.get(port)
      if (other && (other === world.directory || item.directory === world.directory)) throw new Error(`世界端口 ${port} 与目录 ${other} 重复`)
      assigned.set(port, item.directory)
    }
    for (const item of inspections) {
      const ports = [item.settings.serverPort, item.settings.steamAuthPort, item.settings.steamMasterPort].filter((p): p is number => p !== null)
      if (definitions.some(def => def.directory === item.directory)) {
        for (const port of ports) {
          if (external.has(port)) throw new Error(`世界 ${item.directory} 的端口 ${port} 已由同节点其他实例预留`)
          if (localPorts.has(port)) throw new Error(`世界端口 ${port} 重复`)
        }
        if (item.settings.serverPort !== null) validateDstNetworkGamePort(cluster.networkMode, item.settings.serverPort)
        if (world.enabled && item.directory === world.directory && (await findHostUdpPortConflicts(ports)).length) throw new Error('目标世界端口被占用')
      }
      for (const port of ports) { reserved.add(port); localPorts.add(port) }
    }
    const take = createWorldPortAllocator(reserved)
    const needsLink = definitions.some(item => item.enabled && item.role === 'secondary')
    const masterPort = !cluster.shardEnabled && needsLink ? await take(cluster.masterPort) : cluster.masterPort
    if (cluster.shardEnabled) {
      if (external.has(masterPort) || localPorts.has(masterPort)) throw new Error('集群互联端口与已预留端口冲突')
      reserved.add(masterPort)
    }
    const newDirectory = change.action === 'add'
    let addTemplatePreset = change.action === 'add' ? change.input.preset : null
    let addTemplateOverrides: Record<string, string> = {}
    if (change.action === 'add' && change.input.templateId) {
      const template = await findWorldTemplateById(change.input.templateId)
      if (!template) throw new Error('所选世界预设模板不存在或已被删除')
      if (template.worldKind !== change.input.kind) throw new Error('所选世界预设模板与世界类型不匹配')
      addTemplatePreset = template.worldgenPreset
      addTemplateOverrides = stripSurfaceOnlyCaveOverrides(
        template.worldgenPreset,
        { ...template.ruleOverrides, ...template.worldgenOverrides },
        template.worldKind,
      )
    }
    if (newDirectory && fs.existsSync(directory)) throw new Error('世界目录已存在，请从待接管目录选择')
    const ports = newDirectory ? {
      serverPort: await take(undefined, cluster.networkMode !== 'public'), steamAuthPort: await take(), steamMasterPort: await take(),
    } : null
    if (!newDirectory && world.enabled) readMatchingWorldMods(root, definitions.filter(item => item.enabled))
    if (change.action === 'adopt') {
      const entry = inspections.find(item => item.directory === world.directory)!
      const ids = inspections.filter(item => item.directory !== world.directory).map(item => item.settings.shardId ?? (item.settings.isMaster ? '1' : null))
      if (entry.settings.shardId && ids.includes(entry.settings.shardId)) throw new Error('游戏分片 ID 重复')
      const save = path.join(directory, 'save')
      if (fs.lstatSync(save, { throwIfNoEntry: false })?.isDirectory() === false) throw new Error('存档路径不是普通目录')
      if ([entry.settings.serverPort, entry.settings.steamAuthPort, entry.settings.steamMasterPort].some(port => port === null)) throw new Error('世界端口未配置完整')
    }
    const shardIds = planWorldShardIds(install, definitions, inspections, newDirectory ? world.directory : undefined)
    if (preview) return { worldId: world.id, changed: false }
    if (registry.source === 'legacy' || change.action === 'adopt') {
      const backup = await createInstanceBackupUnlocked({ instanceId, note: '世界结构变更前备份', createdBy: actor, saveBeforeArchive: false })
      if (!backup.ok || !backup.backup) throw new Error(backup.message || '整组备份失败')
    }
    const tx = await beginContentTransaction(instanceId, install)
    try {
      tx.protect(path.join(root, WORLD_MANIFEST_FILE))
      for (const [folder, id] of shardIds) {
        if (newDirectory && folder === world.directory) continue
        const ini = path.join(resolveWorldDirectory(install, { directory: folder }), 'server.ini')
        const content = fs.readFileSync(ini, 'utf8')
        tx.protect(ini)
        writeFileAtomic(ini, mergeClusterIni(content, '[SHARD]\nid = ' + id))
      }
      if (!cluster.shardEnabled && needsLink) {
        tx.protect(clusterIni)
        writeFileAtomic(clusterIni, mergeClusterIni(original, '[SHARD]\nshard_enabled = true\nmaster_port = ' + masterPort))
      }
      if (change.action === 'add' && ports) {
        tx.protect(directory)
        fs.mkdirSync(directory)
        const gameId = shardIds.get(world.directory)!
        writeFileAtomic(path.join(directory, 'server.ini'), buildServerIni({ ...ports, isMaster: false, shardName: world.directory }, '[SHARD]\nid = ' + gameId))
        writeFileAtomic(
          path.join(directory, 'worldgenoverride.lua'),
          buildWorldgenOverride(addTemplatePreset ?? change.input.preset, addTemplateOverrides),
        )
        const mods = path.join(resolveWorldDirectory(install, primary), 'modoverrides.lua')
        if (fs.existsSync(mods)) {
          if (!fs.lstatSync(mods).isFile()) throw new Error('主世界 Mod 配置不是普通文件')
          fs.copyFileSync(mods, path.join(directory, 'modoverrides.lua'))
        }
        if (change.input.seed) {
          assertWorldPanelMetadata(install)
          tx.protect(path.join(root, '.bsp-panel-config.json'))
          writeWorldSeed(install, world.id, change.input.seed)
        }
      }
      writeInstanceWorldManifest(instanceId, install, { version: 1, worlds: definitions })
      readArchiveMods(root)
      tx.commit()
      return { worldId: world.id, changed: true }
    } catch (error) {
      try { tx.rollback(rollbackContentSnapshot) } catch { markContentRecoveryFailed(instanceId, true) }
      throw error
    }
  }))
}
