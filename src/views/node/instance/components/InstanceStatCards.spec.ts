import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import InstanceStatCards from './InstanceStatCards.vue'

describe('InstanceStatCards', () => {
  it('展示 6 项统计并在点击时发出对应状态筛选', async () => {
    const wrapper = mount(InstanceStatCards, {
      props: {
        activeFilter: 'all',
        counts: {
          total: 5,
          pendingInstall: 1,
          installing: 0,
          running: 2,
          stopped: 1,
          error: 1,
        },
      },
    })

    const buttons = wrapper.findAll('button')
    expect(buttons).toHaveLength(6)
    expect(buttons[0]!.classes()).toContain('ring-2')
    expect(buttons[3]!.text()).toContain('运行中')
    expect(buttons[3]!.text()).toContain('2')

    await buttons[3]!.trigger('click')
    expect(wrapper.emitted('select')?.[0]).toEqual(['running'])
  })
})
