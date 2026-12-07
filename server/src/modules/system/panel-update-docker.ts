import fs from 'node:fs'
import path from 'node:path'
import type DockerClient from 'dockerode'
import {
  buildImageCandidates,
  isImagePresentByRef,
  pullImageWithCandidates,
  tagImageAlias,
} from '../../infra/container/image-candidates'
import { normalizeDigest, parseImageRef, shortDigest } from '../../infra/container/image-ref'
import { fetchRemoteImageIdentity } from '../../infra/container/registry-manifest'
import { createDockerClient } from '../../infra/docker-connect'
import { loadServerConfig } from '../../shared/config'
import type { PanelPortEnvKey } from './panel-port-deploy'
import { buildPanelPortWriteScript } from './panel-port-deploy'
import {
  buildOfflineArchiveName,
  buildOfflineArchiveUrls,
  downloadOfflineImageArchive,
  formatBytes,
  listImageRepoTags,
  loadOfflineImageArchive,
} from './panel-update-offline'
import type { ApplySupport, HubImageUpdateInfo, StackPaths } from './panel-update-planner'
import {
  buildUpdaterImageCandidates,
  buildUpdaterShellCommand,
  isImageOutdated,
  normalizeErrorMessages,
  resolveUpdaterImage,
} from './panel-update-planner'

export const UPDATER_CONTAINER_NAME = 'bubblesharkpanel-updater'
const PORT_SYNC_CONTAINER_NAME = 'bubblesharkpanel-port-sync'
export const TARGET_PULL_MAX_ATTEMPTS = 3
export const TARGET_PULL_RETRY_BASE_MS = 2_000

const updaterImageProbeCache = new Map<string, boolean>()

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function resolveDocker() {
  return createDockerClient()
}

export function resolveImageMirrorsRaw(): string | null {
  const { imageMirrors } = loadServerConfig()
  return imageMirrors.length > 0 ? imageMirrors.join(',') : null
}

/** 离线镜像包落盘目录：与数据库同卷（容器内 /app/data），宿主机上也看得见 */
export function resolveOfflineArchiveDir(): string {
  return path.join(path.dirname(loadServerConfig().dbPath), 'panel-update')
}

export async function inspectLocalImageDigest(image: string): Promise<{
  digests: string[]
  layers: string[]
  present: boolean
  releaseVersion: string | null
}> {
  try {
    const info = await resolveDocker().getImage(image).inspect() as {
      Id?: string
      RepoDigests?: string[]
      RootFS?: { Layers?: string[] }
      Config?: { Labels?: Record<string, string> }
    }
    const digests = [...new Set(
      [...(info.RepoDigests ?? []), info.Id]
        .map(item => normalizeDigest(item))
        .filter((digest): digest is string => Boolean(digest)),
    )]
    const layers = (info.RootFS?.Layers ?? [])
      .map(layer => normalizeDigest(layer))
      .filter((layer): layer is string => Boolean(layer))
    const labelVersion = info.Config?.Labels?.['org.opencontainers.image.version']
    return {
      digests,
      layers,
      present: true,
      releaseVersion: labelVersion?.trim() || null,
    }
  }
  catch {
    return {
      digests: [],
      layers: [],
      present: false,
      releaseVersion: null,
    }
  }
}

