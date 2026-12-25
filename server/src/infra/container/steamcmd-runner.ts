import { readBrandEnv } from '../../../../shared/brand-env'
import { validateSteamcmdAppUpdateResult } from './steamcmd-app-update-result'
import { buildSteamcmdCachedAppUpdateCommand } from './steamcmd-depot-cache'
import { prepareSteamcmdManifestRecovery } from './steamcmd-manifest-recovery'
import fs from 'node:fs'
import path from 'node:path'
import { abortable } from '../../shared/abort'
import DockerClient from 'dockerode'
import { resolveDockerConnectOptions } from '../docker-connect'
import { isDirectProcessRuntimeMode } from '../../shared/config'
import { getServerContainerConfig } from '../../shared/config/container'
import { ensureEmbeddedSteamcmdReady } from './embedded-steamcmd-sync'
import { ensureWindowsSteamcmdReady } from './windows-steamcmd-installer'
import { runSteamcmdJob } from './steamcmd-job'
import { buildSteamcmdAppUpdateArgs, buildSteamcmdWorkshopDownloadArgs } from './steamcmd-args'
import { resolveSteamcmdInstallBind } from './steamcmd-install-bind'
import { appendSteamcmdBindMountOptions, resolveSteamcmdContainerUser } from './steamcmd-container-user'
import { SteamcmdQueuedJobCancelledError, withSteamcmdAppUpdateLock } from './steamcmd-app-update-queue'
import { withInstallPathLock } from '../../shared/instance-content/install-lock'
import { loadServerConfig, resolveInstallLogsDir } from '../../shared/config'
import {
  formatSteamcmdTimeoutForLog,
  formatSteamcmdDownloadRegionForLog,
  loadSteamcmdRuntimeConfig,
  resolveContainerProxyUrl,
  resolveSteamcmdAppUpdateTimeoutMs,
  resolveSteamcmdWorkshopDownloadTimeoutMs,
} from '../../shared/config/steamcmd'
import { appendInstallResourceSnapshot } from './install-resource-monitor'
import { formatSteamcmdMemoryLimitForLog, resolveSteamcmdContainerMemoryLimits } from './steamcmd-container-resources'
import { DST_WORKSHOP_APP_ID } from '../game-adapter/dst/constants'
import {
  buildImageCandidates,
  formatPullError,
  isImagePresentByRef,
  OFFICIAL_UNIFIED_IMAGE_REPOSITORY,
  pullImageWithCandidates,
  shareImagePreparation,
  type ImagePreparationOptions,
} from './image-candidates'
import {
  cancelNativeSteamcmdJob,
  isNativeSteamcmdJobRunning,
  hasUnconfirmedNativeSteamcmdJob,
  runSteamcmdAppInfoNative,
  runSteamcmdAppUpdateNative,
  runSteamcmdWorkshopDownloadNative,
} from './native-steamcmd-runner'
import {
  cancelSteamcmdInstallContainer as cancelDockerSteamcmdInstallContainer,
  cleanupAllRunningSteamcmdInstallContainers as cleanupAllDockerSteamcmdInstallContainers,
  cleanupOrphanedSteamcmdInstallContainers as cleanupOrphanedDockerSteamcmdInstallContainers,
  isSteamcmdJobRunning as isDockerSteamcmdJobRunning,
  hasUnconfirmedSteamcmdJob as hasUnconfirmedDockerSteamcmdJob,
  clearSteamcmdJobCancelFlag,
} from './steamcmd-job'
import type { SteamcmdTimeoutPhase } from './steamcmd-timeout'


const STEAMCMD_APP_INFO_TIMEOUT_MS = 90_000

function resolveDocker() {
  const { dockerHost } = getServerContainerConfig()
  return new DockerClient(resolveDockerConnectOptions(dockerHost))
}

function buildSteamcmdAppInfoArgs(appId: string) {
  return [
    '+@ShutdownOnFailedCommand',
    '1',
    '+@NoPromptForPassword',
    '1',
    '+login',
    'anonymous',
    '+app_info_update',
    '1',
    '+app_info_print',
    appId,
    '+quit',
  ]
}

export async function cancelSteamcmdInstallContainer(cancelKey: string, verifyOrphans = false): Promise<void> {
  if (isDirectProcessRuntimeMode(getServerContainerConfig().runtimeMode)) {
    return cancelNativeSteamcmdJob(cancelKey)
  }
  return cancelDockerSteamcmdInstallContainer(cancelKey, verifyOrphans)
}

