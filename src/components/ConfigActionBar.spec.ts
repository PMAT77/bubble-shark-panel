import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import ConfigActionBar from './ConfigActionBar.vue'

describe('ConfigActionBar', () => {
  const globalStubs = {
    FaFixedBar: {
      template: '<div class="fixed-bar-stub"><slot /></div>',
    },
  }

  it('未修改时禁用保存与放弃按钮并显示已保存状态', () => {
    const wrapper = mount(ConfigActionBar, {
      props: { dirty: false },
      global: { stubs: globalStubs },
    })

    expect(wrapper.text()).toContain('已保存')
    const buttons = wrapper.findAll('button')
    expect(buttons).toHaveLength(3)
    expect(buttons[0]!.attributes('disabled')).toBeDefined()
    expect(buttons[1]!.attributes('disabled')).toBeDefined()
    expect(buttons[2]!.attributes('disabled')).toBeDefined()
  })

  it('有未保存修改时启用按钮并正确触发 reset/save/saveAndRestart 事件', async () => {
    const wrapper = mount(ConfigActionBar, {
      props: { dirty: true },
      global: { stubs: globalStubs },
    })

    expect(wrapper.text()).toContain('有未保存的修改')
    const buttons = wrapper.findAll('button')
    expect(buttons[0]!.attributes('disabled')).toBeUndefined()
    expect(buttons[1]!.attributes('disabled')).toBeUndefined()
    expect(buttons[2]!.attributes('disabled')).toBeUndefined()

    await buttons[0]!.trigger('click')
    await buttons[1]!.trigger('click')
    await buttons[2]!.trigger('click')

    expect(wrapper.emitted('reset')).toHaveLength(1)
    expect(wrapper.emitted('save')).toHaveLength(1)
    expect(wrapper.emitted('saveAndRestart')).toHaveLength(1)
  })

  it('busy 为 true 时全部按钮互斥禁用，showRestart=false 时隐藏重启按钮', () => {
    const wrapper = mount(ConfigActionBar, {
      props: {
        dirty: true,
        busy: true,
        showRestart: false,
      },
      global: { stubs: globalStubs },
    })

    const buttons = wrapper.findAll('button')
    expect(buttons).toHaveLength(2)
    expect(buttons[0]!.attributes('disabled')).toBeDefined()
    expect(buttons[1]!.attributes('disabled')).toBeDefined()
  })

  it('重启按钮禁用且提供原因时展示提示文案', () => {
    const wrapper = mount(ConfigActionBar, {
      props: {
        dirty: true,
        restartDisabled: true,
        restartDisabledTitle: '实例未运行，无需重启',
      },
      global: { stubs: globalStubs },
    })

    expect(wrapper.text()).toContain('实例未运行，无需重启')
    const buttons = wrapper.findAll('button')
    expect(buttons[2]!.attributes('disabled')).toBeDefined()
  })
})
