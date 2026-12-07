import fs from 'node:fs'
import path from 'node:path'
import { releaseBrandName } from '../../../../shared/release-brand'
import { buildImageRef, formatPullError } from '../../infra/container/image-candidates'
import { parseImageRef } from '../../infra/container/image-ref'
import { isDirectProcessRuntimeMode, loadServerConfig, type RuntimeMode, type ServerConfig } from '../../shared/config'
import { NATIVE_UPDATE_INSTALLER_HINT, resolveNativeUpdateSupport } from './panel-update-native'
import { GITHUB_PROXY_SITES } from './panel-update-offline'

/** 更新语义分类，用于把"同版本号但镜像变了"与"版本更高"区分展示 */
export type UpdateKind = 'none' | 'newer' | 'same-version-changed' | 'unknown'

/**
 * 一键更新的执行阶段。
 * 下载（preparing/downloading）与安装（installing/recreating）是两段：downloaded 表示镜像已就绪、
 * 正等用户点「立即安装」，此时没有任务在跑。failed 是终态，需用户处理后再试。
 */
export type PanelUpdatePhase =
  | 'idle'
  | 'preparing'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'recreating'
  | 'failed'

/** 更新动作：auto 为下载后立即安装（旧前端不带参数时走这里） */
export type PanelUpdateAction = 'auto' | 'download' | 'install'

export interface HubImageUpdateInfo {
  image: string
  tag: string
  releaseVersion: string | null
  localDigest: string | null
  localDigestShort: string | null
  remoteDigest: string | null
  remoteDigestShort: string | null
  updateAvailable: boolean
  localPresent: boolean
  checkError: string | null
}

export interface GitHubReleaseSummary {
  tagName: string
  name: string
  body: string
  publishedAt: string
  htmlUrl: string
}

export interface PanelUpdateStatus {
  runtimeMode: RuntimeMode
  image: HubImageUpdateInfo
  release: GitHubReleaseSummary | null
  lastCheckedAt: string | null
  checking: boolean
  updating: boolean
  applySupported: boolean
  imageApplySupported: boolean
  nativeUpdateSupported: boolean
  applyHint: string | null
  updateKind: UpdateKind
  manualUpdateCommand: string | null
  offlineImageCommand: string | null
  checkError: string | null
  updatePhase: PanelUpdatePhase
  updateMessage: string | null
  updateError: string | null
  targetImage: string | null
  targetImageReady: boolean
  downloadBytes: number | null
  downloadTotalBytes: number | null
}

export const STACK_CONTAINER_MOUNT = '/stack'

export interface StackPaths {
  hostDir: string
  localDir: string
}

export interface ApplySupport {
  imageSupported: boolean
  nativeSupported: boolean
  supported: boolean
  hint: string | null
  stackPaths: StackPaths | null
}

export interface ImageIdentity {
  digests: string[]
  layers: string[]
}

export interface UpdaterImageCandidate {
  ref: string
  canPull: boolean
}

export interface UpdaterImageResolverDeps {
  isPresent: (image: string) => Promise<boolean>
  probe: (image: string) => Promise<boolean>
  pull: (image: string) => Promise<{ ok: true } | { ok: false, error: string, tried: string[] }>
}

export interface UpdaterImageResolution {
  image: string | null
  tried: string[]
  failures: string[]
}

export interface PanelUpdateApplyResult {
  status: 'updating' | 'completed' | 'ready'
  message: string
}

const FALLBACK_UPDATER_IMAGES = ['docker.io/library/docker:27-cli', 'docker.io/library/docker:cli']

export function normalizeErrorMessages(messages: Array<string | null | undefined>): string | null {
  const normalized = messages.flatMap((message) => {
    return String(message ?? '')
      .split(/[；;\n]+/)
      .map(item => item.trim())
      .filter(Boolean)
  })
  if (normalized.length === 0) {
    return null
  }
  return [...new Set(normalized)].join('；')
}

export function hasStackRequiredFiles(baseDir: string, composeFiles: string[]): boolean {
  const envPath = path.join(baseDir, 'panel.env')
  if (!fs.existsSync(envPath)) {
    return false
  }
  return composeFiles.every(file => fs.existsSync(path.join(baseDir, file)))
}

export function resolveStackPaths(
  stackDir: string,
  composeFiles: string[],
  mountPath = STACK_CONTAINER_MOUNT,
): StackPaths | null {
  const hostDir = stackDir.trim()
  if (!hostDir || !path.isAbsolute(hostDir)) {
    return null
  }
  if (hasStackRequiredFiles(hostDir, composeFiles)) {
    return { hostDir, localDir: hostDir }
  }
  if (hasStackRequiredFiles(mountPath, composeFiles)) {
    return { hostDir, localDir: mountPath }
  }
  return null
}

