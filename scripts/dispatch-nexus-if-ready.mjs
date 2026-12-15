import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const FORMAL_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const SHA_RE = /^[a-f0-9]{40}$/

/**
 * 返回通知官网（bubble-shark-nexus）同步前必须齐备的 6 个跨平台发布资产。
 */
export function getRequiredReleaseAssets(tag) {
  if (!FORMAL_TAG_RE.test(tag)) {
    throw new Error(`Unsupported formal release tag: ${tag}`)
  }
  const plainVersion = tag.slice(1)
  return [
    `bubblesharkpanel-native-${tag}-linux-x64.tar.gz`,
    `bubblesharkpanel-${tag}-docker-image.tar.gz`,
    'docker-compose.nas.yml',
    `BubbleSharkPanel-Setup-${plainVersion}-x64.exe`,
    `BubbleSharkPanel-Portable-${plainVersion}-x64.zip`,
    'SHA256SUMS-windows.txt'
  ]
}

/**
 * 计算当前 GitHub Release 尚未上传齐备的核心资产列表。
 */
export function findMissingReleaseAssets(tag, assetNames) {
  const present = new Set(assetNames)
  return getRequiredReleaseAssets(tag).filter(name => !present.has(name))
}

function githubHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'BubbleSharkPanel-Release-Dispatch',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {})
  }
}

/**
 * 当且仅当正式 Release 的 Linux 与 Windows 全部 6 个核心资产都已就绪时，
 * 向 bubble-shark-nexus 派发 repository_dispatch（panel-release），消除双流水线竞态。
 */
export async function dispatchNexusIfReady(options = {}) {
  const {
    tag = process.env.RELEASE_TAG?.trim() || process.env.GITHUB_REF_NAME?.trim() || '',
    sha = process.env.RELEASE_SHA?.trim() || process.env.GITHUB_SHA?.trim() || '',
    dispatchToken = process.env.NEXUS_DISPATCH_TOKEN?.trim() || '',
    githubToken = process.env.GITHUB_TOKEN?.trim() || dispatchToken,
    panelRepository = process.env.PANEL_REPOSITORY?.trim() || 'PMAT77/bubble-shark-panel',
    nexusRepository = process.env.NEXUS_REPOSITORY?.trim() || 'PMAT77/bubble-shark-nexus',
    fetchImpl = globalThis.fetch,
    log = console.log
  } = options

  if (!FORMAL_TAG_RE.test(tag)) {
    log(`Skipping non-formal release tag: ${tag || '(empty)'}.`)
    return { dispatched: false, reason: 'non-formal-tag' }
  }
  if (!SHA_RE.test(sha)) {
    throw new Error(`Expected full 40-char commit SHA, received: ${sha || '(empty)'}`)
  }

  const releaseUrl = `https://api.github.com/repos/${panelRepository}/releases/tags/${encodeURIComponent(tag)}`
  const releaseResponse = await fetchImpl(releaseUrl, {
    headers: githubHeaders(githubToken),
    signal: AbortSignal.timeout(30000)
  })

  if (releaseResponse.status === 404) {
    log(`Release ${tag} has not been created yet; waiting for the peer workflow.`)
    return { dispatched: false, reason: 'release-not-found' }
  }
  if (!releaseResponse.ok) {
    throw new Error(`GitHub Release query failed (${releaseResponse.status}): ${await releaseResponse.text()}`)
  }

  const metadata = await releaseResponse.json()
  if (metadata.draft || metadata.prerelease) {
    log(`Skipping draft or prerelease ${tag}.`)
    return { dispatched: false, reason: 'draft-or-prerelease' }
  }

  const assetNames = Array.isArray(metadata.assets)
    ? metadata.assets.map(item => item?.name).filter(Boolean)
    : []
  const missing = findMissingReleaseAssets(tag, assetNames)
  if (missing.length > 0) {
    log(`Release ${tag} is waiting for remaining assets before notifying Nexus: ${missing.join(', ')}`)
    return { dispatched: false, reason: 'missing-assets', missing }
  }

  if (!dispatchToken) {
    throw new Error('Set NEXUS_DISPATCH_TOKEN with Contents write access to bubble-shark-nexus.')
  }

  const dispatchUrl = `https://api.github.com/repos/${nexusRepository}/dispatches`
  const dispatchResponse = await fetchImpl(dispatchUrl, {
    method: 'POST',
    headers: {
      ...githubHeaders(dispatchToken),
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      event_type: 'panel-release',
      client_payload: { tag, sha }
    }),
    signal: AbortSignal.timeout(30000)
  })

  if (!dispatchResponse.ok) {
    throw new Error(`Nexus repository_dispatch failed (${dispatchResponse.status}): ${await dispatchResponse.text()}`)
  }

  log(`Dispatched panel-release for ${tag} (${sha.slice(0, 12)}) to ${nexusRepository}.`)
  return { dispatched: true, tag, sha }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await dispatchNexusIfReady()
}
