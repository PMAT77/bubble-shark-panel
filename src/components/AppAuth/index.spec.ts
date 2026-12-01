import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import AppAuth from './index.vue'

describe('AppAuth', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('value 为空字符串时默认放行并渲染默认插槽', () => {
    const wrapper = mount(AppAuth, {
      props: { value: '' },
      slots: {
        default: '<span class="allowed">允许操作</span>',
        'no-auth': '<span class="denied">无权限</span>',
      },
    })

    expect(wrapper.find('.allowed').exists()).toBe(true)
    expect(wrapper.find('.denied').exists()).toBe(false)
  })

  it('根据账号权限点的 OR 与 AND（all=true）语义切换插槽', () => {
    const accountStore = useAppAccountStore()
    accountStore.permissions = ['instance:read']

    const anyMatch = mount(AppAuth, {
      props: { value: ['instance:read', 'instance:create'] },
      slots: {
        default: '<span class="allowed">允许</span>',
        'no-auth': '<span class="denied">无权限</span>',
      },
    })
    expect(anyMatch.find('.allowed').exists()).toBe(true)

    const allMatch = mount(AppAuth, {
      props: { value: ['instance:read', 'instance:create'], all: true },
      slots: {
        default: '<span class="allowed">允许</span>',
        'no-auth': '<span class="denied">无权限</span>',
      },
    })
    expect(allMatch.find('.allowed').exists()).toBe(false)
    expect(allMatch.find('.denied').exists()).toBe(true)
  })
})
