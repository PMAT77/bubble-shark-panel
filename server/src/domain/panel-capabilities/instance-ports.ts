import fs from 'node:fs'
import type { InstanceConnectTemplate, InstanceEndpointPort } from '../../../../shared/contracts/tunnel'
import { isDstGameCode } from '../../../../shared/constants/games'
import { resolveClusterPaths, resolveInstanceInstallPath } from '../../infra/game-adapter/dst/cluster-service'
import { parseClusterIni } from '../../infra/game-adapter/dst/cluster-ini'
import { readCavesServerIniFields, readMasterServerIniFields } from '../../infra/game-adapter/dst/shard-service'
import { inspectClusterWorlds } from '../../infra/game-adapter/dst/world-catalog'
import { hasInstanceWorldManifest, readInstanceWorldRegistry } from '../../infra/game-adapter/dst/world-registry'
import type { DbGameInstance } from '../../shared/db/types'

export interface GamePortAdapterInput {
  id: string
  gameCode: string
  installPath?: string | null
  gamePort?: number | null
  queryPort?: number | null
  rconPort?: number | null
}

export interface GamePortAdapter {
  gameTag: string
  matches: (gameCode: string) => boolean
  resolveEndpoints: (instance: GamePortAdapterInput) => InstanceEndpointPort[]
  resolveConnectTemplate: (instance: GamePortAdapterInput, endpoints: readonly InstanceEndpointPort[]) => InstanceConnectTemplate
}

function resolveDstInstallPathSafe(instance: GamePortAdapterInput): string | null {
  try {
    if (instance.installPath?.trim()) {
      return instance.installPath.trim()
    }
    return resolveInstanceInstallPath(instance as unknown as DbGameInstance)
  }
  catch {
    return instance.installPath?.trim() || null
  }
}

function readDstClusterMeta(installPath: string | null): { hasPassword: boolean, masterPort: number | null, shardEnabled: boolean } {
  if (!installPath) {
    return { hasPassword: false, masterPort: null, shardEnabled: false }
  }
  try {
    const { clusterIniPath } = resolveClusterPaths(installPath)
    if (!fs.existsSync(clusterIniPath)) {
      return { hasPassword: false, masterPort: null, shardEnabled: false }
    }
    const parsed = parseClusterIni(fs.readFileSync(clusterIniPath, 'utf8'))
    return {
      hasPassword: Boolean(parsed.fields.clusterPassword?.trim()),
      masterPort: parsed.fields.masterPort ?? null,
      shardEnabled: Boolean(parsed.fields.shardEnabled),
    }
  }
  catch {
    return { hasPassword: false, masterPort: null, shardEnabled: false }
  }
}

function pushPortIfValid(list: InstanceEndpointPort[], seen: Set<string>, item: InstanceEndpointPort): void {
  if (!Number.isInteger(item.port) || item.port < 1 || item.port > 65535) return
  const key = `${item.protocol}:${item.port}`
  if (seen.has(key)) return
  seen.add(key)
  list.push(item)
}

