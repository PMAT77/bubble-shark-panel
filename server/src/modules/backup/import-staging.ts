import fs from 'node:fs'
import path from 'node:path'
import { DST_STORAGE_DIR, DST_CONF_DIR, DST_CLUSTER_NAME } from '../../infra/game-adapter/dst/constants'
import {
  buildServerIni,
  defaultCavesServerIniFields,
  defaultMasterServerIniFields,
  parseServerIni,
} from '../../infra/game-adapter/dst/server-ini'
import { resolveSteamcmdContainerUidGid } from '../../infra/container/steamcmd-container-user'
import { getServerContainerConfig } from '../../shared/config/container'
import type { DbGameInstance } from '../../shared/db/index'

/**
 * 递归对齐存档目录属主（Docker 模式 best-effort）：
 * 导入的文件属主是面板进程用户，与安装链路 chown 到 SteamCMD 容器用户的约定对齐，
 * 防游戏镜像未来收紧权限或自定义 BSP_STEAMCMD_RUN_USER 后出现只读写入失败。
 */
export function alignClusterOwnership(clusterRoot: string): void {
  if (getServerContainerConfig().runtimeMode !== 'docker') {
    return
  }
  const { uid, gid } = resolveSteamcmdContainerUidGid()
  const chownBestEffort = (targetPath: string, isDirectory: boolean) => {
    try {
      fs.chownSync(targetPath, uid, gid)
    }
    catch {
      // best-effort（Windows 为 no-op；宿主环境失败不阻断导入）
    }
    if (isDirectory) {
      try {
        fs.chmodSync(targetPath, 0o775)
      }
      catch {
        // best-effort
      }
    }
  }
  const visit = (current: string) => {
    chownBestEffort(current, true)
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    }
    catch {
      return
    }
    for (const entry of entries) {
      const entryPath = path.join(current, entry.name)
      if (entry.isDirectory()) {
        visit(entryPath)
      }
      else if (entry.isFile()) {
        chownBestEffort(entryPath, false)
      }
    }
  }
  visit(clusterRoot)
}

/** 读取实例当前磁盘 server.ini 的端口体系作为导入重写目标；无磁盘配置时从 DB gamePort 推导 */
export function resolveTargetShardPorts(instance: DbGameInstance, installPath: string): {
  master: ReturnType<typeof defaultMasterServerIniFields>
  caves: ReturnType<typeof defaultCavesServerIniFields>
} {
  const masterIniPath = path.join(installPath, DST_STORAGE_DIR, DST_CONF_DIR, DST_CLUSTER_NAME, 'Master', 'server.ini')
  let masterFields = defaultMasterServerIniFields(instance.gamePort ?? undefined)
  if (fs.existsSync(masterIniPath)) {
    masterFields = parseServerIni(fs.readFileSync(masterIniPath, 'utf8'), 'master').fields
  }
  const cavesIniPath = path.join(installPath, DST_STORAGE_DIR, DST_CONF_DIR, DST_CLUSTER_NAME, 'Caves', 'server.ini')
  let cavesFields = defaultCavesServerIniFields(masterFields)
  if (fs.existsSync(cavesIniPath)) {
    cavesFields = parseServerIni(fs.readFileSync(cavesIniPath, 'utf8'), 'caves').fields
  }
  return { master: masterFields, caves: cavesFields }
}

/** 用目标端口体系重写 staging 配置，保留世界身份，互联改用目标 cluster.ini。 */
export function rewriteStagedServerIni(
  stagedCluster: string,
  shard: 'Master' | 'Caves',
  target: ReturnType<typeof defaultMasterServerIniFields>,
): boolean {
  const iniPath = path.join(stagedCluster, shard, 'server.ini')
  if (!fs.existsSync(iniPath)) {
    return false
  }
  const originalIni = fs.readFileSync(iniPath, 'utf8')
  const stagedFields = parseServerIni(originalIni, shard === 'Master' ? 'master' : 'caves')
  const next = {
    isMaster: shard === 'Master',
    shardName: stagedFields.fields.shardName,
    serverPort: target.serverPort,
    steamAuthPort: target.steamAuthPort,
    steamMasterPort: target.steamMasterPort,
  }
  fs.mkdirSync(path.dirname(iniPath), { recursive: true })
  fs.writeFileSync(iniPath, buildServerIni(next, originalIni, { resetShardNetwork: true }), 'utf8')
  return true
}

export function rewriteImportedShardPorts(
  stagedCluster: string, instance: DbGameInstance, installPath: string, present = { master: true, caves: true },
) {
  const ports = resolveTargetShardPorts(instance, installPath)
  const importedShards: Array<'master' | 'caves'> = []
  if (present.master && rewriteStagedServerIni(stagedCluster, 'Master', ports.master)) importedShards.push('master')
  if (present.caves && rewriteStagedServerIni(stagedCluster, 'Caves', ports.caves)) importedShards.push('caves')
  return { gamePort: ports.master.serverPort, importedShards }
}
