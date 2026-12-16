const IGNORED_TYPES = new Set(['chore', 'ci', 'test', 'tests', 'build', 'style', 'docs', 'lint', 'deps'])
const IGNORED_SCOPES = new Set(['ci', 'test', 'tests', 'build', 'deps', 'lint', 'workflow', 'release', 'changelog', 'repo', 'dev', 'tooling'])

const SCOPE_LABELS = new Map([
  ['desktop', '桌面端'],
  ['electron', '桌面端'],
  ['updater', '客户端更新'],
  ['tray', '系统托盘'],
  ['shell', '桌面窗口'],
  ['mod', 'Mod 管理'],
  ['mods', 'Mod 管理'],
  ['blacklist', 'Mod 黑名单'],
  ['steam', 'Steam 工坊'],
  ['cluster', '房间设置'],
  ['room', '房间设置'],
  ['shard', '世界分片'],
  ['world', '世界管理'],
  ['worlds', '世界管理'],
  ['backup', '备份管理'],
  ['backups', '备份管理'],
  ['import', '存档导入'],
  ['migration', '存档迁移'],
  ['console', '控制台'],
  ['chat', '聊天日志'],
  ['player', '玩家管理'],
  ['players', '玩家管理'],
  ['auth', '账号与安全'],
  ['rbac', '权限控制'],
  ['system', '系统设置'],
  ['notify', '通知渠道'],
  ['schedule', '定时任务'],
  ['ui', '界面交互'],
  ['ux', '交互体验'],
  ['emoji', '饥荒表情'],
  ['font', '字体显示'],
  ['fonts', '字体显示'],
  ['server', '服务端'],
  ['instance', '实例管理'],
  ['instances', '实例管理'],
  ['network', '网络与端口'],
  ['firewall', '防火墙'],
  ['proxy', '网络代理'],
])

const NOISE_SUBJECT_PATTERNS = [
  /^merge\s+/i,
  /^revert\s+"/i,
  /^bump\s+/i,
  /^release\s+v?\d/i,
  /^wip\b/i,
  /^update\s+lockfile/i,
  /^format\s+/i,
]

const SECTION_DEFAULT_TITLE = {
  added: '新增功能',
  fixed: '问题修复',
  improved: '体验优化',
}

export function normalizeReleaseVersion(raw) {
  return String(raw ?? '').trim().replace(/^v/i, '')
}

export function mapReleaseScopeLabel(rawScope) {
  const scope = String(rawScope ?? '').trim()
  if (!scope) {
    return null
  }
  const lower = scope.toLowerCase()
  if (IGNORED_SCOPES.has(lower)) {
    return null
  }
  const direct = SCOPE_LABELS.get(lower)
  if (direct) {
    return direct
  }
  // 已经是中文则保留
  if (/[\u4E00-\u9FFF]/.test(scope)) {
    return scope
  }
  return scope
}