export function normalizeReleaseTag(value: string | null | undefined, fallback: string): string {
  const normalized = value?.trim() ?? ''
  return /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(normalized)
    ? normalized
    : fallback
}

export function isReleaseNewer(current: string | null, latest: string | null): boolean {
  const parse = (value: string | null) => {
    const match = value?.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/)
    if (!match) {
      return null
    }
    return {
      parts: [Number(match[1]), Number(match[2]), Number(match[3])],
      prerelease: match[4] ?? null,
    }
  }
  const left = parse(current)
  const right = parse(latest)
  if (!left || !right) {
    return Boolean(latest && current && latest !== current)
  }
  for (let index = 0; index < left.parts.length; index += 1) {
    if (right.parts[index] !== left.parts[index]) {
      return right.parts[index] > left.parts[index]
    }
  }
  if (left.prerelease && !right.prerelease) {
    return true
  }
  if (!left.prerelease || !right.prerelease) {
    return false
  }
  return right.prerelease.localeCompare(left.prerelease, 'en', { numeric: true }) > 0
}

function parseVersionTriple(value: string | null | undefined): string | null {
  const match = value?.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/)
  if (!match) {
    return null
  }
  return `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}`
}

export function resolveUpdateKind(input: {
  runtimeMode: RuntimeMode
  updateAvailable: boolean
  currentVersion: string | null
  latestVersion: string | null
}): UpdateKind {
  if (!input.updateAvailable) {
    return 'none'
  }
  if (isDirectProcessRuntimeMode(input.runtimeMode)) {
    return 'newer'
  }
  if (!input.latestVersion) {
    return 'unknown'
  }
  const current = parseVersionTriple(input.currentVersion)
  const latest = parseVersionTriple(input.latestVersion)
  if (current && latest && current === latest) {
    return 'same-version-changed'
  }
  if (isReleaseNewer(input.currentVersion, input.latestVersion)) {
    return 'newer'
  }
  return 'unknown'
}

export function buildManualUpdateCommand(stackPaths: StackPaths | null, releaseTag?: string | null): string {
  const config = loadServerConfig()
  if (config.runtimeMode === 'embedded') {
    return [
      '# 在 NAS Compose 项目目录执行，或在 NAS Docker 管理界面拉取新镜像后重建容器：',
      'docker compose -f docker-compose.nas.yml pull && docker compose -f docker-compose.nas.yml up -d',
    ].join('\n')
  }
  if (config.runtimeMode === 'desktop') {
    const repo = config.githubRepo || 'PMAT77/bubble-shark-panel'
    return `# 桌面端由应用内自动更新管理；如需手动下载安装包请前往：\n# https://github.com/${repo}/releases/latest`
  }
  if (config.runtimeMode === 'native') {
    const currentTag = normalizeReleaseTag(config.releaseVersion, 'v0.3.10')
    const targetTag = normalizeReleaseTag(releaseTag, currentTag)
    const directUrl = `https://raw.githubusercontent.com/${config.githubRepo}/${targetTag}/scripts/install.linux.sh`
    const proxy = config.githubProxy?.trim()
    const prefix = (proxy ? [proxy] : GITHUB_PROXY_SITES)[0].replace(/\/+$/, '')
    return [
      `# 下载不通时把下面 URL 换成直连：${directUrl}`,
      `curl -fsSL "${prefix}/${directUrl}" | sudo env BSP_RELEASE_TAG=${targetTag} bash -s -- --mode native`,
    ].join('\n')
  }
  const hostDir = stackPaths?.hostDir || config.stackDir || '/opt/bubblesharkpanel'
  const composeArgs = config.composeFiles.map(file => `-f ${file}`).join(' ')
  return [
    `cd ${hostDir}`,
    `docker compose --env-file panel.env ${composeArgs} pull && docker compose --env-file panel.env ${composeArgs} up -d`,
  ].join(' && ')
}

