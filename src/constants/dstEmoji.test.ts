import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DST_EMOJIS,
  DST_EMOJI_BY_CODE_POINT,
  DST_EMOJI_CATEGORIES,
  DST_EMOJI_RECENT_LIMIT,
  DST_EMOJI_RECENT_STORAGE_KEY,
  filterDstEmojis,
  loadRecentDstEmojiCodePoints,
  recordRecentDstEmojiCodePoint,
} from './dstEmoji'

function createMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
  }
}

describe('dstEmoji 字典', () => {
  it('完整且无重复地覆盖 U+F0000 到 U+F002F 共 48 枚官方码位', () => {
    assert.equal(DST_EMOJIS.length, 48)
    assert.equal(DST_EMOJI_BY_CODE_POINT.size, 48)

    const codes = new Set<string>()
    for (let offset = 0; offset < 48; offset++) {
      const expectedCp = 0xF0000 + offset
      const item = DST_EMOJIS[offset]
      assert.equal(item.codePoint, expectedCp)
      assert.equal(item.char, String.fromCodePoint(expectedCp))
      assert.equal(item.char.length, 2, '补充平面 PUA 码位应对应长度为 2 的 UTF-16 代理对')
      assert.ok(item.code.length > 0)
      assert.ok(item.label.length > 0)
      assert.ok(!codes.has(item.code), `重复短代码: ${item.code}`)
      codes.add(item.code)
    }
  })

  it('4 个语义分组相加严格等于 48 枚', () => {
    const categoryTabs = DST_EMOJI_CATEGORIES.filter(tab => tab.id !== 'all')
    assert.equal(categoryTabs.length, 4)

    const counts = new Map<string, number>()
    for (const item of DST_EMOJIS) {
      counts.set(item.category, (counts.get(item.category) ?? 0) + 1)
    }

    assert.equal(counts.get('creatures'), 10)
    assert.equal(counts.get('items'), 13)
    assert.equal(counts.get('camp'), 14)
    assert.equal(counts.get('status'), 11)
    const sum = [...counts.values()].reduce((acc, n) => acc + n, 0)
    assert.equal(sum, 48)
  })

  it('支持中文名称、别名、英文短代码（含冒号）与十六进制码位过滤', () => {
    assert.equal(filterDstEmojis('', 'all').length, 48)
    assert.equal(filterDstEmojis('', 'creatures').length, 10)

    const chesterByAlias = filterDstEmojis('小切')
    assert.deepEqual(chesterByAlias.map(i => i.code), ['chester'])

    const firepitByCode = filterDstEmojis('  :FIREPIT:  ')
    assert.deepEqual(firepitByCode.map(i => i.code), ['firepit'])

    const sanityByKeyword = filterDstEmojis('san')
    assert.ok(sanityByKeyword.some(i => i.code === 'sanity'))

    const arcaneByHex = filterDstEmojis('F0000')
    assert.deepEqual(arcaneByHex.map(i => i.code), ['arcane'])

    assert.equal(filterDstEmojis('不存在的表情').length, 0)
    assert.equal(filterDstEmojis('切斯特', 'items').length, 0)
  })

  it('最近使用记录支持置顶去重、上限 8 枚与损坏数据容错', () => {
    const corrupted = createMemoryStorage({
      [DST_EMOJI_RECENT_STORAGE_KEY]: '{not-valid-json',
    })
    assert.deepEqual(loadRecentDstEmojiCodePoints(corrupted), [])

    const storage = createMemoryStorage({
      [DST_EMOJI_RECENT_STORAGE_KEY]: JSON.stringify([0xF0001, 0xF0099, 0xF0001, 'bad', 0xF0008]),
    })
    assert.deepEqual(loadRecentDstEmojiCodePoints(storage), [0xF0001, 0xF0008])

    let list: number[] = []
    for (let i = 0; i < 10; i++) {
      list = recordRecentDstEmojiCodePoint(0xF0000 + i, list, storage)
    }
    assert.equal(list.length, DST_EMOJI_RECENT_LIMIT)
    assert.equal(list[0], 0xF0009)
    assert.equal(list[7], 0xF0002)

    // 再次点击列表中已存在的图标应置顶而非重复
    list = recordRecentDstEmojiCodePoint(0xF0003, list, storage)
    assert.equal(list.length, DST_EMOJI_RECENT_LIMIT)
    assert.equal(list[0], 0xF0003)
    assert.equal(list.filter(cp => cp === 0xF0003).length, 1)
    assert.deepEqual(loadRecentDstEmojiCodePoints(storage), list)

    // 写入异常时不抛出且仍返回更新后的内存列表
    const readonlyStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
    }
    const next = recordRecentDstEmojiCodePoint(0xF000D, [], readonlyStorage)
    assert.deepEqual(next, [0xF000D])
  })
})
