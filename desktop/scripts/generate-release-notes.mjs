import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildEmptyReleaseNoteEntry,
  normalizeReleaseVersion,
  parseChangelogToReleaseNotes,
  summarizeGitCommitsToReleaseNotes,
} from '../../shared/desktop-release-notes.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const desktopRoot = path.resolve(__dirname, '..')
const repoRoot = path.resolve(desktopRoot, '..')
const outputPath = path.join(desktopRoot, 'resources', 'release-notes.json')

const GITHUB_RELEASE_BASE = 'https://github.com/PMAT77/bubble-shark-panel/releases/tag'
const MAX_VERSIONS = 5

function runGit(args) {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  }
  catch {
    return null
  }
}

function readDesktopVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(desktopRoot, 'package.json'), 'utf8'))
  return normalizeReleaseVersion(pkg.version || '0.0.0')
}

function readChangelogEntries() {
  const changelogPath = path.join(repoRoot, 'CHANGELOG.md')
  if (!fs.existsSync(changelogPath)) {
    return []
  }
  try {
    return parseChangelogToReleaseNotes(fs.readFileSync(changelogPath, 'utf8'), MAX_VERSIONS + 3)
  }
  catch {
    return []
  }
}

function hasAnyItems(entry) {
  return Boolean(entry && (entry.added.length > 0 || entry.fixed.length > 0 || entry.improved.length > 0))
}

function buildEntryFromGitRange(range, version, tagForDate = 'HEAD') {
  const logOutput = runGit(['log', range, '--no-merges', '--pretty=format:%s'])
  const dateOutput = runGit(['log', '-1', '--format=%cs', tagForDate])
  if (logOutput === null) {
    return null
  }
  const commits = logOutput.split(/\r?\n/).filter(Boolean)
  const cleanVer = normalizeReleaseVersion(version)
  return summarizeGitCommitsToReleaseNotes(commits, cleanVer, dateOutput || null, {
    releaseUrl: `${GITHUB_RELEASE_BASE}/v${cleanVer}`,
    source: 'git',
  })
}

function buildBundle() {
  const currentVersion = readDesktopVersion()
  const changelogEntries = readChangelogEntries()
  const changelogByVersion = new Map(changelogEntries.map(item => [normalizeReleaseVersion(item.version), item]))

  const tagsRaw = runGit(['tag', '--list', 'v*', '--sort=-v:refname'])
  const tags = tagsRaw ? tagsRaw.split(/\r?\n/).map(t => t.trim()).filter(Boolean) : []

  const versions = []
  const seenVersions = new Set()
  const appendEntry = (entry) => {
    if (!entry) return
    const key = normalizeReleaseVersion(entry.version)
    if (!key || seenVersions.has(key)) return
    seenVersions.add(key)
    versions.push(entry)
  }

  const latestTag = tags[0] ?? null
  const latestTagVersion = latestTag ? normalizeReleaseVersion(latestTag) : null

  if (currentVersion && currentVersion !== latestTagVersion) {
    const range = latestTag ? `${latestTag}..HEAD` : '-n 40 HEAD'
    const fromGit = buildEntryFromGitRange(range, currentVersion, 'HEAD')
    const fromChangelog = changelogByVersion.get(currentVersion)
    if (hasAnyItems(fromGit)) {
      appendEntry(fromGit)
    }
    else if (hasAnyItems(fromChangelog)) {
      appendEntry({
        ...fromChangelog,
        releaseUrl: `${GITHUB_RELEASE_BASE}/v${currentVersion}`,
      })
    }
    else if (fromGit) {
      appendEntry(fromGit)
    }
  }

  for (let i = 0; i < tags.length && versions.length < MAX_VERSIONS; i += 1) {
    const tag = tags[i]
    const ver = normalizeReleaseVersion(tag)
    const prevTag = tags[i + 1]
    const range = prevTag ? `${prevTag}..${tag}` : `${tag}`
    // 对最老的一个 tag 限制条数，避免拉取完整初期仓库提交
    const fromGit = prevTag
      ? buildEntryFromGitRange(range, ver, tag)
      : buildEntryFromGitRange(`-n 30 ${tag}`, ver, tag)
    const fromChangelog = changelogByVersion.get(ver)

    if (hasAnyItems(fromGit)) {
      appendEntry(fromGit)
    }
    else if (hasAnyItems(fromChangelog)) {
      appendEntry({
        ...fromChangelog,
        releaseUrl: `${GITHUB_RELEASE_BASE}/v${ver}`,
      })
    }
    else if (fromChangelog) {
      appendEntry({
        ...fromChangelog,
        releaseUrl: `${GITHUB_RELEASE_BASE}/v${ver}`,
      })
    }
    else if (fromGit) {
      appendEntry(fromGit)
    }
  }

  // 浅克隆无 tag 时从 CHANGELOG.md 补齐
  for (const entry of changelogEntries) {
    if (versions.length >= MAX_VERSIONS) break
    appendEntry({
      ...entry,
      releaseUrl: entry.releaseUrl ?? `${GITHUB_RELEASE_BASE}/v${normalizeReleaseVersion(entry.version)}`,
    })
  }

  if (versions.length === 0) {
    appendEntry(
      buildEmptyReleaseNoteEntry(currentVersion, null, `${GITHUB_RELEASE_BASE}/v${currentVersion}`, 'fallback'),
    )
  }

  return {
    generatedAt: new Date().toISOString(),
    currentVersion,
    versions: versions.slice(0, MAX_VERSIONS),
  }
}

const bundle = buildBundle()
fs.mkdirSync(path.dirname(outputPath), { recursive: true })
fs.writeFileSync(outputPath, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8')
console.log(`[release-notes] generated ${bundle.versions.length} version entries for v${bundle.currentVersion} -> ${path.relative(repoRoot, outputPath)}`)
