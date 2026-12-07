import { readBrandEnv } from '../../../../shared/brand-env'
import type { FastifyInstance } from 'fastify'
import { stripDockerLogFrame } from '../../infra/container/docker-log'
import {
  buildImageCandidates,
  createPullProgressAggregator,
  isImagePresentByRef,
  pullImageWithCandidates,
} from '../../infra/container/image-candidates'
import { parseImageRef } from '../../infra/container/image-ref'
import type { ServerConfig } from '../../shared/config'
import { loadServerConfig } from '../../shared/config'
import { getSystemPanelSettings } from '../../shared/db/index'
import { getDefaultPanelSettings } from './defaults'
import {
  buildImageUpdateInfo,
  downloadTargetImageFromRelease,
  probeUpdaterImage,
  resolveDocker,
  resolveImageMirrorsRaw,
  sleep,
  startPanelComposeUpdater,
  TARGET_PULL_MAX_ATTEMPTS,
  TARGET_PULL_RETRY_BASE_MS,
  writePanelPortViaStackContainer,
} from './panel-update-docker'
import {
  cleanupStalePrefetchedArchives,
  downloadNativeReleaseArchive,
  mergeNativeUpdateRuntime,
  NATIVE_UPDATE_INSTALLER_HINT,
  readNativeUpdateState,
  resolveNativeUpdateSupport,
  resolvePrefetchedArchive,
  writeNativeUpdateRequest,
} from './panel-update-native'
import type {
  ApplySupport,
  GitHubReleaseSummary,
  HubImageUpdateInfo,
  ImageIdentity,
  PanelUpdateAction,
  PanelUpdateApplyResult,
  PanelUpdatePhase,
  PanelUpdateStatus,
  StackPaths,
  UpdateKind,
  UpdaterImageCandidate,
  UpdaterImageResolution,
  UpdaterImageResolverDeps,
} from './panel-update-planner'
import {
  buildApplyFields,
  buildOfflineImageCommand,
  buildPullFailureMessage,
  buildUpdaterImageCandidates,
  buildUpdaterImageFailureMessage,
  buildUpdaterShellCommand,
  hasStackRequiredFiles,
  isImageOutdated,
  isReleaseNewer,
  normalizeReleaseTag,
  pickPanelUpdateSource,
  resolveApplySupport,
  resolveStackPaths,
  resolveTargetImageRef,
  resolveUpdateKind,
  resolveUpdaterImage,
  STACK_CONTAINER_MOUNT,
} from './panel-update-planner'

export {
  buildOfflineImageCommand,
  buildUpdaterImageCandidates,
  buildUpdaterImageFailureMessage,
  buildUpdaterShellCommand,
  hasStackRequiredFiles,
  isImageOutdated,
  isReleaseNewer,
  pickPanelUpdateSource,
  resolveApplySupport,
  resolveStackPaths,
  resolveTargetImageRef,
  resolveUpdateKind,
  resolveUpdaterImage,
  STACK_CONTAINER_MOUNT,
  writePanelPortViaStackContainer,
}
export type {
  ApplySupport,
  GitHubReleaseSummary,
  HubImageUpdateInfo,
  ImageIdentity,
  PanelUpdateAction,
  PanelUpdateApplyResult,
  PanelUpdatePhase,
  PanelUpdateStatus,
  StackPaths,
  UpdateKind,
  UpdaterImageCandidate,
  UpdaterImageResolution,
  UpdaterImageResolverDeps,
}

const DEFAULT_CHECK_INTERVAL_HOURS = 1
const UPDATE_WATCHDOG_MS = 30 * 60 * 1000
const NATIVE_INSTALL_WATCH_MS = 30 * 60 * 1000
const NATIVE_INSTALL_POLL_MS = 3_000
const PROGRESS_REPORT_INTERVAL_MS = 500
const PROGRESS_REPORT_MIN_BYTES = 5 * 1024 * 1024

