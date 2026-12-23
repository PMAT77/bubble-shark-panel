export type MarkdownTableAlign = 'left' | 'center' | 'right'

export type MarkdownInlineToken =
  | { type: 'text'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'italic'; text: string }
  | { type: 'strike'; text: string }
  | { type: 'code'; text: string }
  | { type: 'link'; text: string; url: string }

export type MarkdownBlockNode =
  | { type: 'heading'; level: number; tokens: MarkdownInlineToken[] }
  | { type: 'paragraph'; tokens: MarkdownInlineToken[] }
  | { type: 'list'; ordered: boolean; items: MarkdownInlineToken[][] }
  | { type: 'quote'; tokens: MarkdownInlineToken[] }
  | { type: 'hr' }
  | {
    type: 'table'
    headers: MarkdownInlineToken[][]
    alignments: MarkdownTableAlign[]
    rows: MarkdownInlineToken[][][]
  }
  | { type: 'code'; lang: string; code: string }

const HEADING_RE = /^(#{1,6})\s+(.+)$/
const FENCE_RE = /^```([\w-]*)\s*$/
const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/
const UNORDERED_LIST_RE = /^\s*[-*+]\s+/
const ORDERED_LIST_RE = /^\s*\d+\.\s+/
const QUOTE_RE = /^\s*>\s?/
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/

/** 仅放行 http / https 外链，防止日志或模型输出注入危险协议 */
function isSafeHttpUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!/^https?:\/\//i.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  }
  catch {
    return false
  }
}

/** 切分 Markdown 表格行，支持 \| 转义还原 */
function splitTableRow(line: string): string[] {
  let content = line.trim()
  if (content.startsWith('|')) content = content.slice(1)
  if (content.endsWith('|') && !content.endsWith('\\|')) {
    content = content.slice(0, -1)
  }

  const cells: string[] = []
  let current = ''
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i]
    const next = content[i + 1]
    if (ch === '\\' && next === '|') {
      current += '|'
      i += 1
      continue
    }
    if (ch === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current.trim())
  return cells
}

function parseTableAlignments(sepCells: string[]): MarkdownTableAlign[] {
  return sepCells.map((cell) => {
    const trimmed = cell.trim()
    const left = trimmed.startsWith(':')
    const right = trimmed.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    return 'left'
  })
}

function isTableStart(lines: string[], index: number): boolean {
  const headerLine = lines[index]
  const sepLine = lines[index + 1]
  if (!headerLine || !sepLine) return false
  if (!headerLine.includes('|')) return false
  if (!TABLE_SEP_RE.test(sepLine)) return false
  const headerCells = splitTableRow(headerLine)
  const sepCells = splitTableRow(sepLine)
  return headerCells.length >= 1 && headerCells.length === sepCells.length
}

/** 零 v-html 行内解析：支持行内代码、链接、粗体、删除线与星号斜体 */
export function parseMarkdownInline(raw: string): MarkdownInlineToken[] {
  const tokens: MarkdownInlineToken[] = []
  const pattern = /(`[^`]+`|\[[^\]\n]+\]\([^)\s]+\)|\*\*[^*\n]+\*\*|~~[^~\n]+~~|(?<!\*)\*[^*\n]+\*(?!\*))/g
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = pattern.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', text: raw.slice(lastIndex, match.index) })
    }
    const hit = match[0]
    if (hit.startsWith('`') && hit.endsWith('`')) {
      tokens.push({ type: 'code', text: hit.slice(1, -1) })
    }
    else if (hit.startsWith('**') && hit.endsWith('**')) {
      tokens.push({ type: 'bold', text: hit.slice(2, -2) })
    }
    else if (hit.startsWith('~~') && hit.endsWith('~~')) {
      tokens.push({ type: 'strike', text: hit.slice(2, -2) })
    }
    else if (hit.startsWith('*') && hit.endsWith('*')) {
      tokens.push({ type: 'italic', text: hit.slice(1, -1) })
    }
    else if (hit.startsWith('[')) {
      const linkMatch = hit.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/)
      if (linkMatch && isSafeHttpUrl(linkMatch[2]!)) {
        tokens.push({ type: 'link', text: linkMatch[1]!, url: linkMatch[2]!.trim() })
      }
      else {
        tokens.push({ type: 'text', text: hit })
      }
    }
    else {
      tokens.push({ type: 'text', text: hit })
    }
    lastIndex = match.index + hit.length
  }

  if (lastIndex < raw.length) {
    tokens.push({ type: 'text', text: raw.slice(lastIndex) })
  }
  return tokens
}

