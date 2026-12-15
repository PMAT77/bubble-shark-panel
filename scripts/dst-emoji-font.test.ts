import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import { buildDstEmojiPlaceholderWoff } from './build-dst-emoji-placeholder-font.mjs'
import {
  extractPuaCodePointsFromCmap,
  formatUnicodeRanges,
  parseFontTables,
} from './install-dst-emoji-font.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function lookupFormat12GlyphId(cmapBuf, codePoint) {
  const numTables = cmapBuf.readUInt16BE(2)
  for (let i = 0; i < numTables; i++) {
    const subOff = cmapBuf.readUInt32BE(4 + i * 8 + 4)
    if (cmapBuf.readUInt16BE(subOff) !== 12) continue
    const numGroups = cmapBuf.readUInt32BE(subOff + 12)
    for (let g = 0; g < numGroups; g++) {
      const gOff = subOff + 16 + g * 12
      const start = cmapBuf.readUInt32BE(gOff)
      const end = cmapBuf.readUInt32BE(gOff + 4)
      const startGid = cmapBuf.readUInt32BE(gOff + 8)
      if (codePoint >= start && codePoint <= end) {
        return startGid + (codePoint - start)
      }
    }
  }
  return null
}

function readGlyphBytes(tables, glyphId) {
  const loca = tables.get('loca')
  const glyf = tables.get('glyf')
  const start = loca.readUInt32BE(glyphId * 4)
  const end = loca.readUInt32BE((glyphId + 1) * 4)
  return glyf.subarray(start, end)
}

function readColrUnionBounds(tables, baseGlyphId) {
  const colr = tables.get('COLR')
  const numBaseGlyphs = colr.readUInt16BE(2)
  const baseOffset = colr.readUInt32BE(4)
  const layerOffset = colr.readUInt32BE(8)

  let firstLayerIndex = -1
  let numLayers = 0
  for (let i = 0; i < numBaseGlyphs; i++) {
    const off = baseOffset + i * 6
    if (colr.readUInt16BE(off) === baseGlyphId) {
      firstLayerIndex = colr.readUInt16BE(off + 2)
      numLayers = colr.readUInt16BE(off + 4)
      break
    }
  }
  assert.ok(firstLayerIndex >= 0 && numLayers > 0, `baseGlyphId ${baseGlyphId} 缺少 COLR 图层记录`)

  let xMin = Infinity
  let yMin = Infinity
  let xMax = -Infinity
  let yMax = -Infinity
  for (let i = 0; i < numLayers; i++) {
    const layerGlyphId = colr.readUInt16BE(layerOffset + (firstLayerIndex + i) * 4)
    const bytes = readGlyphBytes(tables, layerGlyphId)
    assert.ok(bytes.length >= 10, `layerGlyphId ${layerGlyphId} glyf 数据过短`)
    xMin = Math.min(xMin, bytes.readInt16BE(2))
    yMin = Math.min(yMin, bytes.readInt16BE(4))
    xMax = Math.max(xMax, bytes.readInt16BE(6))
    yMax = Math.max(yMax, bytes.readInt16BE(8))
  }
  return { xMin, yMin, xMax, yMax, width: xMax - xMin, height: yMax - yMin }
}

function assertNormalizedColrMetrics(tables) {
  const os2 = tables.get('OS/2')
  assert.equal(os2.readInt16BE(86), 540, 'OS/2 sxHeight 应当对齐 CJK 混排比例 (540)')
  const cmap = tables.get('cmap')
  for (let cp = 0xF0000; cp <= 0xF002F; cp++) {
    const gid = lookupFormat12GlyphId(cmap, cp)
    assert.notEqual(gid, null, `缺少 0x${cp.toString(16)} 映射`)
    const bounds = readColrUnionBounds(tables, gid)
    const hex = cp.toString(16).toUpperCase()
    assert.ok(bounds.xMin >= 0 && bounds.xMax <= 1000, `U+${hex} X 包围盒越界: [${bounds.xMin}, ${bounds.xMax}]`)
    assert.ok(bounds.yMin >= -120 && bounds.yMax <= 880, `U+${hex} Y 包围盒越界: [${bounds.yMin}, ${bounds.yMax}]`)
    assert.ok(
      Math.max(bounds.width, bounds.height) >= 860,
      `U+${hex} 归一化长边偏小: ${bounds.width}x${bounds.height}`,
    )
  }
}