export async function cleanupAllRunningSteamcmdInstallContainers(): Promise<number> {
  if (isDirectProcessRuntimeMode(getServerContainerConfig().runtimeMode)) {
    return 0
  }
  return cleanupAllDockerSteamcmdInstallContainers()
}

export async function cleanupOrphanedSteamcmdInstallContainers(jobId?: string): Promise<number> {
  if (isDirectProcessRuntimeMode(getServerContainerConfig().runtimeMode)) {
    return 0
  }
  return cleanupOrphanedDockerSteamcmdInstallContainers(jobId)
}

export async function isSteamcmdJobRunning(jobId: string): Promise<boolean> {
  if (isDirectProcessRuntimeMode(getServerContainerConfig().runtimeMode)) {
    return isNativeSteamcmdJobRunning(jobId)
  }
  return isDockerSteamcmdJobRunning(jobId)
}

export function hasUnconfirmedSteamcmdJob(jobId: string): boolean {
  return getServerContainerConfig().runtimeMode === 'docker' ? hasUnconfirmedDockerSteamcmdJob(jobId) : hasUnconfirmedNativeSteamcmdJob(jobId)
}

export async function runSteamcmdAppUpdateInContainer(input: {
  signal?: AbortSignal
  hostInstallPath: string
  appId: string
  loginArgs: string[]
  cancelKey?: string
  onLogLine?: (line: string) => void
  onAwaitingSteamcmdLock?: () => void | Promise<void>
}): Promise<{ ok: boolean, output: string, cancelled?: boolean }> {
  if (isDirectProcessRuntimeMode(getServerContainerConfig().runtimeMode)) {
    return runSteamcmdAppUpdateNative(input)
  }
  const jobId = input.cancelKey?.trim() || 'anonymous'
  return withInstallPathLock(input.hostInstallPath, () => withSteamcmdAppUpdateLock(
    jobId,
    () => runSteamcmdAppUpdateInContainerUnlocked(input),
    { onQueued: input.onAwaitingSteamcmdLock, signal: input.signal },
  ), { signal: input.signal, onQueued: input.onAwaitingSteamcmdLock })
}

