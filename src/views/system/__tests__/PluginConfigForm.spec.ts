import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import PluginConfigForm from '../components/PluginConfigForm.vue'

const {
  getConfigMock,
  saveConfigMock,
  invokeActionMock,
  getInstanceListMock,
  messageSuccessMock,
} = vi.hoisted(() => ({
  getConfigMock: vi.fn(),
  saveConfigMock: vi.fn(),
  invokeActionMock: vi.fn(),
  getInstanceListMock: vi.fn(),
  messageSuccessMock: vi.fn(),
}))

let grantedPermissions = new Set<string>(['plugin:read', 'plugin:manage', 'instance:read'])

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({
    auth: (key: string) => grantedPermissions.has(key),
  }),
}))

vi.mock('@/api/modules/plugin', () => ({
  default: {
    getPluginConfig: getConfigMock,
    savePluginConfig: saveConfigMock,
    invokeAction: invokeActionMock,
  },
}))

vi.mock('@/api/modules/instance', () => ({
  default: {
    getInstanceList: getInstanceListMock,
  },
}))

vi.mock('naive-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('naive-ui')>()
  return {
    ...actual,
    useMessage: () => ({
      success: messageSuccessMock,
      error: vi.fn(),
      warning: vi.fn(),
      info: vi.fn(),
    }),
    useDialog: () => ({
      warning: vi.fn(),
    }),
  }
})

const SAMPLE_SCHEMA = {
  title: 'Webhook 配置',
  description: '配置推送地址与签名密钥',
  fields: [
    { key: 'webhookUrl', label: '推送地址', type: 'string' as const, required: true },
    { key: 'secret', label: '签名密钥', type: 'secret' as const },
    { key: 'targetInstance', label: '目标实例', type: 'instanceSelect' as const },
  ],
}

const SAMPLE_ACTIONS = [
  { id: 'test-send', label: '发送测试', variant: 'primary' as const },
]

describe('PluginConfigForm.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    grantedPermissions = new Set(['plugin:read', 'plugin:manage', 'instance:read'])
    getConfigMock.mockResolvedValue({
      data: {
        schema: SAMPLE_SCHEMA,
        values: { webhookUrl: 'https://example.com/hook', secret: '', targetInstance: 'inst-1' },
        secretConfiguredKeys: ['secret'],
        hasSavedConfig: true,
      },
    })
    saveConfigMock.mockResolvedValue({
      data: {
        schema: SAMPLE_SCHEMA,
        values: { webhookUrl: 'https://new.example/hook', secret: '', targetInstance: 'inst-1' },
        secretConfiguredKeys: ['secret'],
        hasSavedConfig: true,
        notified: true,
      },
    })
    invokeActionMock.mockResolvedValue({ data: { message: '已发送测试通知' } })
    getInstanceListMock.mockResolvedValue({ data: [{ id: 'inst-1', name: '生存服' }] })
  })

  it('无 plugin:manage 权限时隐藏保存按钮并禁用动作按钮', async () => {
    grantedPermissions = new Set(['plugin:read', 'instance:read'])
    const wrapper = mount(PluginConfigForm, {
      props: {
        pluginId: 'demo-hook',
        schema: SAMPLE_SCHEMA,
        actions: SAMPLE_ACTIONS,
        enabled: true,
      },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('推送地址')
    expect(wrapper.text()).not.toContain('保存配置')
    const actionBtn = wrapper.findAll('button').find(btn => btn.text().includes('发送测试'))
    expect(actionBtn?.attributes('disabled')).toBeDefined()
  })

  it('渲染密钥保值占位提示，支持保存与触发测试动作', async () => {
    const wrapper = mount(PluginConfigForm, {
      props: {
        pluginId: 'demo-hook',
        schema: SAMPLE_SCHEMA,
        actions: SAMPLE_ACTIONS,
        enabled: true,
      },
    })
    await flushPromises()

    const secretInput = wrapper.find('input[type="password"]')
    expect(secretInput.exists()).toBe(true)
    expect(secretInput.attributes('placeholder')).toContain('已保存，留空保持不变')

    const urlInput = wrapper.find('input[type="text"]')
    await urlInput.setValue('https://new.example/hook')
    await flushPromises()

    const saveBtn = wrapper.findAll('button').find(btn => btn.text().includes('保存配置'))
    expect(saveBtn).toBeDefined()
    await saveBtn!.trigger('click')
    await flushPromises()

    expect(saveConfigMock).toHaveBeenCalledWith('demo-hook', expect.objectContaining({
      values: expect.objectContaining({ webhookUrl: 'https://new.example/hook', secret: '' }),
    }))

    const actionBtn = wrapper.findAll('button').find(btn => btn.text().includes('发送测试'))
    expect(actionBtn).toBeDefined()
    await actionBtn!.trigger('click')
    await flushPromises()
    expect(invokeActionMock).toHaveBeenCalledWith('demo-hook', 'test-send', {})
  })
})
