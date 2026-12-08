import fs from 'node:fs'
import path from 'node:path'
import { readBrandEnv } from '../../../../shared/brand-env'
import { getServerContainerConfig } from '../../shared/config/container'
import { extractZipArchive } from '../backup/zip-extract'
import { steamHttpDownloadToFile } from '../game-adapter/dst/steam-http'

export const DEFAULT_WINDOWS_STEAMCMD_URL = 'https://steamcdn-a.akamaihd.net/client/installer/steamcmd.zip'
const DOWNLOAD_TIMEOUT_MS = 120_000

export interface WindowsSteamcmdInstallResult {
  ok: boolean
  path: string
  downloaded: boolean
  reason?: string
}

export interface WindowsSteamcmdInstallOptions {
  steamcmdRoot?: string
  configuredSteamcmdPath?: string
  urls?: string[]
  onLogLine?: (line: string) => void
  downloadFile?: (url: string, targetPath: string) => Promise<void>
}

let inFlightInstall: Promise<WindowsSteamcmdInstallResult> | null = null
const inFlightLogListeners = new Set<(line: string) => void>()

export function resolveWindowsSteamcmdCandidateUrls(
  customUrls?: string[],
  envMirrorsRaw = readBrandEnv('BSP_STEAMCMD_WIN_URL') ?? '',
): string[] {
  if (customUrls && customUrls.length > 0) {
    return [...new Set(customUrls.map(u => u.trim()).filter(Boolean))]
  }
  const mirrors = envMirrorsRaw
    .split(',')
    .map(item => item.trim())
    .filter(item => /^https?:\/\//i.test(item))
  return [...new Set([...mirrors, DEFAULT_WINDOWS_STEAMCMD_URL])]
}

function isExistingRegularFile(filePath: string): boolean {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile()
  }
  catch {
    return false
  }
}

async function runInstallWindowsSteamcmd(
  options: WindowsSteamcmdInstallOptions = {},
): Promise<WindowsSteamcmdInstallResult> {
  const config = getServerContainerConfig()
  const steamcmdRoot = options.steamcmdRoot ?? config.steamcmdRoot
  const configuredPath = options.configuredSteamcmdPath ?? config.nativeSteamcmdPath

  if (!steamcmdRoot) {
    const ok = isExistingRegularFile(configuredPath)
    return {
      ok,
      path: configuredPath,
      downloaded: false,
      reason: ok ? undefined : `Windows SteamCMD 不存在: ${configuredPath}`,
    }
  }

  const runtimeDir = path.join(steamcmdRoot, 'runtime')
  const defaultBin = path.join(runtimeDir, 'steamcmd.exe')
  const resolvedConfigured = path.resolve(configuredPath)
  const resolvedDefault = path.resolve(defaultBin)

  // 尊重用户在环境变量/设置中显式指向的外部 steamcmd.exe
  if (resolvedConfigured.toLowerCase() !== resolvedDefault.toLowerCase() && isExistingRegularFile(resolvedConfigured)) {
    return {
      ok: true,
      path: resolvedConfigured,
      downloaded: false,
    }
  }

  if (isExistingRegularFile(resolvedDefault)) {
    return {
      ok: true,
      path: resolvedDefault,
      downloaded: false,
    }
  }

  const homeDir = path.join(steamcmdRoot, 'home')
  fs.mkdirSync(homeDir, { recursive: true })
  fs.mkdirSync(steamcmdRoot, { recursive: true })

  const stamp = `${process.pid}.${Date.now()}`
  const tmpZip = path.join(steamcmdRoot, `steamcmd.tmp.${stamp}.zip`)
  const tmpDir = path.join(steamcmdRoot, `runtime.tmp.${stamp}`)
  const oldDir = path.join(steamcmdRoot, `runtime.old.${stamp}`)
  const candidates = resolveWindowsSteamcmdCandidateUrls(options.urls)
  const download = options.downloadFile ?? (async (url: string, targetPath: string) => {
    await steamHttpDownloadToFile(url, targetPath, { timeoutMs: DOWNLOAD_TIMEOUT_MS })
  })

  let lastError: unknown = null
  try {
    let downloaded = false
    for (const url of candidates) {
      try {
        options.onLogLine?.(`正在下载 Windows SteamCMD: ${url}`)
        fs.rmSync(tmpZip, { force: true })
        await download(url, tmpZip)
        downloaded = true
        break
      }
      catch (error) {
        lastError = error
        const msg = error instanceof Error ? error.message : String(error)
        options.onLogLine?.(`下载失败（${url}）：${msg}`)
      }
    }
    if (!downloaded) {
      const reason = lastError instanceof Error ? lastError.message : '无法下载 SteamCMD 安装包'
      return {
        ok: false,
        path: resolvedDefault,
        downloaded: false,
        reason: `下载 Windows SteamCMD 失败：${reason}`,
      }
    }

    options.onLogLine?.('正在校验并解压 Windows SteamCMD...')
    fs.rmSync(tmpDir, { recursive: true, force: true })
    await extractZipArchive(tmpZip, tmpDir)
    const stagedBin = path.join(tmpDir, 'steamcmd.exe')
    if (!isExistingRegularFile(stagedBin)) {
      return {
        ok: false,
        path: resolvedDefault,
        downloaded: false,
        reason: 'steamcmd.zip 解压后缺少 steamcmd.exe',
      }
    }

    if (fs.existsSync(runtimeDir)) {
      fs.rmSync(oldDir, { recursive: true, force: true })
      fs.renameSync(runtimeDir, oldDir)
    }
    fs.renameSync(tmpDir, runtimeDir)
    fs.rmSync(oldDir, { recursive: true, force: true })
    options.onLogLine?.(`Windows SteamCMD 已就绪: ${resolvedDefault}`)
    return {
      ok: true,
      path: resolvedDefault,
      downloaded: true,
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
    const reason = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      path: resolvedDefault,
      downloaded: false,
      reason: `安装 Windows SteamCMD 失败：${reason}`,
    }
  }
  finally {
    fs.rmSync(tmpZip, { force: true })
  }
}

export async function ensureWindowsSteamcmdReady(
  options: WindowsSteamcmdInstallOptions = {},
): Promise<WindowsSteamcmdInstallResult> {
  if (
    options.steamcmdRoot !== undefined
    || options.configuredSteamcmdPath !== undefined
    || options.urls !== undefined
    || options.downloadFile !== undefined
  ) {
    return runInstallWindowsSteamcmd(options)
  }
  const logListener = options.onLogLine
  if (logListener) {
    inFlightLogListeners.add(logListener)
  }
  if (!inFlightInstall) {
    inFlightInstall = Promise.resolve()
      .then(() => runInstallWindowsSteamcmd({
        onLogLine: (line) => {
          for (const listener of inFlightLogListeners) {
            try {
              listener(line)
            }
            catch {
              // ignore individual listener error
            }
          }
        },
      }))
      .finally(() => {
        inFlightInstall = null
      })
  }
  try {
    return await inFlightInstall
  }
  finally {
    if (logListener) {
      inFlightLogListeners.delete(logListener)
    }
  }
}