export async function buildImageUpdateInfo(
  image: string,
  fallbackReleaseVersion: string | null,
  remoteImageOverride?: string,
): Promise<HubImageUpdateInfo> {
  const parsed = parseImageRef(image)
  let localDigests: string[] = []
  let localLayers: string[] = []
  let remoteDigests: string[] = []
  let remoteLayers: string[] = []
  let remotePrimary: string | null = null
  let localPresent = false
  let releaseVersion = fallbackReleaseVersion
  let checkError: string | null = null

  try {
    const local = await inspectLocalImageDigest(image)
    localDigests = local.digests
    localLayers = local.layers
    localPresent = local.present
    releaseVersion = local.releaseVersion || releaseVersion
  }
  catch (error) {
    checkError = normalizeErrorMessages([
      checkError,
      error instanceof Error ? error.message : String(error),
    ])
  }

  try {
    const remote = await fetchRemoteImageIdentity(remoteImageOverride || image)
    remotePrimary = remote.primary
    remoteLayers = remote.layers
    remoteDigests = [...new Set(
      [remote.primary, ...remote.aliases]
        .filter((digest): digest is string => Boolean(digest)),
    )]
  }
  catch (error) {
    checkError = normalizeErrorMessages([
      checkError,
      error instanceof Error ? error.message : String(error),
    ])
  }

  const localDigest = localDigests[0] ?? null
  return {
    image,
    tag: parsed.tag,
    releaseVersion,
    localDigest,
    localDigestShort: shortDigest(localDigest),
    remoteDigest: remotePrimary,
    remoteDigestShort: shortDigest(remotePrimary),
    updateAvailable: isImageOutdated({
      local: { digests: localDigests, layers: localLayers },
      remote: { digests: remoteDigests, layers: remoteLayers },
    }),
    localPresent,
    checkError,
  }
}

export async function probeUpdaterImage(docker: DockerClient, image: string): Promise<boolean> {
  const cached = updaterImageProbeCache.get(image)
  if (cached !== undefined) {
    return cached
  }
  let container: DockerClient.Container | null = null
  let usable = false
  try {
    container = await docker.createContainer({
      Image: image,
      Entrypoint: ['sh'],
      Cmd: ['-c', 'docker compose version >/dev/null 2>&1'],
    })
    await container.start()
    const result = await container.wait() as { StatusCode?: number } | undefined
    usable = (result?.StatusCode ?? 1) === 0
  }
  catch {
    usable = false
  }
  finally {
    try {
      await container?.remove({ force: true })
    }
    catch {
      // 探针容器已自行退出/被清理
    }
  }
  updaterImageProbeCache.set(image, usable)
  return usable
}

export async function removeContainerIfExists(docker: DockerClient, name: string): Promise<void> {
  try {
    const container = docker.getContainer(name)
    await container.inspect()
    await container.remove({ force: true })
  }
  catch {
    // 没有残留容器
  }
}

export async function startPanelComposeUpdater(input: {
  applySupport: ApplySupport
  targetImage: string
  releaseTag: string | null
  updaterImage: string
}): Promise<string> {
  const { applySupport } = input
  if (!applySupport.imageSupported || !applySupport.stackPaths) {
    throw new Error(applySupport.hint || '当前环境不支持一键更新面板')
  }

  const docker = resolveDocker()
  await removeContainerIfExists(docker, UPDATER_CONTAINER_NAME)

  const container = await docker.createContainer({
    name: UPDATER_CONTAINER_NAME,
    Image: input.updaterImage,
    Entrypoint: [],
    Cmd: ['sh', '-c', buildUpdaterShellCommand(input.targetImage, input.releaseTag)],
    HostConfig: {
      AutoRemove: false,
      Binds: [
        '/var/run/docker.sock:/var/run/docker.sock',
        `${applySupport.stackPaths.hostDir}:/stack`,
      ],
    },
  })
  await container.start()
  return container.id
}

