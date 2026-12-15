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
  })
})
