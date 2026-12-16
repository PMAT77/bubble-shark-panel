import fs from 'node:fs'
import { hasInstanceWorldManifest, readInstanceWorldRegistry } from './world-registry'
import path from 'node:path'
import type { ClusterConfigDto, ClusterSavePayload, ClusterSaveResult } from '../../../../../shared/contracts/cluster'
import type { DbGameInstance } from '../../../shared/db/index'
import { getServerContainerConfig } from '../../../shared/config/container'
import { DST_CLUSTER_NAME, DST_CONF_DIR, DST_STORAGE_DIR } from './constants'
import { backupFile, writeFileAtomic } from './atomic-write'
import {
  buildClusterIni,
  mergeClusterIni,
  defaultClusterIniFields,
  parseClusterIni,
  payloadToIniFields,
  validateClusterFields,
} from './cluster-ini'
import {
  maskClusterToken,
  readClusterTokenFile,
  validateClusterToken,
  writeClusterTokenFile,
} from './cluster-token'
import { ensureDstCavesShardConfig } from './cluster-config'
import { isCavesShardConfigured } from './shard-layout'
import {
  isPanelRoomSaved,
  markPanelRoomSaved,
  readPanelConfigMeta,
} from './panel-config-meta'

export interface ClusterPaths {
  clusterRoot: string
  clusterIniPath: string
  clusterTokenPath: string
}

export function resolveClusterPaths(installPath: string): ClusterPaths {
  const clusterRoot = path.join(installPath, DST_STORAGE_DIR, DST_CONF_DIR, DST_CLUSTER_NAME)
  return {
    clusterRoot,
    clusterIniPath: path.join(clusterRoot, 'cluster.ini'),
    clusterTokenPath: path.join(clusterRoot, 'cluster_token.txt'),
  }
}

/** 与实例启动逻辑一致：DB 无 installPath 时回退到 instancesRoot/{instanceId} */
export function resolveInstanceInstallPath(instance: Pick<DbGameInstance, 'id' | 'installPath'>): string {
  const fromDb = instance.installPath?.trim()
  if (fromDb) {
    return fromDb
  }
  const { instancesRoot } = getServerContainerConfig()
  return path.join(instancesRoot, instance.id)
}

export function ensureClusterDirectory(installPath: string): void {
  const { clusterRoot } = resolveClusterPaths(installPath)
  fs.mkdirSync(clusterRoot, { recursive: true })
}

function readClusterIniFields(clusterIniPath: string, instanceName: string) {
  if (!fs.existsSync(clusterIniPath)) {
    const fields = defaultClusterIniFields(instanceName)
    const content = buildClusterIni(fields)
    writeFileAtomic(clusterIniPath, content)
    return { fields, warnings: [], clusterLanguageConfigured: true }
  }
  const content = fs.readFileSync(clusterIniPath, 'utf8')
  return parseClusterIni(content)
}

export function getClusterConfig(instance: DbGameInstance): ClusterConfigDto {
  const installPath = resolveInstanceInstallPath(instance)
  if (!fs.existsSync(installPath)) {
    throw new Error('实例安装目录不存在，无法读取房间配置')
  }
  ensureClusterDirectory(installPath)

  const { clusterIniPath, clusterTokenPath } = resolveClusterPaths(installPath)
  const { fields, warnings, clusterLanguageConfigured } = readClusterIniFields(clusterIniPath, instance.name)
  const token = readClusterTokenFile(clusterTokenPath)
  const tokenConfigured = Boolean(token && !validateClusterToken(token))

  if (fields.networkMode === 'public' && !tokenConfigured) {
    warnings.push('公网模式但未配置有效的 Klei 集群令牌，请粘贴令牌或切换联网模式')
  }
  const managedWorlds = hasInstanceWorldManifest(installPath)
  if (fields.shardEnabled && !managedWorlds && !isCavesShardConfigured(installPath)) {
    warnings.push('洞穴配置尚未就绪，请重新保存房间设置或启动实例')
  }

  const instanceStatus = instance.status
  const panelMeta = readPanelConfigMeta(installPath)
  return {
    instanceId: instance.id,
    instanceName: instance.name,
    instanceStatus,
    networkMode: fields.networkMode,
    clusterName: fields.clusterName,
    clusterDescription: fields.clusterDescription,
    clusterPassword: fields.clusterPassword,
    gameMode: fields.gameMode,
    maxPlayers: fields.maxPlayers,
    pvp: fields.pvp,
    pauseWhenEmpty: fields.pauseWhenEmpty,
    voteEnabled: fields.voteEnabled,
    clusterIntention: fields.clusterIntention,
    clusterLanguage: fields.clusterLanguage,
    clusterLanguageDefaulted: !clusterLanguageConfigured,
    tickRate: fields.tickRate,
    whitelistSlots: fields.whitelistSlots,
    maxSnapshots: fields.maxSnapshots,
    shardEnabled: fields.shardEnabled,
    managedWorlds,
    bindIp: fields.bindIp,
    masterIp: fields.masterIp,
    masterPort: fields.masterPort,
    clusterKey: fields.clusterKey,
    steamGroupOnly: fields.steamGroupOnly,
    steamGroupId: fields.steamGroupId,
    steamGroupAdmins: fields.steamGroupAdmins,
    clusterTokenConfigured: tokenConfigured,
    clusterTokenMasked: tokenConfigured && token ? maskClusterToken(token) : null,
    panelRoomSaved: isPanelRoomSaved(panelMeta),
    configDirty: instanceStatus === 'running',
    // 恒为空：面向用户的说明已内联到页面（联网模式说明、洞穴卡片与世界设置入口）。
    effectiveHints: [],
    warnings,
  }
}

