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
    assert.ok(puaCps.includes(0xF0001), '缺少牛角牛图标码位 U+F0001')
    assert.ok(puaCps.includes(0xF0010), '缺少猪人图标码位 U+F0010')
    assert.ok(puaCps.includes(0xF0026), '缺少大肉/肉丸图标码位 U+F0026')
    assert.equal(puaCps.some(cp => cp < 0xE000), false, '不得包含非私有区码位')
    assert.equal(formatUnicodeRanges(puaCps), 'U+F0000-F003F')
  })

  it('ships checked-in dst-emoji.woff matching dst-emoji.css unicode-range', () => {
    const fontPath = path.join(repoRoot, 'src/assets/fonts/dst-emoji.woff')
    const cssPath = path.join(repoRoot, 'src/assets/styles/dst-emoji.css')
    assert.ok(fs.existsSync(fontPath), 'src/assets/fonts/dst-emoji.woff 应当存在')
    assert.ok(fs.existsSync(cssPath), 'src/assets/styles/dst-emoji.css 应当存在')

    const woff = fs.readFileSync(fontPath)
    const parsed = parseFontTables(woff)
    const cps = extractPuaCodePointsFromCmap(parsed.tables.get('cmap'))
    const expectedRange = formatUnicodeRanges(cps)
    const css = fs.readFileSync(cssPath, 'utf8')
    assert.ok(css.includes(`unicode-range: ${expectedRange};`))
  })
})
