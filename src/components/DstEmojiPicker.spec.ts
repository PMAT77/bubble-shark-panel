import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { nextTick } from 'vue'
import { DST_EMOJI_RECENT_STORAGE_KEY, type DstEmojiItem } from '@/constants/dstEmoji'
import DstEmojiPicker from './DstEmojiPicker.vue'

describe('DstEmojiPicker', () => {
  const wrappers: VueWrapper[] = []

  function mountPicker(props: Record<string, unknown> = {}) {
    const wrapper = mount(DstEmojiPicker, {
      attachTo: document.body,
      props,
      global: {
        stubs: {
          FaIcon: true,
        },
      },
    })
    wrappers.push(wrapper)
    return wrapper
  }

  async function openPicker(wrapper: VueWrapper) {
    const trigger = wrapper.find('button.dst-emoji-trigger')
    await trigger.trigger('click')
    await flushPromises()
    await nextTick()
    return trigger
  }

  function queryPanel() {
    return document.body.querySelector('.dst-emoji-panel') as HTMLElement | null
  }

  beforeEach(() => {
    window.localStorage.removeItem(DST_EMOJI_RECENT_STORAGE_KEY)
  })

  afterEach(() => {
    while (wrappers.length > 0) {
      wrappers.pop()?.unmount()
    }
    window.localStorage.removeItem(DST_EMOJI_RECENT_STORAGE_KEY)
  })

  it('点击触发按钮展开面板并渲染 48 枚表情，无冗余 aria-haspopup', async () => {
    const wrapper = mountPicker({ triggerLabel: '向房间名称插入饥荒表情' })
    const trigger = wrapper.find('button.dst-emoji-trigger')

    expect(trigger.attributes('aria-label')).toBe('向房间名称插入饥荒表情')
    expect(trigger.attributes('aria-expanded')).toBe('false')
    expect(trigger.attributes('aria-haspopup')).toBeUndefined()
    expect(queryPanel()).toBeNull()

    await openPicker(wrapper)
    expect(trigger.attributes('aria-expanded')).toBe('true')
    expect(wrapper.emitted('open')).toHaveLength(1)

    const panel = queryPanel()
    expect(panel).not.toBeNull()
    const cells = panel!.querySelectorAll('.dst-emoji-grid-scroll .dst-emoji-cell')
    expect(cells).toHaveLength(48)
    expect(panel!.textContent).toContain('共 48 个表情')
  })

  it('支持关键词搜索过滤、空结果提示以及分类切换', async () => {
    const wrapper = mountPicker()
    await openPicker(wrapper)
    const panel = queryPanel()!

    const searchInput = panel.querySelector('input[aria-label="搜索饥荒表情"]') as HTMLInputElement
    expect(searchInput).not.toBeNull()

    // 搜索别名「小切」
    searchInput.value = '小切'
    searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(panel.querySelectorAll('.dst-emoji-grid-scroll .dst-emoji-cell')).toHaveLength(1)
    expect(panel.textContent).toContain('共 1 个表情')

    // 搜索不存在关键词显示空状态
    searchInput.value = 'completely-unknown-emoji'
    searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(panel.querySelectorAll('.dst-emoji-grid-scroll .dst-emoji-cell')).toHaveLength(0)
    expect(panel.textContent).toContain('没有匹配的表情')

    // 清空后切换至「生物」分组
    searchInput.value = ''
    searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()

    const categoryButtons = [...panel.querySelectorAll('.dst-emoji-category-btn')] as HTMLButtonElement[]
    const creaturesBtn = categoryButtons.find(btn => btn.textContent?.trim() === '生物')!
    creaturesBtn.click()
    await nextTick()
    expect(creaturesBtn.getAttribute('aria-pressed')).toBe('true')
    expect(panel.querySelectorAll('.dst-emoji-grid-scroll .dst-emoji-cell')).toHaveLength(10)
  })

  it('点击表情触发 select 且默认保持展开，并写入最近使用区', async () => {
    const wrapper = mountPicker()
    await openPicker(wrapper)
    const panel = queryPanel()!

    const fireBtn = panel.querySelector('button[aria-label="插入 火焰"]') as HTMLButtonElement
    expect(fireBtn).not.toBeNull()
    fireBtn.click()
    await nextTick()

    const emitted = wrapper.emitted('select') as [DstEmojiItem][]
    expect(emitted).toHaveLength(1)
    expect(emitted[0]![0]).toMatchObject({
      codePoint: 0xF0008,
      code: 'fire',
      label: '火焰',
    })

    // 默认保持展开以支持连续点选
    expect(queryPanel()).not.toBeNull()
    expect(panel.textContent).toContain('最近')
    expect(panel.querySelector('button[aria-label="插入最近 火焰"]')).not.toBeNull()
    expect(JSON.parse(window.localStorage.getItem(DST_EMOJI_RECENT_STORAGE_KEY) ?? '[]')).toEqual([0xF0008])
  })

  it('closeOnSelect=true 时点选后关闭面板，disabled=true 时禁用触发', async () => {
    const wrapper = mountPicker({ closeOnSelect: true })
    await openPicker(wrapper)
    const panel = queryPanel()!
    const heartBtn = panel.querySelector('button[aria-label="插入 红心"]') as HTMLButtonElement
    heartBtn.click()
    await flushPromises()
    await nextTick()

    expect(wrapper.emitted('close')).toHaveLength(1)
    expect(wrapper.find('button.dst-emoji-trigger').attributes('aria-expanded')).toBe('false')

    const disabledWrapper = mountPicker({ disabled: true })
    const disabledTrigger = disabledWrapper.find('button.dst-emoji-trigger')
    expect(disabledTrigger.attributes('disabled')).toBeDefined()
    await openPicker(disabledWrapper)
    expect(disabledWrapper.emitted('open')).toBeUndefined()
  })

  it('支持在网格中使用方向键移动焦点并按 Escape 关闭', async () => {
    const wrapper = mountPicker()
    await openPicker(wrapper)
    const panel = queryPanel()!
    const cells = [...panel.querySelectorAll('.dst-emoji-grid-scroll .dst-emoji-cell')] as HTMLButtonElement[]

    cells[0]!.focus()
    expect(document.activeElement).toBe(cells[0])

    cells[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    expect(document.activeElement).toBe(cells[1])

    cells[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    expect(document.activeElement).toBe(cells[9])

    cells[9]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()
    await nextTick()
    expect(wrapper.emitted('close')).toHaveLength(1)
  })
})