export function resolveApplySupport(
  config = loadServerConfig(),
  options: { nativePathUnitFile?: string, nativeHelperFile?: string } = {},
): ApplySupport {
  if (config.runtimeMode === 'embedded') {
    return {
      imageSupported: false,
      nativeSupported: false,
      supported: false,
      hint: '单容器（NAS）模式不支持面板内自更新，请在 NAS Docker 管理界面拉取新镜像并重建容器（/data 数据与缓存自动保留）。',
      stackPaths: null,
    }
  }
  if (config.runtimeMode === 'desktop') {
    return {
      imageSupported: false,
      nativeSupported: false,
      supported: false,
      hint: '桌面端更新由应用内自动更新管理，请点击桌面顶部或设置中的更新按钮检查安装包。',
      stackPaths: null,
    }
  }
  if (config.runtimeMode === 'native') {
    const nativeSupport = resolveNativeUpdateSupport(config, {
      pathUnitFile: options.nativePathUnitFile,
      helperFile: options.nativeHelperFile,
    })
    return {
      imageSupported: false,
      nativeSupported: nativeSupport.supported,
      supported: nativeSupport.supported,
      hint: nativeSupport.supported ? null : (nativeSupport.hint ?? NATIVE_UPDATE_INSTALLER_HINT),
      stackPaths: null,
    }
  }
  if (!config.stackDir) {
    return {
      imageSupported: false,
      nativeSupported: false,
      supported: true,
      hint: '缺少更新所需的目录配置，无法一键更新面板。请使用下方手动命令。',
      stackPaths: null,
    }
  }
  if (!path.isAbsolute(config.stackDir)) {
    return {
      imageSupported: false,
      nativeSupported: false,
      supported: true,
      hint: '更新目录必须填绝对路径。',
      stackPaths: null,
    }
  }
  const stackPaths = resolveStackPaths(config.stackDir, config.composeFiles)
  if (!stackPaths) {
    return {
      imageSupported: false,
      nativeSupported: false,
      supported: true,
      hint: '面板无法访问更新所需的目录，请使用下方手动命令。',
      stackPaths: null,
    }
  }
  return {
    imageSupported: true,
    nativeSupported: false,
    supported: true,
    hint: null,
    stackPaths,
  }
}

export function buildApplyFields(applySupport: ApplySupport, releaseTag?: string | null) {
  const config = loadServerConfig()
  return {
    applySupported: applySupport.supported,
    imageApplySupported: applySupport.imageSupported,
    nativeUpdateSupported: applySupport.nativeSupported,
    applyHint: applySupport.hint,
    manualUpdateCommand: buildManualUpdateCommand(applySupport.stackPaths, releaseTag),
    offlineImageCommand: config.runtimeMode === 'native' || config.runtimeMode === 'desktop'
      ? null
      : buildOfflineImageCommand(config.githubRepo, releaseTag ?? null),
  }
}

function hasSameLayers(left: string[], right: string[]): boolean {
  return left.length > 0
    && left.length === right.length
    && left.every((layer, index) => layer === right[index])
}

export function isImageOutdated(input: {
  local: ImageIdentity
  remote: ImageIdentity
}): boolean {
  if (input.remote.digests.length === 0 && input.remote.layers.length === 0) {
    return false
  }
  if (input.local.digests.length === 0 && input.local.layers.length === 0) {
    return true
  }
  if (input.local.digests.some(digest => input.remote.digests.includes(digest))) {
    return false
  }
  return !hasSameLayers(input.local.layers, input.remote.layers)
}

export function resolveTargetImageRef(releaseTag: string | null, panelImage: string): string {
  const parsed = parseImageRef(panelImage)
  const tag = normalizeReleaseTag(releaseTag, parsed.tag)
  return buildImageRef(parsed.registry, parsed.repository, tag)
}

export function buildOfflineImageCommand(githubRepo: string, releaseTag: string | null): string | null {
  const tag = releaseTag?.trim()
  const repo = githubRepo.trim()
  if (!tag || !repo) {
    return null
  }
  const asset = `${releaseBrandName(tag)}-${tag}-docker-image.tar.gz`
  return [
    `wget https://github.com/${repo}/releases/download/${tag}/${asset}`,
    `gunzip -c ${asset} | docker load`,
  ].join('\n')
}