async function runSteamcmdAppUpdateInContainerUnlocked(input: {
  signal?: AbortSignal
  hostInstallPath: string
  appId: string
  loginArgs: string[]
  cancelKey?: string
  onLogLine?: (line: string) => void
}): Promise<{ ok: boolean, output: string, cancelled?: boolean }> {
  const { steamcmdImage, instancesRoot } = getServerContainerConfig()
  const docker = resolveDocker()
  const bindPlan = await abortable(resolveSteamcmdInstallBind(docker, input.hostInstallPath, instancesRoot), input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000))
  const logLines: string[] = []
  const pushLine = (line: string) => {
    logLines.push(line)
    input.onLogLine?.(line)
  }

  pushLine(`准备启动 SteamCMD 容器（镜像 ${steamcmdImage}）`)
  pushLine(`安装目录（面板侧）: ${input.hostInstallPath}`)
  pushLine(`AppID: ${input.appId}`)
  pushLine(`SteamCMD bind 模式: ${bindPlan.mode}`)
  if (bindPlan.error) {
    pushLine(bindPlan.error)
    return {
      ok: false,
      output: logLines.slice(-20).join('\n') || bindPlan.error,
    }
  }
  if (bindPlan.mode === 'direct') {
    pushLine(`SteamCMD 直 bind: ${bindPlan.hostBinds[0]} → force_install_dir ${bindPlan.containerInstallPath}`)
  }
  else {
    pushLine(`SteamCMD 卷挂载: ${bindPlan.hostBinds[0]} → force_install_dir ${bindPlan.containerInstallPath}`)
  }

  const steamcmdConfig = loadSteamcmdRuntimeConfig()
  pushLine(formatSteamcmdDownloadRegionForLog(steamcmdConfig.downloadRegion))
  if (steamcmdConfig.httpProxy || steamcmdConfig.httpsProxy) {
    pushLine('SteamCMD 代理：已配置（覆盖自更新、目录 API 与 HTTPS 游戏/Mod CDN；Steam CM 控制面长连接直连出网）')
    const rewritten = [steamcmdConfig.httpProxy, steamcmdConfig.httpsProxy]
      .some(proxy => Boolean(proxy) && resolveContainerProxyUrl(proxy, steamcmdConfig.networkMode).rewrittenLoopback)
    if (rewritten) {
      pushLine('SteamCMD 代理提示：已将 bridge 模式下的本地回环地址自动改写为 host.docker.internal')
    }
  }
  if (steamcmdConfig.networkMode === 'host') {
    pushLine('SteamCMD 网络模式：host')
  }

  const steamcmdArgs = buildSteamcmdAppUpdateArgs(
    bindPlan.containerInstallPath,
    input.appId,
    input.loginArgs,
  )

  const memoryLimits = resolveSteamcmdContainerMemoryLimits('app-update')
  pushLine(`SteamCMD 容器内存上限: ${formatSteamcmdMemoryLimitForLog(memoryLimits)}`)

  const appUpdateTimeoutMs = resolveSteamcmdAppUpdateTimeoutMs()
  pushLine(
    `SteamCMD app_update 单次超时上限: ${formatSteamcmdTimeoutForLog(appUpdateTimeoutMs)}（BSP_STEAMCMD_APP_UPDATE_TIMEOUT_MS 可调；大体积游戏慢速下载需调高）`,
  )

  const instanceId = input.cancelKey?.trim()
  if (instanceId) {
    try {
      const installLogsDir = resolveInstallLogsDir(loadServerConfig().dbPath)
      const resourceLines = await appendInstallResourceSnapshot(installLogsDir, docker, {
        instanceId,
        phase: 'steamcmd_before',
        signal: input.signal,
      })
      for (const line of resourceLines) {
        pushLine(line)
      }
    }
    catch {
      pushLine('[资源快照] 写入失败（不影响安装继续）')
    }
  }

  const result = prepareSteamcmdManifestRecovery(validateSteamcmdAppUpdateResult(await runSteamcmdJob({
    signal: input.signal,
    image: steamcmdImage,
    cmd: buildSteamcmdCachedAppUpdateCommand(bindPlan.containerInstallPath, steamcmdArgs),
    hostBinds: bindPlan.hostBinds.map(appendSteamcmdBindMountOptions),
    user: resolveSteamcmdContainerUser(),
    jobId: input.cancelKey,
    kind: 'app-update',
    timeoutMs: appUpdateTimeoutMs,
    shouldCollectDiagnostics: ({ ok, exitCode, output }) => !validateSteamcmdAppUpdateResult({ ok, exitCode, output }, input.hostInstallPath, input.appId).ok,
    onLogLine: input.onLogLine,
  }), input.hostInstallPath, input.appId), {
    ...input,
    depotCacheDirs: [path.join(input.hostInstallPath, '.bsp-steamcmd', 'depotcache')],
  })

  if (result.ok) {
    pushLine('SteamCMD app_update 已完成')
  }

  const oomKilled = result.oomKilled

  if (instanceId) {
    try {
      const installLogsDir = resolveInstallLogsDir(loadServerConfig().dbPath)
      const resourceLines = await appendInstallResourceSnapshot(installLogsDir, docker, {
        instanceId,
        phase: 'steamcmd_after',
        signal: input.signal,
        extra: {
          ok: result.ok,
          exitCode: result.exitCode,
          cancelled: result.cancelled ?? false,
          timedOut: result.timedOut ?? false,
          oomKilled: oomKilled ?? null,
        },
      })
      for (const line of resourceLines) {
        pushLine(line)
      }
      if (oomKilled) {
        pushLine('Docker 确认 SteamCMD 容器被 OOM 终止；请检查 BSP_STEAMCMD_CONTAINER_MEMORY_MB 和宿主机内存，并避免与运行中实例同时安装')
      }
    }
    catch {
      // ignore snapshot errors
    }
  }

  return {
    ok: result.ok,
    output: result.output || logLines.slice(-20).join('\n'),
    cancelled: result.cancelled,
  }
}

export async function runSteamcmdWorkshopDownloadInContainer(input: {
  hostInstallPath: string
  workshopIds: string[]
  cancelKey?: string
  onLogLine?: (line: string) => void
  onAwaitingSteamcmdLock?: () => void | Promise<void>
  onPreparingSteamcmd?: () => void
  timeoutMs?: number
}): Promise<{ ok: boolean, output: string, cancelled?: boolean, timeoutPhase?: SteamcmdTimeoutPhase }> {
  if (isDirectProcessRuntimeMode(getServerContainerConfig().runtimeMode)) {
    return runSteamcmdWorkshopDownloadNative(input)
  }
  const jobId = input.cancelKey?.trim() || 'anonymous'
  try {
    return await withSteamcmdAppUpdateLock(
      jobId,
      () => runSteamcmdWorkshopDownloadInContainerUnlocked(input),
      { onQueued: input.onAwaitingSteamcmdLock, cancelKey: input.cancelKey },
    )
  }
  catch (error) {
    if (!(error instanceof SteamcmdQueuedJobCancelledError)) throw error
    if (input.cancelKey) clearSteamcmdJobCancelFlag(input.cancelKey)
    return { ok: false, output: error.message, cancelled: true }
  }
}

