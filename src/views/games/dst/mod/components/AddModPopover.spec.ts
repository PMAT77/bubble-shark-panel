import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import AddModPopover from './AddModPopover.vue'

describe('AddModPopover', () => {
  const stubs = {
    Popover: {
      props: ['show'],
      template: '<div><slot name="trigger" /><div v-if="show"><slot /></div></div>',
    },
  }

  it('输入非法内容时展示校验错误，输入有效链接时提取 workshopId 并触发 subscribe', async () => {
    const wrapper = mount(AddModPopover, {
      props: {
        show: true,
        disabled: false,
        submitting: false,
      },
      global: { stubs },
    })

    const input = wrapper.find('input')
    await input.setValue('not-a-valid-id')
    await wrapper.find('form').trigger('submit')
    expect(wrapper.find('[role="alert"]').text()).toContain('请输入有效的创意工坊 ID')
    expect(wrapper.emitted('subscribe')).toBeUndefined()

    await input.setValue('https://steamcommunity.com/sharedfiles/filedetails/?id=378160973&searchtext=map')
    await wrapper.find('form').trigger('submit')
    expect(wrapper.emitted('subscribe')?.[0]).toEqual(['378160973'])
  })
})