/** 《饥荒联机版》（DST）多世界端口适配器 */
const dstGamePortAdapter: GamePortAdapter = {
  gameTag: 'dst',
  matches: gameCode => isDstGameCode(gameCode.trim()),
  resolveEndpoints(instance) {
    const installPath = resolveDstInstallPathSafe(instance)
    const ports: InstanceEndpointPort[] = []
    const seen = new Set<string>()
    const clusterMeta = readDstClusterMeta(installPath)

    if (installPath && hasInstanceWorldManifest(installPath)) {
      try {
        const registry = readInstanceWorldRegistry('instance-ports', installPath)
        const inspected = inspectClusterWorlds(resolveClusterPaths(installPath).clusterRoot)
        const enabledWorlds = registry.worlds.filter(world => world.enabled)
        const isMultiWorld = enabledWorlds.length > 1 || clusterMeta.shardEnabled
        for (const world of enabledWorlds) {
          const actual = inspected.find(item => item.directory === world.directory)?.settings
          if (!actual) continue
          const isPrimaryWorld = world.role === 'master'
          if (actual.serverPort != null) {
            pushPortIfValid(ports, seen, {
              id: `dst:${world.id}:game`,
              label: `${world.displayName} · 游戏端口`,
              protocol: 'udp',
              port: actual.serverPort,
              exposure: isPrimaryWorld ? 'primary' : 'secondary',
              scopeId: world.id,
              portPurpose: 'game',
              defaultForward: true,
              requiresPortParity: isMultiWorld,
            })
          }
          if (actual.steamAuthPort != null) {
            pushPortIfValid(ports, seen, {
              id: `dst:${world.id}:auth`,
              label: `${world.displayName} · Steam 认证`,
              protocol: 'udp',
              port: actual.steamAuthPort,
              exposure: 'secondary',
              scopeId: world.id,
              portPurpose: 'steam-auth',
              defaultForward: false,
            })
          }
          if (actual.steamMasterPort != null) {
            pushPortIfValid(ports, seen, {
              id: `dst:${world.id}:master`,
              label: `${world.displayName} · Steam 主服`,
              protocol: 'udp',
              port: actual.steamMasterPort,
              exposure: 'secondary',
              scopeId: world.id,
              portPurpose: 'steam-master',
              defaultForward: false,
            })
          }
        }
      }
      catch {
        // 回退至传统主/洞穴配置读取
      }
    }

    if (ports.length === 0 && installPath) {
      try {
        const master = readMasterServerIniFields(installPath, instance.gamePort)
        const caves = readCavesServerIniFields(installPath)
        const isMultiWorld = Boolean(caves) || clusterMeta.shardEnabled
        pushPortIfValid(ports, seen, {
          id: 'dst:master:game',
          label: '主世界 · 游戏端口',
          protocol: 'udp',
          port: master.serverPort,
          exposure: 'primary',
          scopeId: 'master',
          portPurpose: 'game',
          defaultForward: true,
          requiresPortParity: isMultiWorld,
        })
        pushPortIfValid(ports, seen, {
          id: 'dst:master:auth',
          label: '主世界 · Steam 认证',
          protocol: 'udp',
          port: master.steamAuthPort,
          exposure: 'secondary',
          scopeId: 'master',
          portPurpose: 'steam-auth',
          defaultForward: false,
        })
        pushPortIfValid(ports, seen, {
          id: 'dst:master:master',
          label: '主世界 · Steam 主服',
          protocol: 'udp',
          port: master.steamMasterPort,
          exposure: 'secondary',
          scopeId: 'master',
          portPurpose: 'steam-master',
          defaultForward: false,
        })
        if (caves) {
          pushPortIfValid(ports, seen, {
            id: 'dst:caves:game',
            label: '洞穴 · 游戏端口',
            protocol: 'udp',
            port: caves.serverPort,
            exposure: 'secondary',
            scopeId: 'caves',
            portPurpose: 'game',
            defaultForward: true,
            requiresPortParity: true,
          })
          pushPortIfValid(ports, seen, {
            id: 'dst:caves:auth',
            label: '洞穴 · Steam 认证',
            protocol: 'udp',
            port: caves.steamAuthPort,
            exposure: 'secondary',
            scopeId: 'caves',
            portPurpose: 'steam-auth',
            defaultForward: false,
          })
          pushPortIfValid(ports, seen, {
            id: 'dst:caves:master',
            label: '洞穴 · Steam 主服',
            protocol: 'udp',
            port: caves.steamMasterPort,
            exposure: 'secondary',
            scopeId: 'caves',
            portPurpose: 'steam-master',
            defaultForward: false,
          })
        }
      }
      catch {
        // 回退至数据库标量端口
      }
    }

    if (ports.length === 0 && instance.gamePort != null) {
      pushPortIfValid(ports, seen, {
        id: 'dst:master:game',
        label: '主世界 · 游戏端口',
        protocol: 'udp',
        port: instance.gamePort,
        exposure: 'primary',
        scopeId: 'master',
        portPurpose: 'game',
        defaultForward: true,
        requiresPortParity: clusterMeta.shardEnabled,
      })
    }

    if (clusterMeta.shardEnabled && clusterMeta.masterPort != null) {
      pushPortIfValid(ports, seen, {
        id: 'dst:shard:interconnect',
        label: '分片内部通信',
        protocol: 'udp',
        port: clusterMeta.masterPort,
        exposure: 'internal',
        scopeId: 'master',
        portPurpose: 'interconnect',
        defaultForward: false,
      })
    }

    return ports
  },
  resolveConnectTemplate(instance, endpoints) {
    const primary = endpoints.find(item => item.exposure === 'primary') ?? endpoints.find(item => item.exposure !== 'internal') ?? null
    const installPath = resolveDstInstallPathSafe(instance)
    const { hasPassword } = readDstClusterMeta(installPath)
    return {
      addressFormat: '${host}:${port}',
      consoleCommandTemplate: hasPassword
        ? 'c_connect("${host}", ${port}, "<密码>")'
        : 'c_connect("${host}", ${port})',
      hasPassword,
      primaryPort: primary?.port ?? null,
      primaryProtocol: primary?.protocol ?? null,
      gameTag: 'dst',
    }
  },
}