let cachedStatus: PanelUpdateStatus | null = null
let checkInFlight: Promise<PanelUpdateStatus> | null = null
let schedulerStarted = false
let schedulerTimer: NodeJS.Timeout | null = null
let watchdogTimer: NodeJS.Timeout | null = null

interface PanelUpdateRuntime {
  phase: PanelUpdatePhase
  message: string | null
  error: string | null
  startedAt: number | null
  targetImage: string | null
  targetImageReady: boolean
  downloadBytes: number | null
  downloadTotalBytes: number | null
}

function createIdleRuntime(): PanelUpdateRuntime {
  return {
    phase: 'idle',
    message: null,
    error: null,
    startedAt: null,
    targetImage: null,
    targetImageReady: false,
    downloadBytes: null,
    downloadTotalBytes: null,
  }
}

let runtime: PanelUpdateRuntime = createIdleRuntime()

function isUpdating(): boolean {
  return runtime.phase === 'preparing'
    || runtime.phase === 'downloading'
    || runtime.phase === 'installing'
    || runtime.phase === 'recreating'
}

function buildRuntimeFields(): Pick<
  PanelUpdateStatus,
  | 'updating'
  | 'updatePhase'
  | 'updateMessage'
  | 'updateError'
  | 'targetImage'
  | 'targetImageReady'
  | 'downloadBytes'
  | 'downloadTotalBytes'
> {
  return {
    updating: isUpdating(),
    updatePhase: runtime.phase,
    updateMessage: runtime.message,
    updateError: runtime.error,
    targetImage: runtime.targetImage,
    targetImageReady: runtime.targetImageReady,
    downloadBytes: runtime.downloadBytes,
    downloadTotalBytes: runtime.downloadTotalBytes,
  }
}

function syncRuntimeToCachedStatus(): void {
  if (cachedStatus) {
    cachedStatus = { ...cachedStatus, ...buildRuntimeFields() }
  }
}

function updateRuntime(patch: Partial<PanelUpdateRuntime>): void {
  runtime = { ...runtime, ...patch }
  syncRuntimeToCachedStatus()
}

function createProgressReporter(): (downloadedBytes: number, totalBytes: number | null) => void {
  let lastReportAt = 0
  let lastReportedBytes = 0
  return (downloadedBytes, totalBytes) => {
    const now = Date.now()
    if (
      now - lastReportAt < PROGRESS_REPORT_INTERVAL_MS
      && downloadedBytes - lastReportedBytes < PROGRESS_REPORT_MIN_BYTES
    ) {
      return
    }
    lastReportAt = now
    lastReportedBytes = downloadedBytes
    updateRuntime({
      downloadBytes: downloadedBytes,
      downloadTotalBytes: totalBytes && totalBytes > 0 ? totalBytes : null,
    })
  }
}

function ensureUpdateWatchdog(): void {
  if (watchdogTimer) return
  watchdogTimer = setInterval(() => {
    if (!isUpdating() || !runtime.startedAt) return
    if (Date.now() - runtime.startedAt < UPDATE_WATCHDOG_MS) return
    updateRuntime({
      phase: 'failed',
      message: null,
      error: '更新超时未完成，已停止等待。请检查网络后重试，或改用离线镜像包导入。',
    })
  }, 60_000)
  watchdogTimer.unref()
}

function resolveReleaseVersionFromEnv(): string | null {
  const config = loadServerConfig()
  return config.releaseVersion || null
}