export function saveClusterConfig(instance: DbGameInstance, payload: ClusterSavePayload): ClusterSaveResult {
  const installPath = resolveInstanceInstallPath(instance)
  const managed = hasInstanceWorldManifest(installPath)
  if (instance.lastStartupReport?.worlds && !managed) throw new Error('世界清单缺失，无法保存房间')
  if (managed) {
    const registry = readInstanceWorldRegistry(instance.id, installPath)
    if (!payload.shardEnabled && registry.worlds.some(world => world.enabled && world.role === 'secondary')) {
      throw new Error('已有启用的从世界，暂不支持多世界实例关闭互联')
    }
  }
  if (!fs.existsSync(installPath)) {
    throw new Error('实例安装目录不存在，无法保存房间配置')
  }
  ensureClusterDirectory(installPath)

  const { clusterIniPath, clusterTokenPath } = resolveClusterPaths(installPath)
  // 请求体省略 whitelistSlots 时保留磁盘现值：老版本前端不带该字段
  const original = fs.existsSync(clusterIniPath) ? fs.readFileSync(clusterIniPath, 'utf8') : ''
  const existing = original ? parseClusterIni(original).fields : undefined
  if (managed && existing && (payload.masterPort !== existing.masterPort || payload.masterIp !== existing.masterIp
    || payload.bindIp !== existing.bindIp || payload.clusterKey !== existing.clusterKey || payload.shardEnabled !== existing.shardEnabled)) {
    throw new Error('多世界互联配置已变化或由世界管理维护，请刷新房间设置')
  }
  const existingWhitelistSlots = existing?.whitelistSlots
  const fields = payloadToIniFields(payload, {
    whitelistSlots: existingWhitelistSlots,
    clusterLanguage: existing?.clusterLanguage,
  })
  const fieldErrors = validateClusterFields(fields)
  if (fieldErrors.length > 0) {
    throw new Error(fieldErrors.join('；'))
  }

  const existingToken = readClusterTokenFile(clusterTokenPath)
  const tokenConfigured = Boolean(existingToken && !validateClusterToken(existingToken))
  const newToken = payload.clusterToken?.trim()

  if (payload.networkMode !== 'public' && newToken) {
    throw new Error('仅公网联机模式可以保存 Klei 集群令牌，请先切换为公网模式')
  }

  if (payload.networkMode === 'public') {
    if (newToken) {
      const tokenError = validateClusterToken(newToken)
      if (tokenError) {
        throw new Error(tokenError)
      }
    }
    else if (!tokenConfigured) {
      throw new Error('公网模式必须提供有效的 Klei 集群令牌')
    }
  }

  backupFile(clusterIniPath)
  writeFileAtomic(clusterIniPath, managed ? mergeClusterIni(original, buildClusterIni(fields)) : buildClusterIni(fields))

  if (payload.networkMode === 'public' && newToken) {
    backupFile(clusterTokenPath)
    writeClusterTokenFile(clusterTokenPath, newToken)
  }

  if (payload.shardEnabled && !managed) {
    ensureDstCavesShardConfig(installPath, instance.gamePort ?? undefined)
  }

  markPanelRoomSaved(installPath)

  return {
    saved: true,
    restarted: false,
  }
}