async function runSteamcmdWorkshopDownloadInContainerUnlocked(input: {
  hostInstallPath: string
  workshopIds: string[]
  cancelKey?: string
  onLogLine?: (line: string) => void
  onPreparingSteamcmd?: () => void
  timeoutMs?: number
}): Promise<{ ok: boolean, output: string, cancelled?: boolean, timeoutPhase?: SteamcmdTimeoutPhase }> {
  const { steamcmdImage, instancesRoot } = getServerContainerConfig()
  const docker = resolveDocker()
  const bindPlan = await resolveSteamcmdInstallBind(docker, input.hostInstallPath, instancesRoot)
  const logLines: string[] = []
  const pushLine = (line: string) => {
    logLines.push(line)
    input.onLogLine?.(line)
  }

  const workshopIds = [...new Set(input.workshopIds.map(id => id.trim()).filter(Boolean))]
  if (workshopIds.length === 0) {
    return { ok: true, output: '' }
  }

  pushLine(`准备启动 SteamCMD 容器下载 Mod（镜像 ${steamcmdImage}）`)
  pushLine(`安装目录（面板侧）: ${input.hostInstallPath}`)
  pushLine(`Workshop AppID: ${DST_WORKSHOP_APP_ID}`)
  pushLine(`待下载 Mod 数量: ${workshopIds.length}`)
  pushLine(`SteamCMD bind 模式: ${bindPlan.mode}`)
  if (bindPlan.error) {
    pushLine(bindPlan.error)
    return {
      ok: false,
      output: logLines.slice(-20).join('\n') || bindPlan.error,
    }
  }

  const steamcmdConfig = loadSteamcmdRuntimeConfig()
  pushLine(formatSteamcmdDownloadRegionForLog(steamcmdConfig.downloadRegion))
  const steamcmdArgs = buildSteamcmdWorkshopDownloadArgs(
    bindPlan.containerInstallPath,
    DST_WORKSHOP_APP_ID,
    workshopIds,
    ['+login', 'anonymous'],
  )

  const memoryLimits = resolveSteamcmdContainerMemoryLimits('app-update')
  pushLine(`SteamCMD 容器内存上限: ${formatSteamcmdMemoryLimitForLog(memoryLimits)}`)

  const result = await runSteamcmdJob({
    image: steamcmdImage,
    cmd: [
      '/home/steam/steamcmd/steamcmd.sh',
      ...steamcmdArgs,
    ],
    hostBinds: bindPlan.hostBinds.map(appendSteamcmdBindMountOptions),
    user: resolveSteamcmdContainerUser(),
    jobId: input.cancelKey,
    kind: 'app-update',
    timeoutMs: input.timeoutMs ?? resolveSteamcmdWorkshopDownloadTimeoutMs(),
    onLogLine: input.onLogLine,
    onStarted: input.onPreparingSteamcmd,
  })

  if (result.ok) {
    pushLine('SteamCMD workshop_download_item 已完成')
  }

  return {
    ok: result.ok,
    output: result.output || logLines.slice(-20).join('\n'),
    cancelled: result.cancelled,
    timeoutPhase: result.timeoutPhase,
  }
}

export async function runSteamcmdAppInfoInContainer(appId: string): Promise<{ ok: boolean, output: string }> {
  if (isDirectProcessRuntimeMode(getServerContainerConfig().runtimeMode)) {
    return runSteamcmdAppInfoNative(appId)
  }
  const normalizedAppId = appId.trim()
  const { steamcmdImage } = getServerContainerConfig()
  const jobId = `app-info-${normalizedAppId}`
  const result = await withSteamcmdAppUpdateLock(jobId, async () => {
    return runSteamcmdJob({
      image: steamcmdImage,
      cmd: [
        '/home/steam/steamcmd/steamcmd.sh',
        ...buildSteamcmdAppInfoArgs(normalizedAppId),
      ],
      user: resolveSteamcmdContainerUser(),
      jobId,
      kind: 'app-info',
      timeoutMs: STEAMCMD_APP_INFO_TIMEOUT_MS,
      bootstrapTimeoutMs: Math.max(STEAMCMD_APP_INFO_TIMEOUT_MS, 120_000),
    })
  }, { kind: 'app-info' })

  const output = result.output
  return {
    ok: result.ok,
    output: output || (result.timedOut ? 'SteamCMD app_info 查询超时' : 'SteamCMD app_info 执行失败'),
  }
}

export type SteamcmdImagePullResult = { ok: true } | { ok: false, error: string }



