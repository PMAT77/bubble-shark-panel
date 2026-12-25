import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseKeyValuesRoot, readKeyValues } from '../../shared/steam-update/app-info'
import { findDeniedDepotManifests } from './steamcmd-errors'

function hasSuccessfulNewManifestInOutput(output: string, depotId: string, deniedManifestId: string): boolean {
  return new RegExp(`/depot/${depotId}/manifest/(?!${deniedManifestId}/)[1-9]\\d*/[^\\n]*manifest request received 200 \\(OK\\)`, 'i').test(output)
}

function hasDifferentCachedDepotManifest(depotCacheDirs: string[] | undefined, depotId: string, deniedManifestId: string): boolean {
  if (!depotCacheDirs?.length) return false
  for (const dir of new Set(depotCacheDirs.map(item => item.trim()).filter(Boolean))) {
    let entries: string[]
    try {
      entries = fs.readdirSync(dir)
    }
    catch {
      continue
    }
    for (const name of entries) {
      const match = /^(\d+)_([1-9]\d*)\.manifest$/.exec(name)
      if (!match || match[1] !== depotId || match[2] === deniedManifestId) continue
      try {
        const stat = fs.lstatSync(path.join(dir, name))
        if (stat.isFile() && stat.size > 0) return true
      }
      catch {
        // 忽略并发清理或无法访问的缓存项，避免中断恢复判定。
      }
    }
  }
  return false
}

function hasDistinctTargetBuild(local: ReturnType<typeof parseKeyValuesRoot>): boolean {
  const buildId = readKeyValues(local, 'buildid')
  const targetBuildId = readKeyValues(local, 'TargetBuildID')
  return typeof buildId === 'string'
    && typeof targetBuildId === 'string'
    && /^[1-9]\d*$/.test(buildId)
    && /^[1-9]\d*$/.test(targetBuildId)
    && targetBuildId !== buildId
}

/**
 * 仅处理已知存在新版清单或目标 Build、却无法取得本地旧清单的情况。
 * SteamCMD 已结束并完成清理后才调用；只备份安装元数据，由调用方原有重试预算重新 validate。
 */
export function prepareSteamcmdManifestRecovery<T extends {
  ok: boolean, output: string, cancelled?: boolean, timedOut?: boolean, oomKilled?: boolean
}>(result: T, input: {
  hostInstallPath: string
  appId: string
  depotCacheDirs?: string[]
  signal?: AbortSignal
  onLogLine?: (line: string) => void
}): T {
  if (result.ok || result.cancelled || result.timedOut || result.oomKilled || input.signal?.aborted
    || !/^\d+$/.test(input.appId) || /无法确认.*(?:停止|结束)|清理.*失败/.test(result.output)) return result
  const appDenied = findDeniedDepotManifests(result.output).filter(item => item.appId === input.appId)
  if (!appDenied.length) return result
  const append = (line: string): T => {
    input.onLogLine?.(line)
    return { ...result, output: `${result.output}\n${line}` }
  }
  for (const file of [path.join(input.hostInstallPath, 'steamapps', `appmanifest_${input.appId}.acf`),
    path.join(input.hostInstallPath, `appmanifest_${input.appId}.acf`)]) {
    try {
      if (!fs.existsSync(file)) continue
      if (!fs.lstatSync(file).isFile()) return result
      const content = fs.readFileSync(file, 'utf8')
      const local = parseKeyValuesRoot(content, 'AppState', true)
      if (readKeyValues(local, 'appid') !== input.appId) return result
      const targetBuildChanged = hasDistinctTargetBuild(local)
      const shouldRecover = appDenied.some(item =>
        readKeyValues(local, 'InstalledDepots', item.depotId, 'manifest') === item.manifestId
        && (
          hasSuccessfulNewManifestInOutput(result.output, item.depotId, item.manifestId)
          || hasDifferentCachedDepotManifest(input.depotCacheDirs, item.depotId, item.manifestId)
          || targetBuildChanged
        ))
      if (!shouldRecover) return result
      // 不删除游戏、存档或下载缓存；清单原样保留供排查及恢复。
      const backup = `${file}.denied-${randomUUID()}.bak`
      fs.renameSync(file, backup)
      return append(`Steam 拒绝获取旧版 Depot 清单；已备份安装清单至 ${backup}，下一次尝试将重新校验现有游戏文件（不增加重试次数）。`)
    }
    catch (error) {
      return append(`旧版安装清单备份失败，保留游戏文件：${(error as Error).message}`)
    }
  }
  return result
}
