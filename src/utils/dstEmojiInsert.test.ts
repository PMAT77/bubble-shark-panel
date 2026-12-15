import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  computeEmojiInsertion,
  createDstEmojiInserter,
  resolveInputSelectionRange,
} from './dstEmojiInsert'

const FIRE = String.fromCodePoint(0xF0008)
const HEART = String.fromCodePoint(0xF000D)

describe('dstEmojiInsert 插入计算', () => {
  it('支持在开头、中间、末尾以及选区替换位置插入', () => {
    const atStart = computeEmojiInsertion('DST', FIRE, { start: 0, end: 0 })
    assert.deepEqual(atStart, {
      value: `${FIRE}DST`,
      nextCursor: 2,
      inserted: true,
    })

    const atMiddle = computeEmojiInsertion('MyDSTWorld', FIRE, { start: 2, end: 2 })
    assert.deepEqual(atMiddle, {
      value: `My${FIRE}DSTWorld`,
      nextCursor: 4,
      inserted: true,
    })

    const atEnd = computeEmojiInsertion('MyDSTWorld', FIRE)
    assert.deepEqual(atEnd, {
      value: `MyDSTWorld${FIRE}`,
      nextCursor: 12,
      inserted: true,
    })

    const replaced = computeEmojiInsertion('MyOldWorld', HEART, { start: 2, end: 5 })
    assert.deepEqual(replaced, {
      value: `My${HEART}World`,
      nextCursor: 4,
      inserted: true,
    })
  })

  it('尊重 UTF-16 代理对长度上限，超限时整枚拒绝且不产生孤立代理', () => {
    // 当前 62 个字符 + 2 码元表情 = 64，刚好允许
    const base62 = 'a'.repeat(62)
    const exactFit = computeEmojiInsertion(base62, FIRE, { start: 62, end: 62 }, 64)
    assert.equal(exactFit.inserted, true)
    assert.equal(exactFit.value.length, 64)
    assert.equal(exactFit.nextCursor, 64)

    // 当前 63 个字符，剩余仅 1 个 UTF-16 码元，不可放入 2 码元的 PUA 表情
    const base63 = 'a'.repeat(63)
    const overflow = computeEmojiInsertion(base63, FIRE, { start: 63, end: 63 }, 64)
    assert.deepEqual(overflow, {
      value: base63,
      nextCursor: 63,
      inserted: false,
    })

    // 替换掉 2 个以上字符后总长不超限，仍允许插入
    const replaceFit = computeEmojiInsertion(base63, FIRE, { start: 0, end: 2 }, 64)
    assert.equal(replaceFit.inserted, true)
    assert.equal(replaceFit.value.length, 63)
  })

  it('createDstEmojiInserter 支持快照光标与连续点选递进', () => {
    let value = '饥荒房间'
    const fakeEl = {
      tagName: 'INPUT',
      selectionStart: 2,
      selectionEnd: 2,
      maxLength: 64,
      isConnected: true,
      ownerDocument: { activeElement: null },
      setSelectionRange(start: number, end: number) {
        this.selectionStart = start
        this.selectionEnd = end
      },
    }
    const inserter = createDstEmojiInserter({
      getValue: () => value,
      setValue: (next) => {
        value = next
      },
      getInputRef: () => ({ inputElRef: fakeEl }),
    })

    inserter.captureSelection()
    // 模拟按钮点击导致输入框失焦后浏览器把 DOM 光标重置到末尾
    fakeEl.selectionStart = value.length
    fakeEl.selectionEnd = value.length

    assert.equal(inserter.insert(FIRE), true)
    assert.equal(value, `饥荒${FIRE}房间`)

    assert.equal(inserter.insert(HEART), true)
    assert.equal(value, `饥荒${FIRE}${HEART}房间`)

    // 外部修改值后快照失效，按最新位置（或未聚焦回退末尾）处理
    value = '新名称'
    fakeEl.selectionStart = 0
    fakeEl.selectionEnd = 0
    const range = resolveInputSelectionRange(fakeEl as unknown as HTMLInputElement, value)
    assert.deepEqual(range, { start: 3, end: 3 })
  })
})