function resolveSteamcmdMirrorsRaw(): string {
  const { imageMirrors } = getServerContainerConfig()
  if (imageMirrors.length > 0) {
    return imageMirrors.join(',')
  }
  // 旧变量保留兼容
  return (readBrandEnv('BSP_STEAMCMD_IMAGE_MIRRORS') || '').trim()
}

/** 面板拉取目标（完整保留 panel.env 中的 BSP_STEAMCMD_IMAGE） */
export function resolvePanelSteamcmdPullRef(configuredImage?: string): string {
  const configured = (configuredImage ?? getServerContainerConfig().steamcmdImage).trim()
  return configured || `${OFFICIAL_UNIFIED_IMAGE_REPOSITORY}:latest`
}

/**
 * SteamCMD 拉取候选：
 * 1) 若配置 BSP_IMAGE_MIRRORS（旧 BSP_STEAMCMD_IMAGE_MIRRORS 保留兼容），按顺序优先尝试候选 registry；
 * 2) 最后尝试完整的已配置镜像引用。
 */
export function buildSteamcmdImageCandidates(configuredImage?: string): string[] {
  return buildImageCandidates(resolvePanelSteamcmdPullRef(configuredImage), resolveSteamcmdMirrorsRaw())
}

export async function isSteamcmdImagePresent(): Promise<boolean> {
  const config = getServerContainerConfig()
  if (config.runtimeMode === 'embedded') {
    return (await ensureEmbeddedSteamcmdReady()).ok
  }
  if (config.runtimeMode === 'desktop') {
    try {
      if (process.platform === 'win32') {
        return fs.existsSync(config.nativeSteamcmdPath) && fs.statSync(config.nativeSteamcmdPath).isFile()
      }
      fs.accessSync(config.nativeSteamcmdPath, fs.constants.X_OK)
      return true
    }
    catch {
      return false
    }
  }
  if (config.runtimeMode === 'native') {
    try {
      fs.accessSync(config.nativeSteamcmdPath, fs.constants.X_OK)
      return true
    }
    catch {
      return false
    }
  }
  try {
    const { steamcmdImage } = config
    if (await isImagePresentByRef(resolveDocker(), steamcmdImage)) {
      return true
    }
    return false
  }
  catch {
    return false
  }
}

const STEAMCMD_PULL_MAX_ATTEMPTS = 3
const STEAMCMD_PULL_RETRY_BASE_MS = 2_000


/** 仅由用户显式触发（POST .../steamcmd/install），禁止在页面加载/列表轮询中调用 */
export async function pullSteamcmdImage(options: ImagePreparationOptions = {}): Promise<SteamcmdImagePullResult> {
  const config = getServerContainerConfig()
  if (config.runtimeMode === 'embedded') {
    const ready = await ensureEmbeddedSteamcmdReady()
    return ready.ok
      ? { ok: true }
      : { ok: false, error: ready.reason || `内置 SteamCMD 准备失败: ${ready.path}` }
  }
  if (config.runtimeMode === 'desktop') {
    if (process.platform === 'win32') {
      const ready = await ensureWindowsSteamcmdReady()
      return ready.ok
        ? { ok: true }
        : { ok: false, error: ready.reason || `桌面端 SteamCMD 准备失败: ${ready.path}` }
    }
    if (await isSteamcmdImagePresent()) {
      return { ok: true }
    }
    return {
      ok: false,
      error: `桌面端 SteamCMD 尚未准备：${config.nativeSteamcmdPath}。请确认路径配置或完成初始化下载。`,
    }
  }
  if (config.runtimeMode === 'native') {
    if (await isSteamcmdImagePresent()) {
      return { ok: true }
    }
    return {
      ok: false,
      error: `Native SteamCMD 未安装：${config.nativeSteamcmdPath}。请重新运行 --mode native 安装器。`,
    }
  }
  const { steamcmdImage } = config
  const candidates = buildSteamcmdImageCandidates(steamcmdImage)
  return shareImagePreparation('steamcmd:' + steamcmdImage, options, async (shared): Promise<SteamcmdImagePullResult> => {
    const result = await pullImageWithCandidates(resolveDocker(), candidates, steamcmdImage, {
      maxAttempts: STEAMCMD_PULL_MAX_ATTEMPTS,
      retryBaseMs: STEAMCMD_PULL_RETRY_BASE_MS,
      ...shared,
    })
    if (result.ok) {
      return { ok: true }
    }
    return {
      ok: false,
      error: formatPullError(result.error, candidates[candidates.length - 1] || steamcmdImage, result.tried),
    }
  })
}
