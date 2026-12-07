import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { getServerContainerConfig } from '../../shared/config/container'
import { STEAMCMD_IMAGE_DIR } from './steamcmd-depot-cache'

const IMAGE_MANIFEST_REL = path.join('package', 'steam_cmd_steamrt64.manifest')
const MARKER_FILENAME = '.bsp-image-manifest'

export interface EmbeddedSteamcmdSyncResult {
  ok: boolean
  path: string
  synced: boolean
  reason?: string
}

export interface EmbeddedSteamcmdSyncOptions {
  imageSteamcmdDir?: string
  steamcmdRoot?: string
  configuredSteamcmdPath?: string
}

let inFlightSync: Promise<EmbeddedSteamcmdSyncResult> | null = null

function computeFileSignature(filePath: string): string | null {
  try {
    const content = fs.readFileSync(filePath)
    return createHash('sha256').update(content).digest('hex')
  }
  catch {
    return null
  }
}

function readTextTrimmed(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8').trim() || null
  }
  catch {
    return null
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK)
    return true
  }
  catch {
    return false
  }
}

function ensureSteamcmdExecutables(runtimeDir: string): void {
  const candidates = [
    path.join(runtimeDir, 'steamcmd.sh'),
    path.join(runtimeDir, 'linux32', 'steamcmd'),
    path.join(runtimeDir, 'linux64', 'steamcmd'),
  ]
  for (const target of candidates) {
    if (!fs.existsSync(target)) {
      continue
    }
    try {
      const stat = fs.statSync(target)
      fs.chmodSync(target, stat.mode | 0o755)
    }
    catch {
      // best-effort
    }
  }
}

/**
 * 同步镜像内置 SteamCMD 到可写的持久化目录（`${BSP_STEAMCMD_ROOT}/runtime`）。
 *
 * 镜像内 `/home/steam/steamcmd` 属主为 1000:1000，NAS 以 PUID=1026（群晖）等非 1000 UID
 * 运行时无法向原目录写自更新与日志；同步到 `/data/steamcmd/runtime` 并按镜像 manifest 指纹
 * 增量刷新，既解决权限问题又实现重建容器零重复自更新。
 */
export function syncEmbeddedSteamcmdSync(options: EmbeddedSteamcmdSyncOptions = {}): EmbeddedSteamcmdSyncResult {
  const config = getServerContainerConfig()
  const imageDir = options.imageSteamcmdDir ?? STEAMCMD_IMAGE_DIR
  const steamcmdRoot = options.steamcmdRoot ?? config.steamcmdRoot
  const configuredPath = options.configuredSteamcmdPath ?? config.nativeSteamcmdPath

  if (!steamcmdRoot) {
    return {
      ok: isExecutableFile(configuredPath),
      path: configuredPath,
      synced: false,
      reason: isExecutableFile(configuredPath) ? undefined : `SteamCMD 不存在或不可执行: ${configuredPath}`,
    }
  }

  const homeDir = path.join(steamcmdRoot, 'home')
  const runtimeDir = path.join(steamcmdRoot, 'runtime')
  fs.mkdirSync(homeDir, { recursive: true })
  fs.mkdirSync(runtimeDir, { recursive: true })

  const targetBin = path.join(runtimeDir, 'steamcmd.sh')
  const imageBin = path.join(imageDir, 'steamcmd.sh')

  if (!fs.existsSync(imageBin)) {
    const ok = isExecutableFile(configuredPath)
    return {
      ok,
      path: configuredPath,
      synced: false,
      reason: ok ? undefined : `SteamCMD 不存在或不可执行: ${configuredPath}`,
    }
  }

  // 用户通过 BSP_NATIVE_STEAMCMD_PATH 显式指向外部 SteamCMD 时，直接尊重外部路径
  const defaultEmbeddedBin = path.resolve(runtimeDir, 'steamcmd.sh')
  if (path.resolve(configuredPath) !== defaultEmbeddedBin && isExecutableFile(configuredPath)) {
    return {
      ok: true,
      path: configuredPath,
      synced: false,
    }
  }

  const sourceSig = computeFileSignature(path.join(imageDir, IMAGE_MANIFEST_REL))
    ?? computeFileSignature(imageBin)
  const targetMarker = path.join(runtimeDir, MARKER_FILENAME)
  const currentSig = readTextTrimmed(targetMarker)

  if (isExecutableFile(targetBin) && sourceSig && currentSig === sourceSig) {
    return {
      ok: true,
      path: targetBin,
      synced: false,
    }
  }

  const stamp = `${process.pid}.${Date.now()}`
  const tmpDir = path.join(steamcmdRoot, `runtime.tmp.${stamp}`)
  const oldDir = path.join(steamcmdRoot, `runtime.old.${stamp}`)

  try {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    fs.cpSync(imageDir, tmpDir, { recursive: true, preserveTimestamps: true })
    ensureSteamcmdExecutables(tmpDir)
    if (sourceSig) {
      fs.writeFileSync(path.join(tmpDir, MARKER_FILENAME), `${sourceSig}\n`, 'utf8')
    }
    if (fs.existsSync(runtimeDir)) {
      fs.rmSync(oldDir, { recursive: true, force: true })
      fs.renameSync(runtimeDir, oldDir)
    }
    fs.renameSync(tmpDir, runtimeDir)
    fs.rmSync(oldDir, { recursive: true, force: true })
    const ok = isExecutableFile(targetBin)
    return {
      ok,
      path: targetBin,
      synced: true,
      ...(ok ? {} : { reason: `同步后 SteamCMD 不可执行: ${targetBin}` }),
    }
  }
  catch (error) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    if (!fs.existsSync(runtimeDir) && fs.existsSync(oldDir)) {
      try {
        fs.renameSync(oldDir, runtimeDir)
      }
      catch {
        // best-effort rollback
      }
    }
    const message = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      path: targetBin,
      synced: false,
      reason: `同步内置 SteamCMD 失败: ${message}`,
    }
  }
}

export async function ensureEmbeddedSteamcmdReady(options: EmbeddedSteamcmdSyncOptions = {}): Promise<EmbeddedSteamcmdSyncResult> {
  if (Object.keys(options).length > 0) {
    return syncEmbeddedSteamcmdSync(options)
  }
  if (!inFlightSync) {
    inFlightSync = Promise.resolve()
      .then(() => syncEmbeddedSteamcmdSync())
      .finally(() => {
        inFlightSync = null
      })
  }
  return inFlightSync
}