async function fetchLatestGitHubRelease(repo: string): Promise<GitHubReleaseSummary | null> {
  try {
    const apiBase = (loadServerConfig().githubApiBase || 'https://api.github.com').replace(/\/+$/, '')
    const response = await fetch(`${apiBase}/repos/${repo}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'bubblesharkpanel-panel-update',
      },
      signal: AbortSignal.timeout(15_000),
    })
    if (response.status === 404) return null
    if (!response.ok) throw new Error(`GitHub API 返回 ${response.status}`)
    const json = await response.json() as {
      tag_name?: string
      name?: string
      body?: string
      published_at?: string
      html_url?: string
    }
    if (!json.tag_name) return null
    return {
      tagName: json.tag_name,
      name: json.name?.trim() || json.tag_name,
      body: json.body?.trim() || '',
      publishedAt: json.published_at || '',
      htmlUrl: json.html_url || '',
    }
  }
  catch {
    return null
  }
}

function buildEmptyStatus(): PanelUpdateStatus {
  const config = loadServerConfig()
  const applySupport = resolveApplySupport(config)
  const emptyImage = (image: string): HubImageUpdateInfo => ({
    image,
    tag: parseImageRef(image).tag,
    releaseVersion: null,
    localDigest: null,
    localDigestShort: null,
    remoteDigest: null,
    remoteDigestShort: null,
    updateAvailable: false,
    localPresent: false,
    checkError: null,
  })
  return {
    runtimeMode: config.runtimeMode,
    image: emptyImage(config.panelImage),
    release: null,
    lastCheckedAt: null,
    checking: false,
    ...buildRuntimeFields(),
    ...buildApplyFields(applySupport),
    updateKind: 'none',
    checkError: null,
  }
}

export function getCachedPanelUpdateStatus(): PanelUpdateStatus {
  return cachedStatus ?? buildEmptyStatus()
}

function buildNativeImageUpdateInfo(config: ServerConfig, envReleaseVersion: string | null, release: GitHubReleaseSummary | null): HubImageUpdateInfo {
  const currentVersion = envReleaseVersion || null
  const latestVersion = release?.tagName ?? null
  const nativeUpdateAvailable = isReleaseNewer(currentVersion, latestVersion)
  const nativeSupport = resolveNativeUpdateSupport(config)
  const targetTag = nativeUpdateAvailable ? latestVersion : null
  const nativeState = nativeSupport.supported ? readNativeUpdateState(nativeSupport.dir) : null
  const prefetchedReady = nativeSupport.supported && targetTag
    ? resolvePrefetchedArchive(nativeSupport.dir, targetTag) !== null
    : false
  const merged = mergeNativeUpdateRuntime({
    runtimePhase: runtime.phase,
    runtimeMessage: runtime.message,
    runtimeError: runtime.error,
    runtimeTargetTag: runtime.targetImage,
    runtimeTargetReady: runtime.targetImageReady,
    state: nativeState,
    targetTag,
    prefetchedReady,
    updateAvailable: nativeUpdateAvailable,
  })
  runtime = {
    phase: merged.phase,
    message: merged.message,
    error: merged.error,
    startedAt: runtime.startedAt,
    targetImage: merged.targetTag,
    targetImageReady: merged.targetReady,
    downloadBytes: runtime.downloadBytes,
    downloadTotalBytes: runtime.downloadTotalBytes,
  }
  return {
    image: 'native-release',
    tag: currentVersion || 'unknown',
    releaseVersion: currentVersion,
    localDigest: config.buildSha || null,
    localDigestShort: config.buildSha ? config.buildSha.slice(0, 12) : null,
    remoteDigest: null,
    remoteDigestShort: null,
    updateAvailable: nativeUpdateAvailable,
    localPresent: true,
    checkError: release ? null : '无法读取最新 GitHub Release',
  }
}

function buildEmbeddedImageUpdateInfo(config: ServerConfig, envReleaseVersion: string | null, release: GitHubReleaseSummary | null): HubImageUpdateInfo {
  const currentVersion = envReleaseVersion || null
  const latestVersion = release?.tagName ?? null
  const updateAvailable = isReleaseNewer(currentVersion, latestVersion)
  return {
    image: config.panelImage,
    tag: currentVersion || parseImageRef(config.panelImage).tag,
    releaseVersion: currentVersion,
    localDigest: config.buildSha || null,
    localDigestShort: config.buildSha ? config.buildSha.slice(0, 12) : null,
    remoteDigest: null,
    remoteDigestShort: null,
    updateAvailable,
    localPresent: true,
    checkError: release ? null : '无法读取最新 GitHub Release',
  }
}

function buildDesktopImageUpdateInfo(config: ServerConfig, envReleaseVersion: string | null, release: GitHubReleaseSummary | null): HubImageUpdateInfo {
  const currentVersion = envReleaseVersion || null
  const latestVersion = release?.tagName ?? null
  const updateAvailable = isReleaseNewer(currentVersion, latestVersion)
  return {
    image: 'desktop-release',
    tag: currentVersion || 'unknown',
    releaseVersion: currentVersion,
    localDigest: config.buildSha || null,
    localDigestShort: config.buildSha ? config.buildSha.slice(0, 12) : null,
    remoteDigest: null,
    remoteDigestShort: null,
    updateAvailable,
    localPresent: true,
    checkError: release ? null : '无法读取最新 GitHub Release',
  }
}

function buildDockerImageUpdateInfo(config: ServerConfig, envReleaseVersion: string | null, release: GitHubReleaseSummary | null) {
  const targetImage = release?.tagName
    ? resolveTargetImageRef(release.tagName, config.panelImage)
    : config.panelImage
  return buildImageUpdateInfo(config.panelImage, envReleaseVersion, targetImage)
}

export async function refreshPanelUpdateStatus(): Promise<PanelUpdateStatus> {
  if (checkInFlight) return checkInFlight

  checkInFlight = (async () => {
    const config = loadServerConfig()
    const applySupport = resolveApplySupport(config)
    const envReleaseVersion = resolveReleaseVersionFromEnv()
    const release = await fetchLatestGitHubRelease(config.githubRepo)
    const image = config.runtimeMode === 'native'
      ? buildNativeImageUpdateInfo(config, envReleaseVersion, release)
      : config.runtimeMode === 'embedded'
        ? buildEmbeddedImageUpdateInfo(config, envReleaseVersion, release)
        : config.runtimeMode === 'desktop'
          ? buildDesktopImageUpdateInfo(config, envReleaseVersion, release)
          : await buildDockerImageUpdateInfo(config, envReleaseVersion, release)

    const nextStatus: PanelUpdateStatus = {
      runtimeMode: config.runtimeMode,
      image,
      release,
      lastCheckedAt: new Date().toISOString(),
      checking: false,
      ...buildRuntimeFields(),
      ...buildApplyFields(applySupport, release?.tagName),
      updateKind: resolveUpdateKind({
        runtimeMode: config.runtimeMode,
        updateAvailable: image.updateAvailable,
        currentVersion: image.releaseVersion,
        latestVersion: release?.tagName ?? null,
      }),
      checkError: image.checkError,
    }
    cachedStatus = nextStatus
    return nextStatus
  })().finally(() => {
    checkInFlight = null
  })

  if (cachedStatus) {
    cachedStatus = { ...cachedStatus, checking: true, ...buildRuntimeFields() }
  }
  return checkInFlight
}

function watchUpdaterContainer(containerId: string): void {
  const container = resolveDocker().getContainer(containerId)
  container.wait()
    .then(async (result: unknown) => {
      const code = (result as { StatusCode?: number } | null)?.StatusCode ?? 0
      if (code !== 0 && runtime.phase === 'recreating') {
        let detail = ''
        try {
          const raw = await container.logs({ stdout: true, stderr: true, tail: 20 })
          detail = (Buffer.isBuffer(raw) ? stripDockerLogFrame(raw) : String(raw)).trim().slice(-2000)
        }
        catch {
          // 忽略日志不可读
        }
        updateRuntime({
          phase: 'failed',
          message: null,
          error: `重建面板失败（updater 退出码 ${code}）。${detail ? `\n${detail}` : '请查看 bubblesharkpanel-updater 容器日志。'}`,
        })
      }
      if (code === 0) {
        await container.remove()
      }
    })
    .catch(() => {
      // 面板正在重启或容器已被清理导致连接中断。
    })
}

export async function applyPanelUpdate(action: PanelUpdateAction = 'auto'): Promise<PanelUpdateApplyResult> {
  if (isUpdating()) throw new Error('更新正在进行中，请稍后再试')

  const status = cachedStatus ?? await refreshPanelUpdateStatus()
  const config = loadServerConfig()
  const applySupport = resolveApplySupport(config)
  if (config.runtimeMode === 'embedded') {
    throw new Error(applySupport.hint || '单容器（NAS）模式不支持面板内自更新，请在 NAS Docker 管理界面升级镜像。')
  }
  if (config.runtimeMode === 'desktop') {
    throw new Error(applySupport.hint || '桌面端更新由应用内自动更新管理，请点击桌面更新按钮检查安装包。')
  }
  if (config.runtimeMode === 'native' && !applySupport.nativeSupported) {
    throw new Error(applySupport.hint || NATIVE_UPDATE_INSTALLER_HINT)
  }
  const rawReleaseTag = status.release?.tagName?.trim() || null
  const releaseTag = rawReleaseTag
    ? normalizeReleaseTag(
        rawReleaseTag,
        config.runtimeMode === 'native'
          ? (config.releaseVersion || 'unknown')
          : parseImageRef(config.panelImage).tag,
      )
    : null

  if (runtime.phase === 'downloaded' && runtime.targetImageReady && runtime.targetImage) {
    if (action === 'download') {
      return { status: 'ready', message: '更新内容已在服务器上，点击「立即安装」即可完成更新。' }
    }
    return startPanelUpdateInstall({ applySupport, targetImage: runtime.targetImage, releaseTag })
  }

  if (!status.image.updateAvailable) {
    return { status: 'completed', message: '当前已是最新版本' }
  }

  if (config.runtimeMode === 'native' && !releaseTag) {
    throw new Error('未能读取最新 Release 信息，无法确定要安装的版本。请点击「检查更新」后重试。')
  }

  const targetImage = config.runtimeMode === 'native'
    ? (releaseTag as string)
    : resolveTargetImageRef(releaseTag, config.panelImage)

  ensureUpdateWatchdog()
  runtime = {
    ...createIdleRuntime(),
    phase: 'preparing',
    message: config.runtimeMode === 'native' ? '正在准备更新包…' : '正在检查本地镜像…',
    startedAt: Date.now(),
    targetImage,
  }
  syncRuntimeToCachedStatus()

  void runPanelUpdate({ mode: action, applySupport, targetImage, releaseTag })

  return {
    status: 'updating',
    message: action === 'download'
      ? '正在下载更新镜像，页面会显示下载进度。'
      : '更新已开始，页面会自动显示进度。',
  }
}

function startPanelUpdateInstall(input: {
  applySupport: ApplySupport
  targetImage: string
  releaseTag: string | null
}): PanelUpdateApplyResult {
  ensureUpdateWatchdog()
  updateRuntime({
    phase: 'installing',
    message: '正在准备更新容器…',
    error: null,
    startedAt: Date.now(),
    targetImage: input.targetImage,
  })
  void runPanelUpdate({ mode: 'install', ...input })
  return { status: 'updating', message: '正在安装更新，面板稍后会自动重启。' }
}

async function runPanelUpdate(input: {
  mode: PanelUpdateAction
  applySupport: ApplySupport
  targetImage: string
  releaseTag: string | null
}): Promise<void> {
  if (loadServerConfig().runtimeMode === 'native') {
    if (input.mode !== 'install') {
      const downloaded = await downloadNativeTarget(input)
      if (!downloaded || input.mode === 'download') return
    }
    await installNativeTarget(input)
    return
  }
  if (input.mode !== 'install') {
    const downloaded = await downloadTargetImage(input)
    if (!downloaded || input.mode === 'download') return
  }
  await installPanelUpdate(input)
}

async function downloadNativeTarget(input: {
  applySupport: ApplySupport
  targetImage: string
  releaseTag: string | null
}): Promise<boolean> {
  try {
    const config = loadServerConfig()
    const support = resolveNativeUpdateSupport(config)
    if (!input.applySupport.nativeSupported || !support.supported) {
      updateRuntime({ phase: 'failed', message: null, error: input.applySupport.hint || NATIVE_UPDATE_INSTALLER_HINT })
      return false
    }
    const tag = input.releaseTag
    if (!tag) {
      updateRuntime({ phase: 'failed', message: null, error: '未能读取最新 Release 信息，无法拼出更新包地址。请点击「检查更新」后重试。' })
      return false
    }
    if (resolvePrefetchedArchive(support.dir, tag)) {
      updateRuntime({ phase: 'downloaded', targetImage: tag, targetImageReady: true, message: '更新包已在服务器上，可直接安装。' })
      return true
    }

    updateRuntime({ phase: 'downloading', message: '正在下载更新包，请勿关闭面板', downloadBytes: 0, downloadTotalBytes: null })
    const report = createProgressReporter()
    const result = await downloadNativeReleaseArchive({
      dir: support.dir,
      githubRepo: config.githubRepo,
      releaseTag: tag,
      githubProxy: config.githubProxy,
      onProgress: progress => report(progress.downloadedBytes, progress.totalBytes),
    })
    if (!result.ok) throw new Error(result.error)
    cleanupStalePrefetchedArchives(support.dir, tag)
    updateRuntime({ phase: 'downloaded', targetImage: tag, targetImageReady: true, message: '更新包已下载完成，点击「立即安装」完成更新。' })
    return true
  }
  catch (error) {
    updateRuntime({ phase: 'failed', message: null, error: error instanceof Error ? error.message : String(error) })
    return false
  }
}

async function installNativeTarget(input: {
  applySupport: ApplySupport
  targetImage: string
  releaseTag: string | null
}): Promise<void> {
  try {
    const config = loadServerConfig()
    const support = resolveNativeUpdateSupport(config)
    if (!input.applySupport.nativeSupported || !support.supported) {
      updateRuntime({ phase: 'failed', message: null, error: input.applySupport.hint || NATIVE_UPDATE_INSTALLER_HINT })
      return
    }
    const tag = input.releaseTag
    if (!tag) {
      updateRuntime({ phase: 'failed', message: null, error: '缺失目标版本，无法发起安装。请点击「检查更新」后重试。' })
      return
    }
    if (!resolvePrefetchedArchive(support.dir, tag)) {
      updateRuntime({ phase: 'failed', message: null, error: '更新包尚未下载完成，请先点击「下载更新」。' })
      return
    }

    updateRuntime({
      phase: 'recreating',
      targetImage: tag,
      targetImageReady: true,
      startedAt: Date.now(),
      message: `正在安装 ${tag} 并重启面板，约 1-3 分钟后自动重连`,
    })
    writeNativeUpdateRequest(support.dir, tag)
    watchNativeUpdateState(support.dir, tag)
  }
  catch (error) {
    updateRuntime({ phase: 'failed', message: null, error: error instanceof Error ? error.message : String(error) })
  }
}

function watchNativeUpdateState(dir: string, tag: string): void {
  const deadline = Date.now() + NATIVE_INSTALL_WATCH_MS
  const timer = setInterval(() => {
    const state = readNativeUpdateState(dir)
    if (state?.phase === 'done') {
      clearInterval(timer)
      runtime = createIdleRuntime()
      syncRuntimeToCachedStatus()
      return
    }
    if (state?.phase === 'failed') {
      clearInterval(timer)
      updateRuntime({ phase: 'failed', message: null, error: state.message || `更新到 ${tag} 失败，详情见服务器上的更新日志。` })
      return
    }
    if (Date.now() > deadline) {
      clearInterval(timer)
      updateRuntime({
        phase: 'failed',
        message: null,
        error: `等待更新结果超过 ${Math.round(NATIVE_INSTALL_WATCH_MS / 60_000)} 分钟。请到服务器上查看更新日志与面板服务状态。`,
      })
    }
  }, NATIVE_INSTALL_POLL_MS)
  timer.unref()
}

async function resolvePanelUpdateSource(): Promise<'auto' | 'offline' | 'pull'> {
  let dbValue: string | undefined
  try {
    dbValue = (await getSystemPanelSettings())?.updateSource
  }
  catch {
    // 读设置失败就退回环境变量
  }
  return pickPanelUpdateSource(dbValue, loadServerConfig().panelUpdateSource)
}

async function downloadTargetImage(input: {
  applySupport: ApplySupport
  targetImage: string
  releaseTag: string | null
}): Promise<boolean> {
  try {
    if (!input.applySupport.imageSupported) {
      updateRuntime({
        phase: 'failed',
        message: null,
        error: `${input.applySupport.hint || '当前部署方式不支持面板内重建。'}请使用下方手动命令，或重跑安装脚本后重试。`,
      })
      return false
    }

    const docker = resolveDocker()
    if (await isImagePresentByRef(docker, input.targetImage)) {
      updateRuntime({ phase: 'downloaded', targetImageReady: true, message: '检测到本地已有目标镜像，可直接安装。' })
      return true
    }

    const source = await resolvePanelUpdateSource()
    let offlineError: string | null = null
    if (source !== 'pull') {
      if (!input.releaseTag) {
        if (source === 'offline') {
          updateRuntime({
            phase: 'failed',
            message: null,
            error: '未能读取最新 Release 信息，无法拼出离线镜像包地址。请点击「检查更新」后重试，或把「更新下载源」改为自动 / 仅镜像仓库。',
          })
          return false
        }
      }
      else {
        const report = createProgressReporter()
        const offline = await downloadTargetImageFromRelease({
          docker,
          releaseTag: input.releaseTag,
          targetImage: input.targetImage,
          onStartDownload: () => updateRuntime({
            phase: 'downloading',
            message: '正在下载离线更新包（GitHub Release）',
            downloadBytes: 0,
            downloadTotalBytes: null,
          }),
          onMessage: message => updateRuntime({ message }),
          onProgress: report,
        })
        if (offline.ok) {
          updateRuntime({ phase: 'downloaded', targetImageReady: true, message: '镜像已下载完成，点击「立即安装」完成更新。' })
          return true
        }
        offlineError = offline.error
        if (source === 'offline') {
          updateRuntime({ phase: 'failed', message: null, error: offlineError })
          return false
        }
      }
    }

    updateRuntime({
      phase: 'downloading',
      message: offlineError ? '离线镜像包不可用，改用镜像仓库拉取' : '正在下载更新镜像，请勿关闭面板',
      downloadBytes: 0,
      downloadTotalBytes: null,
    })

    const progress = createPullProgressAggregator()
    const report = createProgressReporter()
    const result = await pullImageWithCandidates(
      docker,
      buildImageCandidates(input.targetImage, resolveImageMirrorsRaw()),
      input.targetImage,
      {
        maxAttempts: TARGET_PULL_MAX_ATTEMPTS,
        retryBaseMs: TARGET_PULL_RETRY_BASE_MS,
        sleep,
        onProgress: (event) => {
          progress.handle(event)
          const snapshot = progress.snapshot()
          report(snapshot.downloadedBytes, snapshot.totalBytes)
        },
      },
    )
    if (!result.ok) {
      throw new Error([
        offlineError ? `离线镜像包下载失败：${offlineError}` : null,
        buildPullFailureMessage(result, input.targetImage, input.releaseTag),
      ].filter(Boolean).join('\n'))
    }

    updateRuntime({ phase: 'downloaded', targetImageReady: true, message: '镜像已下载完成，点击「立即安装」完成更新。' })
    return true
  }
  catch (error) {
    updateRuntime({ phase: 'failed', message: null, error: error instanceof Error ? error.message : String(error) })
    return false
  }
}

async function installPanelUpdate(input: {
  applySupport: ApplySupport
  targetImage: string
  releaseTag: string | null
}): Promise<void> {
  try {
    if (!input.applySupport.imageSupported || !input.applySupport.stackPaths) {
      updateRuntime({
        phase: 'failed',
        message: null,
        error: `镜像已就绪，但${input.applySupport.hint || '当前部署方式不支持面板内重建。'}请使用下方手动命令，或重跑安装脚本后重试。`,
      })
      return
    }

    const docker = resolveDocker()
    if (!runtime.targetImageReady && !(await isImagePresentByRef(docker, input.targetImage))) {
      updateRuntime({ phase: 'failed', message: null, error: '更新镜像尚未下载完成，请先点击「下载更新」。' })
      return
    }

    updateRuntime({ phase: 'installing', targetImageReady: true, startedAt: Date.now(), message: '正在准备更新容器…' })

    const config = loadServerConfig()
    const resolution = await resolveUpdaterImage(
      buildUpdaterImageCandidates({
        configuredUpdaterImage: config.panelUpdaterImage,
        targetImage: input.targetImage,
        panelImage: config.panelImage,
      }),
      {
        isPresent: image => isImagePresentByRef(docker, image),
        probe: image => probeUpdaterImage(docker, image),
        pull: async (image) => {
          const result = await pullImageWithCandidates(
            docker,
            buildImageCandidates(image, resolveImageMirrorsRaw()),
            image,
            { maxAttempts: TARGET_PULL_MAX_ATTEMPTS, retryBaseMs: TARGET_PULL_RETRY_BASE_MS, sleep },
          )
          return result.ok ? { ok: true as const } : result
        },
      },
    )
    if (!resolution.image) {
      updateRuntime({ phase: 'failed', message: null, error: buildUpdaterImageFailureMessage(resolution, input.releaseTag) })
      return
    }
    updateRuntime({ phase: 'recreating', message: `正在重建面板（更新容器：${resolution.image}），约 30 秒后自动重连` })
    const containerId = await startPanelComposeUpdater({ ...input, updaterImage: resolution.image })
    watchUpdaterContainer(containerId)
  }
  catch (error) {
    updateRuntime({ phase: 'failed', message: null, error: error instanceof Error ? error.message : String(error) })
  }
}

export function isPanelUpdateInProgress(): boolean {
  return isUpdating()
}

async function resolveCheckIntervalMs(): Promise<number> {
  const settings = await getSystemPanelSettings()
  const hours = settings?.updateCheckIntervalHours ?? getDefaultPanelSettings().updateCheckIntervalHours
  const normalizedHours = Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_CHECK_INTERVAL_HOURS
  return normalizedHours * 60 * 60 * 1000
}

async function scheduleNextCheck(app: FastifyInstance) {
  if (schedulerTimer) clearTimeout(schedulerTimer)
  const intervalMs = await resolveCheckIntervalMs()
  schedulerTimer = setTimeout(async () => {
    try {
      const settings = await getSystemPanelSettings()
      const autoUpdate = settings?.autoUpdate ?? getDefaultPanelSettings().autoUpdate
      if (autoUpdate) await refreshPanelUpdateStatus()
    }
    catch (error) {
      app.log.warn({ error }, 'Hub 镜像定时检查失败')
    }
    finally {
      void scheduleNextCheck(app)
    }
  }, intervalMs)
}

export function schedulePanelUpdateChecks(app: FastifyInstance) {
  if (readBrandEnv('BSP_UNIT_TEST') === '1') return
  if (schedulerStarted) return
  schedulerStarted = true

  setTimeout(async () => {
    try {
      const settings = await getSystemPanelSettings()
      const autoUpdate = settings?.autoUpdate ?? getDefaultPanelSettings().autoUpdate
      if (autoUpdate) await refreshPanelUpdateStatus()
    }
    catch (error) {
      app.log.warn({ error }, 'Hub 镜像首次检查失败')
    }
    finally {
      void scheduleNextCheck(app)
    }
  }, 30_000)
}
