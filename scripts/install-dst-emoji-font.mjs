/**
 * 饥荒 Emoji 字体替换与校验工具。
 *
 * 使用场景：
 * 当你获得原作者授权的 `Dst Emoji.ttf`（或 `.otf` / `.woff` / `.woff2`）时，
 * 运行本脚本即可零依赖打包为本地字体并自动识别私有区（PUA）Unicode 范围更新 CSS：
 *
 *   node scripts/install-dst-emoji-font.mjs "C:\path\to\Dst Emoji.ttf"
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const TARGET_FONT_DIR = path.join(repoRoot, 'src/assets/fonts')
const TARGET_WOFF_PATH = path.join(TARGET_FONT_DIR, 'dst-emoji.woff')
const TARGET_CSS_PATH = path.join(repoRoot, 'src/assets/styles/dst-emoji.css')

function isPuaCodePoint(cp) {
  return (cp >= 0xE000 && cp <= 0xF8FF)
    || (cp >= 0xF0000 && cp <= 0xFFFFD)
    || (cp >= 0x100000 && cp <= 0x10FFFD)
}

function calcTableChecksum(buf) {
  const padLen = (4 - (buf.length % 4)) % 4
  const padded = padLen === 0 ? buf : Buffer.concat([buf, Buffer.alloc(padLen)])
  let sum = 0
  for (let i = 0; i < padded.length; i += 4) {
    sum = (sum + padded.readUInt32BE(i)) >>> 0
  }
  return sum
}

/** 解析 SFNT 或 WOFF 1.0 字体表 */
export function parseFontTables(buf) {
  const sig = buf.readUInt32BE(0)
  if (sig === 0x774F4646) {
    // WOFF 1.0
    const flavor = buf.readUInt32BE(4)
    const numTables = buf.readUInt16BE(12)
    const tables = new Map()
    for (let i = 0; i < numTables; i++) {
      const off = 44 + i * 20
      const tag = buf.toString('ascii', off, off + 4)
      const offset = buf.readUInt32BE(off + 4)
      const compLength = buf.readUInt32BE(off + 8)
      const origLength = buf.readUInt32BE(off + 12)
      const slice = buf.subarray(offset, offset + compLength)
      const raw = compLength < origLength ? zlib.inflateSync(slice) : Buffer.from(slice)
      tables.set(tag, raw)
    }
    return { kind: 'woff', flavor, tables }
  }
  if (sig === 0x00010000 || sig === 0x4F54544F) {
    // TTF / OTF (SFNT)
    const numTables = buf.readUInt16BE(4)
    const tables = new Map()
    for (let i = 0; i < numTables; i++) {
      const off = 12 + i * 16
      const tag = buf.toString('ascii', off, off + 4)
      const offset = buf.readUInt32BE(off + 8)
      const length = buf.readUInt32BE(off + 12)
      tables.set(tag, buf.subarray(offset, offset + length))
    }
    return { kind: 'sfnt', flavor: sig, tables }
  }
  throw new Error('不支持的字体文件头格式（仅支持 .ttf / .otf / .woff / .woff2）')
}

/** 从 cmap 表收集所有私有区（PUA）映射码位 */
export function extractPuaCodePointsFromCmap(cmapBuf) {
  const numTables = cmapBuf.readUInt16BE(2)
  const cps = new Set()
  for (let i = 0; i < numTables; i++) {
    const recOff = 4 + i * 8
    const subOff = cmapBuf.readUInt32BE(recOff + 4)
    const format = cmapBuf.readUInt16BE(subOff)
    if (format === 4) {
      const segCount = cmapBuf.readUInt16BE(subOff + 6) / 2
      const endCountOff = subOff + 14
      const startCountOff = endCountOff + segCount * 2 + 2
      for (let s = 0; s < segCount; s++) {
        const start = cmapBuf.readUInt16BE(startCountOff + s * 2)
        const end = cmapBuf.readUInt16BE(endCountOff + s * 2)
        if (start === 0xFFFF && end === 0xFFFF) continue
        for (let cp = start; cp <= end; cp++) {
          if (isPuaCodePoint(cp)) cps.add(cp)
        }
      }
    }
    else if (format === 12) {
      const numGroups = cmapBuf.readUInt32BE(subOff + 12)
      for (let g = 0; g < numGroups; g++) {
        const gOff = subOff + 16 + g * 12
        const start = cmapBuf.readUInt32BE(gOff)
        const end = cmapBuf.readUInt32BE(gOff + 4)
        for (let cp = start; cp <= end; cp++) {
          if (isPuaCodePoint(cp)) cps.add(cp)
        }
      }
    }
  }
  return [...cps].sort((a, b) => a - b)
}

export function formatUnicodeRanges(sortedCodePoints) {
  if (sortedCodePoints.length === 0) {
    return 'U+E000-F8FF, U+F0000-F0FFF'
  }
  const ranges = []
  let start = sortedCodePoints[0]
  let end = start
  for (let i = 1; i < sortedCodePoints.length; i++) {
    const cp = sortedCodePoints[i]
    if (cp === end + 1) {
      end = cp
    }
    else {
      ranges.push([start, end])
      start = cp
      end = cp
    }
  }
  ranges.push([start, end])
  return ranges
    .map(([a, b]) => (a === b
      ? `U+${a.toString(16).toUpperCase()}`
      : `U+${a.toString(16).toUpperCase()}-${b.toString(16).toUpperCase()}`))
    .join(', ')
}

