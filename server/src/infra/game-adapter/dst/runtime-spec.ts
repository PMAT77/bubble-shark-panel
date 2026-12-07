import fs from 'node:fs'
import path from 'node:path'
import type { PortMapping, ShardContainerSpec } from '../../container/types'
import { buildShardContainerName } from '../../container/naming'
import { worldDefinitionSchema, type WorldId } from '../../../../../shared/contracts/world'
import {
  DST_CONTAINER_GAME_ROOT,
  DST_DEFAULT_GAME_PORT,
  DST_STORAGE_DIR,
} from './constants'
import {
  buildDstLaunchArgs,
  ensureDstClusterConfig,
  findDstServerBinary,
  resolveDefaultDstBinaryPlatform,
  type DstServerBinary,
  type EnsureDstClusterInput,
} from './cluster-config'
import { parseServerIni, readServerIni, defaultMasterServerIniFields, type ServerIniFields } from './server-ini'
import { readInstanceWorldRegistry, resolveWorldDirectory, validateWorldManifestOnDisk } from './world-registry'
import { resolveShardServerIniPath } from './shard-layout'
import type { ShardId } from '../../../../../shared/contracts/shard'

function readShardPortsFromDisk(hostInstallPath: string, shardId: ShardId, fallbackGamePort: number): ServerIniFields {
  const iniPath = resolveShardServerIniPath(hostInstallPath, shardId)
  if (fs.existsSync(iniPath)) {
    const content = fs.readFileSync(iniPath, 'utf8')
    const { fields } = parseServerIni(content, shardId)
    return fields
  }
  if (shardId === 'master') {
    return defaultMasterServerIniFields(fallbackGamePort)
  }
  const master = readShardPortsFromDisk(hostInstallPath, 'master', fallbackGamePort)
  return {
    isMaster: false,
    shardName: 'Caves',
    serverPort: master.serverPort + 1,
    steamAuthPort: master.steamAuthPort + 2,
    steamMasterPort: master.steamMasterPort + 2,
  }
}

function buildPortMappings(fields: { serverPort: number, steamAuthPort: number, steamMasterPort: number }): PortMapping[] {
  const ports = [
    { hostPort: fields.serverPort, containerPort: fields.serverPort, protocol: 'udp' as const },
    { hostPort: fields.steamAuthPort, containerPort: fields.steamAuthPort, protocol: 'udp' as const },
    { hostPort: fields.steamMasterPort, containerPort: fields.steamMasterPort, protocol: 'udp' as const },
  ]
  const seen = new Set<number>()
  return ports.filter((p) => {
    if (seen.has(p.hostPort)) {
      return false
    }
    seen.add(p.hostPort)
    return true
  })
}

interface DstRuntimeInput {
  instanceId: string
  hostInstallPath: string
  image: string
  containerGameRoot?: string
  platform?: NodeJS.Platform
}

function isWindowsStylePath(targetPath: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(targetPath) || targetPath.startsWith('\\\\') || targetPath.includes('\\')
}

function resolveBinaryPlatform(input: DstRuntimeInput): NodeJS.Platform {
  if (input.platform) {
    return input.platform
  }
  if (input.containerGameRoot && !isWindowsStylePath(input.containerGameRoot)) {
    return 'linux'
  }
  return resolveDefaultDstBinaryPlatform()
}

function assembleWorldSpec(input: DstRuntimeInput, worldId: WorldId, directory: string, fields: Pick<ServerIniFields, 'serverPort' | 'steamAuthPort' | 'steamMasterPort'>, binary: DstServerBinary): ShardContainerSpec {
  const containerGameRoot = input.containerGameRoot ?? DST_CONTAINER_GAME_ROOT
  const pathOps = isWindowsStylePath(containerGameRoot) ? path.win32 : path.posix
  const containerStorageRoot = pathOps.join(containerGameRoot, DST_STORAGE_DIR)
  const executable = pathOps.join(containerGameRoot, binary.binDir, binary.executable)
  const workingDir = pathOps.join(containerGameRoot, binary.binDir)
  return {
    instanceId: input.instanceId,
    shard: worldId,
    image: input.image,
    name: buildShardContainerName(input.instanceId, worldId),
    hostInstallPath: input.hostInstallPath,
    containerGameRoot,
    cmd: [executable, ...buildDstLaunchArgs(containerStorageRoot, directory)],
    workingDir,
    ports: buildPortMappings(fields),
  }
}

function buildDstShardContainerSpec(input: DstRuntimeInput & { shardId: ShardId, shardFolder: 'Master' | 'Caves', clusterInput: EnsureDstClusterInput }): ShardContainerSpec | undefined {
  const binary = findDstServerBinary(input.hostInstallPath, resolveBinaryPlatform(input))
  if (!binary) return undefined
  ensureDstClusterConfig(input.hostInstallPath, input.clusterInput)
  const fields = readShardPortsFromDisk(input.hostInstallPath, input.shardId, input.clusterInput.gamePort ?? DST_DEFAULT_GAME_PORT)
  return assembleWorldSpec(input, input.shardId, input.shardFolder, fields, binary)
}

/** 动态世界入口只消费已接管且通过磁盘校验的清单，不创建目录或触发安装。资源限制由启动用例附加。 */
export function buildDstWorldContainerSpec(input: DstRuntimeInput & { worldId: WorldId }): ShardContainerSpec | undefined {
  const registry = readInstanceWorldRegistry(input.instanceId, input.hostInstallPath)
  if (registry.source !== 'manifest') throw new Error('请先建立世界清单')
  const manifest = validateWorldManifestOnDisk(input.hostInstallPath, { version: 1, worlds: registry.worlds.map(world => worldDefinitionSchema.strip().parse(world)) })
  const world = manifest.worlds.find(item => item.id === input.worldId)
  if (!world) throw new Error('该实例不存在指定世界')
  if (!world.enabled) throw new Error('该世界已停用')
  const binary = findDstServerBinary(input.hostInstallPath, resolveBinaryPlatform(input))
  if (!binary) return undefined
  const fields = readServerIni(fs.readFileSync(path.join(resolveWorldDirectory(input.hostInstallPath, world), 'server.ini'), 'utf8'))
  if (fields.serverPort === null || fields.steamAuthPort === null || fields.steamMasterPort === null) throw new Error('世界端口未配置完整')
  return assembleWorldSpec(input, world.id, world.directory, { serverPort: fields.serverPort, steamAuthPort: fields.steamAuthPort, steamMasterPort: fields.steamMasterPort }, binary)
}

export function buildDstMasterShardContainerSpec(input: {
  instanceId: string
  hostInstallPath: string
  image: string
  clusterInput: EnsureDstClusterInput
  containerGameRoot?: string
  platform?: NodeJS.Platform
}): ShardContainerSpec | undefined {
  return buildDstShardContainerSpec({
    ...input,
    shardId: 'master',
    shardFolder: 'Master',
  })
}

export function buildDstCavesShardContainerSpec(input: {
  instanceId: string
  hostInstallPath: string
  image: string
  clusterInput: EnsureDstClusterInput
  containerGameRoot?: string
  platform?: NodeJS.Platform
}): ShardContainerSpec | undefined {
  return buildDstShardContainerSpec({
    ...input,
    shardId: 'caves',
    shardFolder: 'Caves',
  })
}