function cleanSubjectText(subject) {
  return String(subject ?? '')
    .trim()
    .replace(/\s*\(#\d+\)\s*$/g, '')
    .replace(/\s*\[skip ci\]\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[。.!！;；]+$/, '')
    .trim()
}

function inferSectionFromText(text) {
  if (/^(修复|解决|修正|阻止|拦截|防止|避免|兜底|fix\b|resolve\b|prevent\b)/i.test(text)) {
    return 'fixed'
  }
  if (/^(新增|支持|增加|添加|上线|实现|接入|提供|add\b|support\b|implement\b|introduce\b)/i.test(text)) {
    return 'added'
  }
  return 'improved'
}

function parseCommitToEntry(rawSubject) {
  const line = cleanSubjectText(rawSubject)
  if (!line || NOISE_SUBJECT_PATTERNS.some(pattern => pattern.test(line))) {
    return null
  }

  const ccMatch = line.match(/^([a-zA-Z]+)(?:\(([^)]+)\))?!?:\s*(.+)$/)
  if (ccMatch) {
    const type = ccMatch[1].toLowerCase()
    const rawScope = ccMatch[2]?.trim() ?? ''
    const subject = cleanSubjectText(ccMatch[3])
    if (!subject) {
      return null
    }
    if (IGNORED_TYPES.has(type)) {
      return null
    }
    if (rawScope && IGNORED_SCOPES.has(rawScope.toLowerCase())) {
      return null
    }
    let section = 'improved'
    if (type === 'feat' || type === 'feature') {
      section = 'added'
    }
    else if (type === 'fix' || type === 'bugfix' || type === 'hotfix') {
      section = 'fixed'
    }
    else if (type === 'perf' || type === 'refactor' || type === 'ui' || type === 'ux') {
      section = 'improved'
    }
    else {
      section = inferSectionFromText(subject)
    }
    return {
      section,
      item: {
        scope: mapReleaseScopeLabel(rawScope),
        text: subject,
      },
    }
  }

  // 非 Conventional Commits 的普通中文/英文提交：过滤泛泛提交，归入合适分组
  if (/^(update|cleanup|refactor internal|lint|format)\b/i.test(line)) {
    return null
  }
  return {
    section: inferSectionFromText(line),
    item: {
      scope: null,
      text: line,
    },
  }
}

function deduplicateItems(items) {
  const seen = new Set()
  const out = []
  for (const item of items) {
    const scope = item.scope?.trim() || null
    const text = cleanSubjectText(item.text)
    if (!text) {
      continue
    }
    const key = `${scope ?? ''}::${text.toLowerCase()}`
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    out.push(scope ? { scope, text } : { text })
  }
  return out
}

function buildVersionSummary({ added, fixed, improved }) {
  const parts = []
  if (added.length > 0) parts.push(`${added.length} 项${SECTION_DEFAULT_TITLE.added}`)
  if (fixed.length > 0) parts.push(`${fixed.length} 项${SECTION_DEFAULT_TITLE.fixed}`)
  if (improved.length > 0) parts.push(`${improved.length} 项${SECTION_DEFAULT_TITLE.improved}`)
  return parts.length > 0 ? `本次包含 ${parts.join('、')}` : '包含日常维护与稳定性优化'
}

export function buildEmptyReleaseNoteEntry(version, date = null, releaseUrl = null, source = 'fallback') {
  return {
    version: normalizeReleaseVersion(version),
    date: date ? String(date).slice(0, 10) : null,
    summary: '包含常规维护与稳定性改进',
    added: [],
    fixed: [],
    improved: [],
    releaseUrl: releaseUrl ?? null,
    source,
  }
}

/**
 * 将一组 Git commit（`subject` / `{ subject }`）整理为简明中文更新日志。
 */
export function summarizeGitCommitsToReleaseNotes(commits, version, date = null, options = {}) {
  const grouped = {
    added: [],
    fixed: [],
    improved: [],
  }

  for (const rawCommit of commits ?? []) {
    const subject = typeof rawCommit === 'string' ? rawCommit : rawCommit?.subject
    const parsed = parseCommitToEntry(subject)
    if (!parsed) {
      continue
    }
    grouped[parsed.section].push(parsed.item)
  }

  const added = deduplicateItems(grouped.added)
  const fixed = deduplicateItems(grouped.fixed)
  const improved = deduplicateItems(grouped.improved)

  return {
    version: normalizeReleaseVersion(version),
    date: date ? String(date).slice(0, 10) : null,
    summary: buildVersionSummary({ added, fixed, improved }),
    added,
    fixed,
    improved,
    releaseUrl: options.releaseUrl ?? null,
    source: options.source ?? 'git',
  }
}

function parseMarkdownBulletItem(rawLine) {
  let content = String(rawLine ?? '')
    .trim()
    .replace(/^[-*•]\s+/, '')
    .trim()
  if (!content) {
    return null
  }
  // 识别 `- **模块名**：正文` 或 `- [模块名] 正文`
  const boldPrefix = content.match(/^\*\*([^*]+)\*\*\s*[:：]\s*(.+)$/)
  if (boldPrefix) {
    const scope = mapReleaseScopeLabel(boldPrefix[1]) ?? boldPrefix[1].trim()
    const text = cleanSubjectText(boldPrefix[2])
    return text ? { scope, text } : null
  }
  const bracketPrefix = content.match(/^\[([^\]]+)\]\s*(.+)$/)
  if (bracketPrefix) {
    const scope = mapReleaseScopeLabel(bracketPrefix[1]) ?? bracketPrefix[1].trim()
    const text = cleanSubjectText(bracketPrefix[2])
    return text ? { scope, text } : null
  }
  content = content.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1')
  const text = cleanSubjectText(content)
  return text ? { text } : null
}

/**
 * 解析 Keep a Changelog 风格的 `CHANGELOG.md` 文本作为浅克隆/无 git 历史的兜底来源。
 */