/** 将 SFNT (.ttf/.otf) 零依赖压缩封装为 WOFF 1.0 */
export function convertSfntToWoff(sfntBuf) {
  const { flavor, tables } = parseFontTables(sfntBuf)
  const entries = [...tables.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const numTables = entries.length
  const totalSfntSize = 12 + numTables * 16 + entries.reduce((sum, [, d]) => sum + ((d.length + 3) & ~3), 0)

  const woffHeaderSize = 44
  const woffDirSize = numTables * 20
  let cursor = woffHeaderSize + woffDirSize
  const dirRows = []
  const chunks = []

  for (const [tag, data] of entries) {
    const deflated = zlib.deflateSync(data, { level: 9 })
    const useCompressed = deflated.length < data.length
    const payload = useCompressed ? deflated : data
    const padLen = (4 - (payload.length % 4)) % 4
    const paddedPayload = padLen === 0 ? payload : Buffer.concat([payload, Buffer.alloc(padLen)])
    dirRows.push({
      tag,
      offset: cursor,
      compLength: payload.length,
      origLength: data.length,
      origChecksum: calcTableChecksum(data),
    })
    chunks.push(paddedPayload)
    cursor += paddedPayload.length
  }

  const header = Buffer.alloc(woffHeaderSize + woffDirSize)
  header.writeUInt32BE(0x774F4646, 0)
  header.writeUInt32BE(flavor, 4)
  header.writeUInt32BE(cursor, 8)
  header.writeUInt16BE(numTables, 12)
  header.writeUInt16BE(0, 14)
  header.writeUInt32BE(totalSfntSize, 16)
  header.writeUInt16BE(1, 20)
  header.writeUInt16BE(0, 22)

  for (let i = 0; i < dirRows.length; i++) {
    const r = dirRows[i]
    const off = woffHeaderSize + i * 20
    header.write(r.tag, off, 4, 'ascii')
    header.writeUInt32BE(r.offset, off + 4)
    header.writeUInt32BE(r.compLength, off + 8)
    header.writeUInt32BE(r.origLength, off + 12)
    header.writeUInt32BE(r.origChecksum, off + 16)
  }

  return Buffer.concat([header, ...chunks])
}

function updateCssRange(unicodeRange, format = 'woff', fileName = 'dst-emoji.woff') {
  if (!fs.existsSync(TARGET_CSS_PATH)) return
  let css = fs.readFileSync(TARGET_CSS_PATH, 'utf8')
  css = css.replace(/src:\s*url\([^)]+\)\s*format\([^)]+\);/, `src: url('../fonts/${fileName}') format('${format}');`)
  css = css.replace(/unicode-range:\s*[^;]+;/, `unicode-range: ${unicodeRange};`)
  fs.writeFileSync(TARGET_CSS_PATH, css, 'utf8')
}

function main() {
  const inputPath = process.argv[2]
  if (!inputPath) {
    console.error('用法: node scripts/install-dst-emoji-font.mjs <字体文件路径 (.ttf/.otf/.woff/.woff2)>')
    process.exit(1)
  }
  const resolved = path.resolve(inputPath)
  if (!fs.existsSync(resolved)) {
    console.error(`找不到字体文件: ${resolved}`)
    process.exit(1)
  }
  const raw = fs.readFileSync(resolved)
  fs.mkdirSync(TARGET_FONT_DIR, { recursive: true })

  // WOFF2 魔数: 'wOF2' (0x774F4632)
  if (raw.readUInt32BE(0) === 0x774F4632) {
    const outWoff2 = path.join(TARGET_FONT_DIR, 'dst-emoji.woff2')
    fs.writeFileSync(outWoff2, raw)
    updateCssRange('U+E000-F8FF, U+F0000-F0FFF', 'woff2', 'dst-emoji.woff2')
    console.log(`[dst-emoji] 已安装 WOFF2 字体 (${raw.length} bytes) 至 ${outWoff2}`)
    return
  }

  const parsed = parseFontTables(raw)
  const cmap = parsed.tables.get('cmap')
  if (!cmap) {
    throw new Error('字体缺少 cmap 表')
  }
  const puaCps = extractPuaCodePointsFromCmap(cmap)
  if (puaCps.length === 0) {
    throw new Error('未在字体 cmap 中检测到任何私有区（PUA）Unicode 码位')
  }
  const unicodeRange = formatUnicodeRanges(puaCps)
  const woffBuf = parsed.kind === 'woff' ? raw : convertSfntToWoff(raw)
  fs.writeFileSync(TARGET_WOFF_PATH, woffBuf)
  updateCssRange(unicodeRange, 'woff', 'dst-emoji.woff')
  console.log(`[dst-emoji] 已替换字体 (${woffBuf.length} bytes)，识别 ${puaCps.length} 个私有区字形 (${unicodeRange})`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
