import fs from 'node:fs'
import path from 'node:path'
import { validateInstallPath } from './install-path-validation'
import { findDstServerBinary, ensureDstServerBinaryExecutable } from '../../infra/game-adapter/dst/cluster-config'
import { DST_CLUSTER_NAME, DST_CONF_DIR, DST_STORAGE_DIR } from '../../infra/game-adapter/dst/constants'
import { isDirectProcessRuntimeMode, isPanelManagedProcessRuntimeMode } from '../../shared/config'
import { getServerContainerConfig } from '../../shared/config/container'
import { resolveSteamcmdContainerUidGid } from '../../infra/container/steamcmd-container-user'

export { resolveSteamcmdContainerUidGid }

function resolveEntryMode(entryPath: string, isDirectory: boolean): number {
  const stat = fs.statSync(entryPath)
  const baseMode = isDirectory ? 0o775 : 0o664
  return baseMode | (stat.mode & 0o111)
}

function chownRecursive(targetPath: string, uid: number, gid: number): void {
  const isDirectory = fs.statSync(targetPath).isDirectory()
  fs.chownSync(targetPath, uid, gid)
  try {
    fs.chmodSync(targetPath, resolveEntryMode(targetPath, isDirectory))
  }
  catch {
    // best-effort
  }
  if (!isDirectory) {
    return
  }
  const entries = fs.readdirSync(targetPath, { withFileTypes: true })
  for (const entry of entries) {
    const childPath = path.join(targetPath, entry.name)
    if (entry.isDirectory()) {
      chownRecursive(childPath, uid, gid)
    }
    else {
      fs.chownSync(childPath, uid, gid)
      try {
        fs.chmodSync(childPath, resolveEntryMode(childPath, false))
      }
      catch {
        // best-effort
      }
    }
  }
}

function ensureInstancesRootForSteamcmd(): string | undefined {
  const { instancesRoot } = getServerContainerConfig()
  try {
    fs.mkdirSync(instancesRoot, { recursive: true })
    const { uid, gid } = resolveSteamcmdContainerUidGid()
    fs.chownSync(instancesRoot, uid, gid)
    fs.chmodSync(instancesRoot, 0o775)
  }
  catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function ensureInstallDirectoryOwnership(installPath: string): string | undefined {
  const { runtimeMode } = getServerContainerConfig()
  if (isDirectProcessRuntimeMode(runtimeMode)) {
    try {
      fs.mkdirSync(installPath, { recursive: true, mode: 0o775 })
      if (process.platform !== 'win32') {
        fs.chmodSync(installPath, 0o775)
      }
      ensureDstServerBinaryExecutable(installPath)
      return undefined
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return runtimeMode === 'embedded'
        ? `实例目录不可写（请检查 NAS 共享文件夹权限或核对 PUID/PGID）: ${message}`
        : runtimeMode === 'desktop'
          ? `桌面端实例目录不可写（请检查文件夹权限或切换数据目录）: ${message}`
          : `Native 安装目录必须由面板服务用户可写: ${message}`
    }
  }
  const rootError = ensureInstancesRootForSteamcmd()
  if (rootError) {
    return `实例根目录权限调整失败: ${rootError}`
  }
  try {
    fs.mkdirSync(installPath, { recursive: true })
  }
  catch (error) {
    return error instanceof Error ? error.message : '创建安装目录失败'
  }
  try {
    const { uid, gid } = resolveSteamcmdContainerUidGid()
    if (findDstServerBinary(installPath)) {
      fs.chownSync(installPath, uid, gid)
      fs.chmodSync(installPath, 0o775)
      ensureDstServerBinaryExecutable(installPath)
      return undefined
    }
    chownRecursive(installPath, uid, gid)
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const { uid } = resolveSteamcmdContainerUidGid()
    return `安装目录权限调整失败（需对 SteamCMD 容器运行用户 uid=${uid} 可写）: ${message}`
  }
}

/**
 * 为 SteamCMD 安装准备目录：Docker 赋予容器用户权限，Native 保持 bsp 用户所有权。
 * 若目录内已有游戏文件，仅调整实例目录本身，避免递归 chmod 去掉二进制 +x。
 * 准备和重试都不清理半成品 Steam 目录，以保留断点续传缓存。
 */
export function prepareInstallPathForSteamcmd(installPath: string): string | undefined {
  return ensureInstallDirectoryOwnership(installPath)
}

/** 大量半成品文件的权限准备不能阻塞取消和其它实例请求。 */
export async function prepareInstallPathForSteamcmdAsync(installPath: string, signal?: AbortSignal): Promise<string | undefined> {
  signal?.throwIfAborted()
  if (isDirectProcessRuntimeMode(getServerContainerConfig().runtimeMode) || findDstServerBinary(installPath)) {
    return prepareInstallPathForSteamcmd(installPath)
  }
  const rootError = ensureInstancesRootForSteamcmd()
  if (rootError) return rootError
  try {
    await fs.promises.mkdir(installPath, { recursive: true })
    const { uid, gid } = resolveSteamcmdContainerUidGid()
    const visit = async (target: string) => {
      signal?.throwIfAborted()
      const stat = await fs.promises.lstat(target)
      if (stat.isSymbolicLink()) throw new Error('安装目录包含符号链接，无法安全调整权限')
      await fs.promises.chown(target, uid, gid)
      await fs.promises.chmod(target, (stat.isDirectory() ? 0o775 : 0o664) | (stat.mode & 0o111))
      if (stat.isDirectory()) {
        for (const entry of await fs.promises.readdir(target)) await visit(path.join(target, entry))
      }
    }
    await visit(installPath)
  }
  catch (error) {
    signal?.throwIfAborted()
    return '安装目录准备失败：' + (error instanceof Error ? error.message : String(error))
  }
}

/**
 * 实例启动前：确保目录存在并补齐 DST 二进制可执行位，不递归 chmod 已安装文件树。
 */
export function prepareInstallPathForRuntime(installPath: string): string | undefined {
  try {
    fs.mkdirSync(installPath, { recursive: true })
  }
  catch (error) {
    return error instanceof Error ? error.message : '创建安装目录失败'
  }
  ensureDstServerBinaryExecutable(installPath)
}

export function prepareStartDirectory(installPath: string): string | undefined {
  const invalidPath = validateInstallPath(installPath)
  if (invalidPath) return invalidPath
  const creationError = prepareInstallPathForRuntime(installPath)
  if (creationError) return `安装目录创建失败: ${creationError}`
  if (!fs.existsSync(installPath)) return '安装路径不存在，请重新执行实例安装'
  try {
    if (!fs.statSync(installPath).isDirectory()) return `安装路径不是目录: ${installPath}`
  }
  catch {
    return `安装路径不存在或不可访问: ${installPath}`
  }
  const { runtimeMode } = getServerContainerConfig()
  if (isPanelManagedProcessRuntimeMode(runtimeMode)) {
    const clusterDir = path.join(installPath, DST_STORAGE_DIR, DST_CONF_DIR, DST_CLUSTER_NAME)
    const targets = fs.existsSync(clusterDir) ? [installPath, clusterDir] : [installPath]
    for (const target of targets) {
      try {
        fs.accessSync(target, fs.constants.W_OK)
      }
      catch {
        return runtimeMode === 'desktop'
          ? `实例目录没有写入权限（${target}），请检查文件夹权限`
          : `实例目录没有写入权限（${target}），请检查 NAS 共享文件夹权限或核对容器 PUID/PGID`
      }
    }
  }
}