function isBlockBoundary(lines: string[], index: number): boolean {
  const line = lines[index] ?? ''
  return FENCE_RE.test(line)
    || HEADING_RE.test(line)
    || HR_RE.test(line)
    || UNORDERED_LIST_RE.test(line)
    || ORDERED_LIST_RE.test(line)
    || QUOTE_RE.test(line)
    || isTableStart(lines, index)
}

/** 零 v-html 安全轻量 Markdown 块级解析器，支持 GFM 表格与常规排版 */
export function parseMarkdownBlocks(content: string): MarkdownBlockNode[] {
  const lines = (content || '').replace(/\r\n/g, '\n').split('\n')
  const nodes: MarkdownBlockNode[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i] ?? ''
    if (!line.trim()) {
      i += 1
      continue
    }

    const fence = line.match(FENCE_RE)
    if (fence) {
      const lang = fence[1] ?? ''
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !(lines[i] ?? '').match(/^```\s*$/)) {
        codeLines.push(lines[i] ?? '')
        i += 1
      }
      i += 1
      nodes.push({ type: 'code', lang, code: codeLines.join('\n') })
      continue
    }

    if (isTableStart(lines, i)) {
      const headerCells = splitTableRow(line)
      const sepCells = splitTableRow(lines[i + 1] ?? '')
      const alignments = parseTableAlignments(sepCells)
      const columnCount = headerCells.length
      const headers = headerCells.map(cell => parseMarkdownInline(cell))
      const rows: MarkdownInlineToken[][][] = []
      i += 2

      while (i < lines.length) {
        const rowLine = lines[i] ?? ''
        if (!rowLine.trim() || !rowLine.includes('|')) break
        if (FENCE_RE.test(rowLine) || HEADING_RE.test(rowLine) || HR_RE.test(rowLine)) break
        const rawCells = splitTableRow(rowLine)
        const normalized: MarkdownInlineToken[][] = []
        for (let col = 0; col < columnCount; col += 1) {
          normalized.push(parseMarkdownInline(rawCells[col] ?? ''))
        }
        rows.push(normalized)
        i += 1
      }

      nodes.push({ type: 'table', headers, alignments, rows })
      continue
    }

    const heading = line.match(HEADING_RE)
    if (heading) {
      nodes.push({
        type: 'heading',
        level: heading[1]!.length,
        tokens: parseMarkdownInline(heading[2]!.trim()),
      })
      i += 1
      continue
    }

    if (HR_RE.test(line)) {
      nodes.push({ type: 'hr' })
      i += 1
      continue
    }

    if (UNORDERED_LIST_RE.test(line)) {
      const items: MarkdownInlineToken[][] = []
      while (i < lines.length && UNORDERED_LIST_RE.test(lines[i] ?? '')) {
        items.push(parseMarkdownInline((lines[i] ?? '').replace(UNORDERED_LIST_RE, '')))
        i += 1
      }
      nodes.push({ type: 'list', ordered: false, items })
      continue
    }

    if (ORDERED_LIST_RE.test(line)) {
      const items: MarkdownInlineToken[][] = []
      while (i < lines.length && ORDERED_LIST_RE.test(lines[i] ?? '')) {
        items.push(parseMarkdownInline((lines[i] ?? '').replace(ORDERED_LIST_RE, '')))
        i += 1
      }
      nodes.push({ type: 'list', ordered: true, items })
      continue
    }

    if (QUOTE_RE.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length && QUOTE_RE.test(lines[i] ?? '')) {
        quoteLines.push((lines[i] ?? '').replace(QUOTE_RE, ''))
        i += 1
      }
      nodes.push({ type: 'quote', tokens: parseMarkdownInline(quoteLines.join(' ')) })
      continue
    }

    const paraLines: string[] = [line]
    i += 1
    while (
      i < lines.length
      && (lines[i] ?? '').trim()
      && !isBlockBoundary(lines, i)
    ) {
      paraLines.push(lines[i] ?? '')
      i += 1
    }
    nodes.push({ type: 'paragraph', tokens: parseMarkdownInline(paraLines.join('\n')) })
  }

  return nodes
}