describe('dst-emoji placeholder font', () => {
  it('builds a valid WOFF 1.0 font with COLR/CPAL/cmap Format 12 limited to DST PUA', () => {
    const woff = buildDstEmojiPlaceholderWoff()
    assert.equal(woff.toString('ascii', 0, 4), 'wOFF')

    const parsed = parseFontTables(woff)
    assert.equal(parsed.kind, 'woff')
    for (const tag of ['COLR', 'CPAL', 'OS/2', 'cmap', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'name', 'post']) {
      assert.ok(parsed.tables.has(tag), `缺少 ${tag} 表`)
    }

    const head = parsed.tables.get('head')
    assert.equal(head.readUInt32BE(12), 0x5F0F3CF5)

    const colr = parsed.tables.get('COLR')
    const cpal = parsed.tables.get('CPAL')
    const numBaseGlyphs = colr.readUInt16BE(2)
    const numLayers = colr.readUInt16BE(12)
    const numPaletteEntries = cpal.readUInt16BE(2)
    assert.ok(numBaseGlyphs >= 64)
    assert.ok(numLayers > numBaseGlyphs)
    assert.ok(numPaletteEntries >= 10)

    const cmap = parsed.tables.get('cmap')
    const puaCps = extractPuaCodePointsFromCmap(cmap)
    assert.ok(puaCps.includes(0xF0000), '缺少魔法骷髅图标码位 U+F0000')
    assert.ok(puaCps.includes(0xF0001), '缺少牛角牛图标码位 U+F0001')
    assert.ok(puaCps.includes(0xF0006), '缺少假牙图标码位 U+F0006')
    assert.ok(puaCps.includes(0xF0007), '缺少农田图标码位 U+F0007')
    assert.ok(puaCps.includes(0xF0010), '缺少猪人图标码位 U+F0010')
    assert.ok(puaCps.includes(0xF0016), '缺少高礼帽图标码位 U+F0016')
    assert.ok(puaCps.includes(0xF0026), '缺少大肉/肉丸图标码位 U+F0026')
    assert.equal(puaCps.some(cp => cp < 0xE000), false, '不得包含非私有区码位')
    assert.equal(formatUnicodeRanges(puaCps), 'U+F0000-F003F')

    const fallbackGlyphId = lookupFormat12GlyphId(cmap, 0xF003F)
    assert.notEqual(fallbackGlyphId, null)
    const fallbackBytes = readGlyphBytes(parsed.tables, fallbackGlyphId)
    for (const cp of [0xF0000, 0xF0006, 0xF0007, 0xF0016]) {
      const gid = lookupFormat12GlyphId(cmap, cp)
      assert.notEqual(gid, null, `缺少 0x${cp.toString(16)} 字形映射`)
      const bytes = readGlyphBytes(parsed.tables, gid)
      assert.notDeepEqual(bytes, fallbackBytes, `0x${cp.toString(16)} 应拥有独立字形而非通用菱形兜底`)
    }
    assertNormalizedColrMetrics(parsed.tables)
  })

  it('ships checked-in dst-emoji.woff matching dst-emoji.css unicode-range and dedicated glyphs', () => {
    const fontPath = path.join(repoRoot, 'src/assets/fonts/dst-emoji.woff')
    const cssPath = path.join(repoRoot, 'src/assets/styles/dst-emoji.css')
    assert.ok(fs.existsSync(fontPath), 'src/assets/fonts/dst-emoji.woff 应当存在')
    assert.ok(fs.existsSync(cssPath), 'src/assets/styles/dst-emoji.css 应当存在')

    const woff = fs.readFileSync(fontPath)
    const parsed = parseFontTables(woff)
    const cmap = parsed.tables.get('cmap')
    const cps = extractPuaCodePointsFromCmap(cmap)
    const expectedRange = formatUnicodeRanges(cps)
    const css = fs.readFileSync(cssPath, 'utf8')
    assert.ok(css.includes(`unicode-range: ${expectedRange};`))
    assert.equal(
      /font-family:[^;]*var\([^)]*,\s*inherit\s*\)/.test(css),
      false,
      'font-family 字体栈内禁止使用 var(..., inherit) 回落，否则会在未定义变量节点触发 CSS IACVT 失效',
    )
    assert.ok(css.includes('.dst-emoji-input.n-input .n-input__input-el'))
    assert.ok(css.includes('.dst-emoji-input.n-input .n-input__textarea-el'))

    const fallbackGlyphId = lookupFormat12GlyphId(cmap, 0xF003F)
    const fallbackBytes = readGlyphBytes(parsed.tables, fallbackGlyphId)
    for (const cp of [0xF0000, 0xF0006, 0xF0007, 0xF0016]) {
      const gid = lookupFormat12GlyphId(cmap, cp)
      assert.notEqual(gid, null)
      assert.notDeepEqual(readGlyphBytes(parsed.tables, gid), fallbackBytes)
    }
    assertNormalizedColrMetrics(parsed.tables)
  })
})
