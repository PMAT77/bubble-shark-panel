import fs from 'node:fs'
import path from 'node:path'
import { resolveSteamPlatform } from '../../../shared/config/steam-platform'
import { worldDirectorySchema } from '../../../../../shared/contracts/world'
import {
  DST_CLUSTER_NAME,
  DST_CONF_DIR,
  DST_DEFAULT_GAME_PORT,
  DST_STORAGE_DIR,
} from './constants'
import { buildGameFilesBlockedMessage, diagnoseDstInstallReadiness } from './install-readiness'
import { buildClusterIni, defaultClusterIniFields } from './cluster-ini'
import {
  buildServerIni,
  defaultCavesServerIniFields,
  defaultMasterServerIniFields,
  parseServerIni,
} from './server-ini'
import {
  buildWorldgenOverride,
  defaultWorldgenPreset,
  isValidWorldgenPreset,
  parseWorldgenOverride,
  SURFACE_ONLY_LOCATION_OVERRIDES,
} from './worldgen-override'
import { migrateLegacyLeveldataOverrides } from './leveldata-override'
import { resolveClusterRoot, resolveMasterServerIniPath } from './shard-layout'
import { backupFile, writeFileAtomic } from './atomic-write'

export interface DstServerBinary {
  binDir: string
  executable: string
}

export interface EnsureDstClusterInput {
  instanceName?: string
  gamePort?: number | null
}