export function buildUpdaterShellCommand(
  targetImage: string,
  releaseTag: string | null,
  config: ServerConfig = loadServerConfig(),
): string {
  const composeArgs = config.composeFiles.map(file => `-f /stack/${file}`).join(' ')
  const resolvedTag = normalizeReleaseTag(releaseTag, parseImageRef(targetImage).tag)
  const pairs = [
    `PANEL_IMAGE=${targetImage}`,
    `BSP_GAME_DST_IMAGE=${targetImage}`,
    `BSP_STEAMCMD_IMAGE=${targetImage}`,
    `BSP_RELEASE_VERSION=${resolvedTag}`,
    `GSH_GAME_DST_IMAGE=${targetImage}`,
    `GSH_STEAMCMD_IMAGE=${targetImage}`,
    `GSH_RELEASE_VERSION=${resolvedTag}`,
  ]
  const quotedPairs = pairs.map(pair => `'${pair}'`).join(' ')
  const panelContainerName = config.panelContainerName.replace(/'/g, "'\\''")
  const rollback = `cp /stack/$backup /stack/panel.env && docker compose -p "$project" --env-file /stack/panel.env ${composeArgs} up -d panel`
  return [
    'set -e',
    'cd /stack',
    `project="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' '${panelContainerName}')"`,
    'case "$project" in',
    '  ""|"<no value>") echo "[bsp] 无法读取现有面板的 Compose 项目名，已停止更新"; exit 1 ;;',
    'esac',
    'backup="panel.env.bak.$(date +%Y%m%d%H%M%S)"',
    'cp panel.env "$backup"',
    'echo "[bsp] panel.env 已备份到 $backup"',
    `for pair in ${quotedPairs}; do`,
    '  key="${pair%%=*}"',
    '  if grep -q "^${key}=" panel.env; then',
    '    sed -i "s|^${key}=.*|${pair}|" panel.env',
    '  else',
    '    echo "${pair}" >> panel.env',
    '  fi',
    'done',
    `if ! docker compose -p "$project" --env-file panel.env ${composeArgs} up -d panel; then`,
    `  echo "[bsp] 重建面板失败，可回滚：${rollback}"`,
    '  exit 1',
    'fi',
    'echo "[bsp] 面板重建完成"',
  ].join('\n')
}

export function buildUpdaterImageCandidates(input: {
  configuredUpdaterImage?: string | null
  targetImage: string
  panelImage: string
}): UpdaterImageCandidate[] {
  const candidates: UpdaterImageCandidate[] = []
  const seen = new Set<string>()
  const push = (ref: string | null | undefined, canPull: boolean) => {
    const normalized = ref?.trim()
    if (!normalized || seen.has(normalized)) {
      return
    }
    seen.add(normalized)
    candidates.push({ ref: normalized, canPull })
  }
  push(input.configuredUpdaterImage, true)
  push(input.targetImage, false)
  push(input.panelImage, false)
  for (const image of FALLBACK_UPDATER_IMAGES) {
    push(image, true)
  }
  return candidates
}

export async function resolveUpdaterImage(
  candidates: UpdaterImageCandidate[],
  deps: UpdaterImageResolverDeps,
): Promise<UpdaterImageResolution> {
  const tried: string[] = []
  const failures: string[] = []
  for (const candidate of candidates) {
    tried.push(candidate.ref)
    if (await deps.isPresent(candidate.ref)) {
      if (await deps.probe(candidate.ref)) {
        return { image: candidate.ref, tried, failures }
      }
      failures.push(`${candidate.ref}：镜像内没有可用的 docker compose`)
      continue
    }
    if (!candidate.canPull) {
      failures.push(`${candidate.ref}：本地不存在`)
      continue
    }
    const pulled = await deps.pull(candidate.ref)
    if (!pulled.ok) {
      failures.push(formatPullError(pulled.error, candidate.ref, pulled.tried))
      continue
    }
    if (await deps.probe(candidate.ref)) {
      return { image: candidate.ref, tried, failures }
    }
    failures.push(`${candidate.ref}：拉取成功但镜像内没有可用的 docker compose`)
  }
  return { image: null, tried, failures }
}

export function buildUpdaterImageFailureMessage(
  resolution: UpdaterImageResolution,
  releaseTag: string | null,
  config: ServerConfig = loadServerConfig(),
): string {
  const manual = buildManualUpdateCommand(resolveApplySupport(config).stackPaths, releaseTag)
  return [
    `无法准备面板更新容器：${resolution.tried.join('、')} 都不可用。`,
    ...resolution.failures,
    '可在服务器终端执行手动更新：',
    manual,
    '更新完成后面板内一键更新会恢复可用（新版本镜像自带 docker CLI 与 compose）。',
  ].join('\n')
}

export function buildPullFailureMessage(
  result: { error: string, tried: string[] },
  targetImage: string,
  releaseTag: string | null,
): string {
  const detail = formatPullError(result.error, targetImage, result.tried)
  const offlineCommand = buildOfflineImageCommand(loadServerConfig().githubRepo, releaseTag)
  if (!offlineCommand) {
    return detail
  }
  return [
    detail,
    '也可以在能访问 GitHub 的机器上下载离线镜像包后导入：',
    offlineCommand,
    '导入后回到本页点击「下载更新」，面板会检测到本地镜像并直接进入安装，不再下载。',
  ].join('\n')
}

export function pickPanelUpdateSource(
  dbValue: string | null | undefined,
  envValue: 'auto' | 'offline' | 'pull',
): 'auto' | 'offline' | 'pull' {
  return dbValue === 'auto' || dbValue === 'offline' || dbValue === 'pull' ? dbValue : envValue
}
