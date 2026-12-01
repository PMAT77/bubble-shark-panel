import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import AdminListToolbar from './AdminListToolbar.vue'

describe('AdminListToolbar', () => {
  it('输入关键词、按回车和点击查询/重置按钮时发出对应事件', async () => {
    const wrapper = mount(AdminListToolbar, {
      props: {
        keyword: 'dst',
        keywordPlaceholder: '搜索实例',
      },
      slots: {
        filters: '<span class="filter-slot">筛选</span>',
        actions: '<button type="button" class="action-slot">新建</button>',
      },
    })

    expect(wrapper.find('.filter-slot').exists()).toBe(true)
    expect(wrapper.find('.action-slot').exists()).toBe(true)

    const input = wrapper.find('input')
    expect(input.attributes('aria-label')).toBe('搜索实例')
    await input.setValue('caves')
    expect(wrapper.emitted('update:keyword')?.[0]).toEqual(['caves'])

    await input.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('search')).toHaveLength(1)

    const buttons = wrapper.findAll('button').filter(btn => !btn.classes().includes('action-slot'))
    await buttons[0]!.trigger('click')
    await buttons[1]!.trigger('click')

    expect(wrapper.emitted('search')).toHaveLength(2)
    expect(wrapper.emitted('reset')).toHaveLength(1)
  })

  it('resetDisabled 为 true 时禁用重置按钮', () => {
    const wrapper = mount(AdminListToolbar, {
      props: {
        resetDisabled: true,
      },
    })

    const buttons = wrapper.findAll('button')
    expect(buttons[1]!.attributes('disabled')).toBeDefined()
  })
})