function writeFileIfMissing(filePath: string, content: string) {
  if (fs.existsSync(filePath)) {
    return
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
}

export function resolveDefaultDstBinaryPlatform(): NodeJS.Platform {
  return resolveSteamPlatform() === 'windows' ? 'win32' : 'linux'
}

export function findDstServerBinary(
  installPath: string,
  platform: NodeJS.Platform = resolveDefaultDstBinaryPlatform(),
): DstServerBinary | undefined {
  const candidates = listDstServerBinaryCandidates(platform)
  for (const candidate of candidates) {
    const executablePath = path.join(installPath, candidate.binDir, candidate.executable)
    if (fs.existsSync(executablePath)) {
      return candidate
    }
  }
}

export function listDstServerBinaryCandidates(platform: NodeJS.Platform = resolveDefaultDstBinaryPlatform()): DstServerBinary[] {
  if (platform === 'win32') {
    return [
      { binDir: 'bin64', executable: 'dontstarve_dedicated_server_nullrenderer_x64.exe' },
      { binDir: 'bin', executable: 'dontstarve_dedicated_server_nullrenderer.exe' },
    ]
  }
  return [
    { binDir: 'bin64', executable: 'dontstarve_dedicated_server_x64' },
    { binDir: 'bin64', executable: 'dontstarve_dedicated_server_nullrenderer_x64' },
    { binDir: 'bin', executable: 'dontstarve_dedicated_server_nullrenderer' },
  ]
}

/** SteamCMD 安装后或权限修复流程可能去掉 +x，启动前补齐可执行位（Windows 跳过）。 */
export function ensureDstServerBinaryExecutable(
  installPath: string,
  platform: NodeJS.Platform = resolveDefaultDstBinaryPlatform(),
): void {
  if (platform === 'win32') {
    return
  }
  for (const candidate of listDstServerBinaryCandidates(platform)) {
    const executablePath = path.join(installPath, candidate.binDir, candidate.executable)
    if (!fs.existsSync(executablePath)) {
      continue
    }
    try {
      const stat = fs.statSync(executablePath)
      fs.chmodSync(executablePath, stat.mode | 0o755)
    }
    catch {
      // best-effort
    }
  }
}

function ensureDstSteamAppId(installPath: string, binary: DstServerBinary) {
  const appIdContent = '322330\n'
  writeFileIfMissing(path.join(installPath, binary.binDir, 'steam_appid.txt'), appIdContent)
  writeFileIfMissing(path.join(installPath, 'steam_appid.txt'), appIdContent)
}

export function buildDstClusterIni(clusterName: string) {
  return buildClusterIni(defaultClusterIniFields(clusterName))
}

export function buildDstMasterServerIniContent(gamePort: number) {
  return buildServerIni(defaultMasterServerIniFields(gamePort))
}

export function buildDstCavesServerIniContent(masterGamePort: number) {
  const masterFields = defaultMasterServerIniFields(masterGamePort)
  return buildServerIni(defaultCavesServerIniFields(masterFields))
}

export function buildDstMasterWorldgenContent() {
  return buildWorldgenOverride(defaultWorldgenPreset('master'))
}

export function buildDstCavesWorldgenContent() {
  return buildWorldgenOverride(defaultWorldgenPreset('caves'))
}

export function ensureDstClusterConfig(installPath: string, input: EnsureDstClusterInput) {
  const storageRoot = path.join(installPath, DST_STORAGE_DIR)
  const clusterRoot = path.join(storageRoot, DST_CONF_DIR, DST_CLUSTER_NAME)
  const masterRoot = path.join(clusterRoot, 'Master')
  const gamePort = input.gamePort ?? DST_DEFAULT_GAME_PORT
  writeFileIfMissing(path.join(clusterRoot, 'cluster.ini'), buildDstClusterIni(input.instanceName ?? 'BubbleSharkPanel'))
  writeFileIfMissing(path.join(masterRoot, 'server.ini'), buildDstMasterServerIniContent(gamePort))
  writeFileIfMissing(path.join(masterRoot, 'worldgenoverride.lua'), buildDstMasterWorldgenContent())
  return storageRoot
}

export function ensureDstCavesShardConfig(installPath: string, masterGamePort?: number): {
  created: boolean
  serverPort: number
  steamAuthPort: number
  steamMasterPort: number
} {
  const gamePort = masterGamePort ?? DST_DEFAULT_GAME_PORT
  let masterFields = defaultMasterServerIniFields(gamePort)
  const masterIniPath = resolveMasterServerIniPath(installPath)
  if (fs.existsSync(masterIniPath)) {
    const content = fs.readFileSync(masterIniPath, 'utf8')
    masterFields = parseServerIni(content, 'master').fields
  }
  const cavesFields = defaultCavesServerIniFields(masterFields)
  const cavesRoot = path.join(
    path.join(installPath, DST_STORAGE_DIR, DST_CONF_DIR, DST_CLUSTER_NAME),
    'Caves',
  )
  const cavesIniPath = path.join(cavesRoot, 'server.ini')
  const cavesWorldgenPath = path.join(cavesRoot, 'worldgenoverride.lua')
  const created = !fs.existsSync(cavesIniPath)
  writeFileIfMissing(cavesIniPath, buildServerIni(cavesFields))
  writeFileIfMissing(cavesWorldgenPath, buildDstCavesWorldgenContent())
  return {
    created,
    serverPort: cavesFields.serverPort,
    steamAuthPort: cavesFields.steamAuthPort,
    steamMasterPort: cavesFields.steamMasterPort,
  }
}

const MAX_REPAIRABLE_WORLDGEN_BYTES = 1024 * 1024

/**
 * 修复历史上写进洞穴 worldgenoverride.lua 的地上取值（task_set/start_location）。
 * DST 用该文件整份替换 world.options，地上取值会让洞穴跑地上任务集，在无海洋的洞穴里
 * 生成月亮岛失败，最终 PANIC: missing required prefab。只删已知的地上取值，其余字节原样
 * 保留；先备份、幂等，单个分片失败不影响启动。
 */
export function repairCaveWorldgenOverrides(installPath: string): number {
  const clusterRoot = resolveClusterRoot(installPath)
  let repaired = 0
  for (const entry of fs.readdirSync(clusterRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue
    }
    const worldgenPath = path.join(clusterRoot, entry.name, 'worldgenoverride.lua')
    try {
      if (!fs.existsSync(worldgenPath) || fs.statSync(worldgenPath).size > MAX_REPAIRABLE_WORLDGEN_BYTES) {
        continue
      }
      const content = fs.readFileSync(worldgenPath, 'utf8')
      const { preset } = parseWorldgenOverride(content)
      if (!preset || !isValidWorldgenPreset('caves', preset)) {
        continue
      }
      const lines = content.split('\n')
      const kept = lines.filter((line) => {
        const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*["']([^"']*)["']\s*,?\s*$/.exec(line)
        return !match || !SURFACE_ONLY_LOCATION_OVERRIDES[match[1]]?.includes(match[2])
      })
      if (kept.length === lines.length) {
        continue
      }
      backupFile(worldgenPath)
      writeFileAtomic(worldgenPath, kept.join('\n'))
      repaired++
    } catch {
      // 单个分片配置损坏不应阻塞启动
    }
  }
  return repaired
}

export function ensureDstLayout(installPath: string, input: EnsureDstClusterInput): {
  ok: boolean
  message?: string
} {
  const readiness = diagnoseDstInstallReadiness(installPath)
  if (!readiness.ready) {
    return {
      ok: false,
      message: buildGameFilesBlockedMessage(readiness, { instanceStatus: 'error' }),
    }
  }
  const binary = findDstServerBinary(installPath)
  if (!binary) {
    return {
      ok: false,
      message: buildGameFilesBlockedMessage(readiness, { instanceStatus: 'error' }),
    }
  }
  ensureDstSteamAppId(installPath, binary)
  ensureDstClusterConfig(installPath, input)
  // 历史版本的 leveldataoverride.lua 会被 worldgenoverride 的预设整份覆盖，逐次迁移到单一真源
  migrateLegacyLeveldataOverrides(installPath)
  // 早期版本把地上语义的 task_set/start_location 写进洞穴配置，启动前自愈
  repairCaveWorldgenOverrides(installPath)
  ensureDstServerBinaryExecutable(installPath)
  return { ok: true }
}

export function buildDstLaunchArgs(storageRoot: string, shardFolder = 'Master'): string[] {
  worldDirectorySchema.parse(shardFolder)
  return [
    '-persistent_storage_root',
    storageRoot,
    '-conf_dir',
    DST_CONF_DIR,
    '-cluster',
    DST_CLUSTER_NAME,
    '-shard',
    shardFolder,
    '-console',
    /**
     * 面板已经用 SteamCMD 把 Mod 下载好并落位到 ugc_mods，游戏不必再联网核对一遍。
     *
     * 少了这个参数，DST 每次启动都会照着 dedicated_server_mods_setup.lua 的清单去创意工坊
     * 校验/抓取：Mod 一多就把 CPU、带宽与磁盘 IO 同时占满，小机器上直接陷入
     * 「启动 → 超时 → 崩溃 → 重启」的循环，玩家始终连不上；同一份存档在别的面板上能跑、
     * 在这里跑不动，差别就在这一行。跳过之后 DST 只加载 modoverrides.lua 里列出的 Mod，
     * 而那里只会出现已就绪（文件已落位）的条目。
     */
    '-skip_update_server_mods',
  ]
}