export async function writePanelPortViaStackContainer(input: {
  stackPaths: StackPaths
  envKey: PanelPortEnvKey
  port: number
}): Promise<{ ok: true } | { ok: false, error: string }> {
  const config = loadServerConfig()
  const docker = resolveDocker()
  await removeContainerIfExists(docker, PORT_SYNC_CONTAINER_NAME)

  const resolution = await resolveUpdaterImage(
    buildUpdaterImageCandidates({
      configuredUpdaterImage: config.panelUpdaterImage,
      targetImage: config.panelImage,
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
    return {
      ok: false,
      error: `没有可用的写入容器：${resolution.failures.join('；') || resolution.tried.join('、')}`,
    }
  }

  try {
    const container = await docker.createContainer({
      name: PORT_SYNC_CONTAINER_NAME,
      Image: resolution.image,
      Entrypoint: [],
      Cmd: ['sh', '-c', buildPanelPortWriteScript(input.envKey, input.port)],
      HostConfig: {
        Binds: [`${input.stackPaths.hostDir}:/stack`],
      },
    })
    await container.start()
    const result = await container.wait() as { StatusCode?: number } | null
    const exitCode = result?.StatusCode ?? 0
    if (exitCode !== 0) {
      let detail = ''
      try {
        const raw = await container.logs({ stdout: true, stderr: true, tail: 5 })
        const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)
        detail = text.trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 300)
      }
      catch {
        detail = ''
      }
      return { ok: false, error: `写入端口失败（退出码 ${exitCode}）${detail ? `：${detail}` : ''}` }
    }
    return { ok: true }
  }
  catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  finally {
    await removeContainerIfExists(docker, PORT_SYNC_CONTAINER_NAME)
  }
}

async function adoptImportedImage(
  docker: DockerClient,
  tagsBefore: Set<string>,
  targetImage: string,
): Promise<void> {
  if (await isImagePresentByRef(docker, targetImage)) {
    return
  }
  try {
    const tagsAfter = await listImageRepoTags(docker)
    const imported = [...tagsAfter].find(tag => !tagsBefore.has(tag) && tag !== targetImage)
    if (imported) {
      await tagImageAlias(docker, imported, targetImage)
    }
  }
  catch {
    // 打不上别名就由调用方回退 registry 拉取
  }
}

export async function downloadTargetImageFromRelease(input: {
  docker: DockerClient
  releaseTag: string
  targetImage: string
  onMessage: (message: string) => void
  onStartDownload: () => void
  onProgress: (downloadedBytes: number, totalBytes: number | null) => void
}): Promise<{ ok: true } | { ok: false, error: string }> {
  const config = loadServerConfig()
  input.onStartDownload()

  const result = await downloadOfflineImageArchive({
    urls: buildOfflineArchiveUrls({
      githubRepo: config.githubRepo,
      releaseTag: input.releaseTag,
      githubProxy: config.githubProxy,
    }),
    destinationDir: resolveOfflineArchiveDir(),
    fileName: buildOfflineArchiveName(input.releaseTag),
    onProgress: progress => input.onProgress(progress.downloadedBytes, progress.totalBytes),
  })

  if (!result.ok) {
    const triedHint = result.tried.length > 0 ? `（已尝试 ${result.tried.length} 个下载来源）` : ''
    const resumeHint = result.partialBytes > 0
      ? `（已保留已下载的 ${formatBytes(result.partialBytes)}，重试会从断点继续）`
      : ''
    return { ok: false, error: `${result.error}${triedHint}${resumeHint}` }
  }

  const tagsBefore = await listImageRepoTags(input.docker).catch(() => null)
  try {
    input.onMessage(result.checksumVerified ? '正在校验并导入镜像，约需 1 分钟…' : '正在导入镜像，约需 1 分钟…')
    await loadOfflineImageArchive(input.docker, result.filePath)
  }
  catch (error) {
    return { ok: false, error: `离线镜像包导入失败：${error instanceof Error ? error.message : String(error)}` }
  }
  finally {
    fs.rmSync(result.filePath, { force: true })
  }

  if (tagsBefore) {
    await adoptImportedImage(input.docker, tagsBefore, input.targetImage)
  }
  if (!(await isImagePresentByRef(input.docker, input.targetImage))) {
    return {
      ok: false,
      error: `离线包已导入，但镜像 ${input.targetImage} 仍不可用，请检查 PANEL_IMAGE 是否与该版本 tag 一致`,
    }
  }
  return { ok: true }
}