/** 通用游戏兜底适配器（覆盖 Project Zomboid 等未来多协议专用服） */
const genericGamePortAdapter: GamePortAdapter = {
  gameTag: 'gen',
  matches: () => true,
  resolveEndpoints(instance) {
    const ports: InstanceEndpointPort[] = []
    const seen = new Set<string>()
    if (instance.gamePort != null) {
      pushPortIfValid(ports, seen, {
        id: 'generic:game',
        label: '游戏主端口',
        protocol: 'udp',
        port: instance.gamePort,
        exposure: 'primary',
        portPurpose: 'game',
        defaultForward: true,
      })
    }
    if (instance.queryPort != null) {
      pushPortIfValid(ports, seen, {
        id: 'generic:query',
        label: '查询端口',
        protocol: 'udp',
        port: instance.queryPort,
        exposure: 'secondary',
        portPurpose: 'query',
        defaultForward: true,
      })
    }
    if (instance.rconPort != null) {
      pushPortIfValid(ports, seen, {
        id: 'generic:rcon',
        label: '远程控制台 (RCON)',
        protocol: 'tcp',
        port: instance.rconPort,
        exposure: 'internal',
        portPurpose: 'rcon',
        defaultForward: false,
      })
    }
    return ports
  },
  resolveConnectTemplate(_instance, endpoints) {
    const primary = endpoints.find(item => item.exposure === 'primary') ?? endpoints.find(item => item.exposure !== 'internal') ?? null
    return {
      addressFormat: '${host}:${port}',
      hasPassword: false,
      primaryPort: primary?.port ?? null,
      primaryProtocol: primary?.protocol ?? null,
      gameTag: 'gen',
    }
  },
}

const GAME_PORT_ADAPTERS: readonly GamePortAdapter[] = [
  dstGamePortAdapter,
  genericGamePortAdapter,
]

export function resolveGamePortAdapter(gameCode: string): GamePortAdapter {
  return GAME_PORT_ADAPTERS.find(adapter => adapter.matches(gameCode)) ?? genericGamePortAdapter
}

export function resolveInstanceEndpoints(instance: GamePortAdapterInput): InstanceEndpointPort[] {
  return resolveGamePortAdapter(instance.gameCode).resolveEndpoints(instance)
}

export function resolveInstanceConnectTemplate(
  instance: GamePortAdapterInput,
  endpoints?: readonly InstanceEndpointPort[],
): InstanceConnectTemplate {
  const adapter = resolveGamePortAdapter(instance.gameCode)
  const resolved = endpoints ?? adapter.resolveEndpoints(instance)
  return adapter.resolveConnectTemplate(instance, resolved)
}

export function renderDirectCommand(
  template: InstanceConnectTemplate,
  host: string,
  port: number | null,
): string | null {
  if (!host || !port) return null
  if (template.consoleCommandTemplate) {
    const safeHost = host.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    return template.consoleCommandTemplate
      .replace('${host}', safeHost)
      .replace('${port}', String(port))
  }
  return template.addressFormat
    .replace('${host}', host)
    .replace('${port}', String(port))
}
