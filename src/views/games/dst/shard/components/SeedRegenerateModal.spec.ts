import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import SeedRegenerateModal from './SeedRegenerateModal.vue'

describe('SeedRegenerateModal', () => {
  it('未输入匹配实例名时禁用确认按钮，输入匹配后启用并触发 confirm', async () => {
    const wrapper = mount(SeedRegenerateModal, {
      props: {
        show: true,
        shard: 'master',
        seed: '123456',
        instanceName: '生存一服',
        backupBefore: true,
        confirmName: '错误名称',
        busy: false,
      },
      global: {
        stubs: {
          Modal: {
            props: ['show', 'title'],
            template: '<div v-if="show" class="modal-stub"><h2>{{ title }}</h2><slot /></div>',
          },
        },
      },
    })

    expect(wrapper.text()).toContain('重新生成地上')
    expect(wrapper.text()).toContain('种子：123456')

    const buttons = wrapper.findAll('button')
    expect(buttons[1]!.attributes('disabled')).toBeDefined()

    await wrapper.setProps({ confirmName: ' 生存一服 ' })
    expect(buttons[1]!.attributes('disabled')).toBeUndefined()

    await buttons[1]!.trigger('click')
    expect(wrapper.emitted('confirm')).toHaveLength(1)
  })
})