export function parseChangelogToReleaseNotes(markdown, maxVersions = 6) {
  const lines = String(markdown ?? '').split(/\r?\n/)
  const entries = []
  let current = null
  let currentSection = 'improved'

  const flushCurrent = () => {
    if (!current) {
      return
    }
    const added = deduplicateItems(current.added)
    const fixed = deduplicateItems(current.fixed)
    const improved = deduplicateItems(current.improved)
    entries.push({
      version: current.version,
      date: current.date,
      summary: buildVersionSummary({ added, fixed, improved }),
      added,
      fixed,
      improved,
      releaseUrl: null,
      source: 'changelog',
    })
  }

  for (const line of lines) {
    const versionHeading = line.match(/^##\s+\[([^\]]+)\](?:\s*-\s*(\d{4}-\d{2}-\d{2}))?/)
    if (versionHeading) {
      const rawVer = versionHeading[1].trim()
      if (/^unreleased$/i.test(rawVer)) {
        flushCurrent()
        current = null
        continue
      }
      flushCurrent()
      if (entries.length >= maxVersions) {
        current = null
        break
      }
      current = {
        version: normalizeReleaseVersion(rawVer),
        date: versionHeading[2] ?? null,
        added: [],
        fixed: [],
        improved: [],
      }
      currentSection = 'improved'
      continue
    }

    if (!current) {
      continue
    }

    const sectionHeading = line.match(/^###\s+(.+)$/)
    if (sectionHeading) {
      const label = sectionHeading[1].trim().toLowerCase()
      if (label.includes('added') || label.includes('新增')) {
        currentSection = 'added'
      }
      else if (label.includes('fix') || label.includes('修复')) {
        currentSection = 'fixed'
      }
      else {
        currentSection = 'improved'
      }
      continue
    }

    if (/^\s*[-*•]\s+/.test(line)) {
      const item = parseMarkdownBulletItem(line)
      if (item) {
        current[currentSection].push(item)
      }
    }
  }

  flushCurrent()
  return entries.slice(0, maxVersions)
}

/**
 * 将 GitHub Release 正文或 electron-updater 返回的 releaseNotes 整理为统一分组格式。
 */
export function simplifyGithubReleaseBody(bodyOrNotes, version, publishedAt = null, releaseUrl = null) {
  let rawText = ''
  if (Array.isArray(bodyOrNotes)) {
    rawText = bodyOrNotes
      .map(item => (item && typeof item.note === 'string' ? item.note : ''))
      .filter(Boolean)
      .join('\n')
  }
  else if (typeof bodyOrNotes === 'string') {
    rawText = bodyOrNotes
  }
  if (/<(?:h[1-6]|ul|ol|li|p|div|br)\b[^>]*>/i.test(rawText)) {
    rawText = htmlReleaseNotesToMarkdown(rawText)
  }

  const lines = rawText.split(/\r?\n/)
  const grouped = {
    added: [],
    fixed: [],
    improved: [],
  }
  let explicitSection = null
  let skipNewContributors = false

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      continue
    }
    if (/^##\s+new contributors/i.test(trimmed)) {
      skipNewContributors = true
      continue
    }
    if (/^##\s+/.test(trimmed)) {
      skipNewContributors = false
      const heading = trimmed.replace(/^##\s+/, '').toLowerCase()
      if (heading.includes('what\'s changed') || heading.includes('changes')) {
        explicitSection = null
      }
      else if (heading.includes('added') || heading.includes('新增')) {
        explicitSection = 'added'
      }
      else if (heading.includes('fix') || heading.includes('修复')) {
        explicitSection = 'fixed'
      }
      else if (heading.includes('improv') || heading.includes('优化') || heading.includes('变更')) {
        explicitSection = 'improved'
      }
      continue
    }
    if (/^###\s+/.test(trimmed)) {
      skipNewContributors = false
      const sub = trimmed.replace(/^###\s+/, '').toLowerCase()
      if (sub.includes('added') || sub.includes('新增')) {
        explicitSection = 'added'
      }
      else if (sub.includes('fix') || sub.includes('修复')) {
        explicitSection = 'fixed'
      }
      else {
        explicitSection = 'improved'
      }
      continue
    }
    if (skipNewContributors || /^\*\*full changelog\*\*:/i.test(trimmed)) {
      continue
    }
    if (/^[-*•]\s+/.test(trimmed)) {
      const stripped = trimmed
        .replace(/^[-*•]\s+/, '')
        .replace(/\s+by\s+@[\w-]+\s+in\s+https?:\/\/\S+$/i, '')
        .trim()
      const commitParsed = parseCommitToEntry(stripped)
      if (commitParsed) {
        grouped[explicitSection ?? commitParsed.section].push(commitParsed.item)
      }
      else if (explicitSection) {
        const bullet = parseMarkdownBulletItem(stripped)
        if (bullet) {
          grouped[explicitSection].push(bullet)
        }
      }
    }
  }

  const added = deduplicateItems(grouped.added)
  const fixed = deduplicateItems(grouped.fixed)
  const improved = deduplicateItems(grouped.improved)

  return {
    version: normalizeReleaseVersion(version),
    date: publishedAt ? String(publishedAt).slice(0, 10) : null,
    summary: buildVersionSummary({ added, fixed, improved }),
    added,
    fixed,
    improved,
    releaseUrl: releaseUrl ?? null,
    source: 'github',
  }
}

const HTML_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: '\'',
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  middot: '·',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
}

function decodeHtmlReleaseEntities(text) {
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z][a-z0-9]+));/gi, (entity, decimal, hex, name) => {
    if (decimal || hex) {
      const codePoint = Number.parseInt(decimal ?? hex, decimal ? 10 : 16)
      return codePoint <= 0x10FFFF ? String.fromCodePoint(codePoint) : entity
    }
    return HTML_ENTITIES[name.toLowerCase()] ?? entity
  })
}

// ponytail: 只需覆盖 GitHub releases.atom 的标题、段落与扁平列表；出现嵌套列表再换解析器
function htmlReleaseNotesToMarkdown(html) {
  return decodeHtmlReleaseEntities(
    String(html)
      .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, content) => {
        return `\n${'#'.repeat(Number(level))} ${content.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()}\n`
      })
      .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, content) => {
        return `\n- ${content.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()}\n`
      })
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|ul|ol|h[1-6])>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
}
