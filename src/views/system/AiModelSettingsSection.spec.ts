import { flushPromises, mount } from '@vue/test-utils'
import { NSelect } from 'naive-ui'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AiModelSettingsSection from './AiModelSettingsSection.vue'

const mockPermissions = new Set<string>()
const mockApiAi = vi.hoisted(() => ({
  getPresets: vi.fn().mockResolvedValue({
    data: {
      runtimeMode: 'docker',
      presets: [
        {
          id: 'deepseek',
          name: 'DeepSeek',
          protocol: 'openai-compatible',
          defaultBaseUrl: 'https://api.deepseek.com/v1',
          suggestedModels: ['deepseek-chat', 'deepseek-reasoner'],
          isFreeTierAvailable: false,
          allowLocalAddressDefault: false,
          useSystemProxyDefault: false,
          docHint: '国内直连',
        },
        {
          id: 'ollama',
          name: '本地 Ollama',
          protocol: 'openai-compatible',
          defaultBaseUrl: 'http://host.docker.internal:11434/v1',
          suggestedModels: ['qwen2.5:7b'],
          isFreeTierAvailable: true,
          allowLocalAddressDefault: true,
          useSystemProxyDefault: false,
          docHint: 'docker hint',
        },
      ],
    },
  }),
  listProfiles: vi.fn().mockResolvedValue({
    data: {
      profiles: [
        {
          id: 'p1',
          name: '智谱测试',
          presetId: 'zhipu',
          protocol: 'openai-compatible',
          baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
          hasApiKey: true,
          apiKeyMasked: 'sk-****1234',
          model: 'glm-4-flash',
          allowLocalAddress: false,
          useSystemProxy: false,
          enableToolCalling: true,
          temperature: 0.2,
          isDefault: true,
          enabled: true,
          createdAt: '',
          updatedAt: '',
        },
      ],
    },
  }),
  fetchProviderModels: vi.fn().mockResolvedValue({
    data: {
      ok: true,
      models: ['deepseek-chat', 'deepseek-reasoner'],
      message: '已获取 2 个可用模型',
    },
  }),
  getSearchConfig: vi.fn().mockResolvedValue({
    data: {
      config: {
        provider: 'none',
        baseUrl: '',
        hasApiKey: false,
        apiKeyMasked: '',
        allowLocalAddress: false,
        useSystemProxy: true,
        enabled: false,
      },
    },
  }),
  testSearchConfig: vi.fn().mockResolvedValue({
    data: { ok: false, message: '不应触发请求' },
  }),
}))

vi.mock('@/api/modules/ai', () => ({
  default: mockApiAi,
}))

vi.mock('@/composables/app/auth', () => ({
  default: () => ({
    auth: (key: string) => mockPermissions.has(key),
  }),
  useAppAuth: () => ({
    auth: (key: string) => mockPermissions.has(key),
  }),
}))

vi.mock('naive-ui', async () => {
  const actual = await vi.importActual<typeof import('naive-ui')>('naive-ui')
  return {
    ...actual,
    useMessage: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), loading: () => ({ destroy: vi.fn() }) }),
    useDialog: () => ({ warning: vi.fn() }),
  }
})

describe('AiModelSettingsSection', () => {
  beforeEach(() => {
    mockPermissions.clear()
    vi.clearAllMocks()
    vi.stubGlobal('useAppAuth', () => ({
      auth: (key: string) => mockPermissions.has(key),
    }))
  })

  it('只读权限可查看本地离线引擎与脱敏模型，不展示管理入口', async () => {
    mockPermissions.add('settings:read')
    const wrapper = mount(AiModelSettingsSection, {
      props: { variant: 'web' },
      global: { stubs: { FaIcon: true } },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('本地离线规则诊断')
    expect(wrapper.text()).not.toContain('免费本地')
    expect(wrapper.text()).toContain('智谱测试')
    expect(wrapper.text()).toContain('sk-****1234')
    expect(wrapper.text()).not.toContain('添加模型')
  })

  it('写权限可展开两段式精简配置面板并拉取可用模型', async () => {
    mockPermissions.add('settings:read')
    mockPermissions.add('settings:write')
    const wrapper = mount(AiModelSettingsSection, {
      props: { variant: 'desktop' },
      global: { stubs: { FaIcon: true } },
    })
    await flushPromises()

    const addBtn = wrapper.findAll('button').find(b => b.text().includes('添加模型'))
    expect(addBtn).toBeDefined()
    await addBtn!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('内置提供商')
    expect(wrapper.text()).toContain('自定义 API')
    expect(wrapper.text()).toContain('获取可用模型')

    const fetchBtn = wrapper.findAll('button').find(b => b.text().includes('获取可用模型'))
    expect(fetchBtn).toBeDefined()
    await fetchBtn!.trigger('click')
    await flushPromises()

    expect(mockApiAi.fetchProviderModels).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toContain('已获取 2 个可用模型')

    // 验证折叠按钮文案统一且包含通俗化联网提示
    expect(wrapper.text()).toContain('Steam 创意工坊 Mod 信息')
    const expandBtns = wrapper.findAll('button').filter(b => b.text().trim() === '展开')
    expect(expandBtns.length).toBe(2)

    // 展开高级设置验证回复随机度（温度）与允许本地/内网地址标签
    const advHeader = wrapper.findAll('.n-collapse-item__header-main').find(el => el.text().includes('高级设置'))
    expect(advHeader).toBeDefined()
    await advHeader!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('回复随机度（温度）')
    expect(wrapper.text()).toContain('允许本地/内网地址')
  })

  it('联网搜索缺少 API Key 时高亮对应必填框且不展示底栏文字提示，输入后自动清除高亮', async () => {
    mockPermissions.add('settings:read')
    mockPermissions.add('settings:write')
    const wrapper = mount(AiModelSettingsSection, {
      props: { variant: 'desktop' },
      global: { stubs: { FaIcon: true } },
    })
    await flushPromises()

    const expandSearchBtn = wrapper.findAll('button').find(b => b.text().trim() === '展开')
    expect(expandSearchBtn).toBeDefined()
    await expandSearchBtn!.trigger('click')
    await flushPromises()

    const providerSelect = wrapper.findComponent(NSelect)
    expect(providerSelect.exists()).toBe(true)
    providerSelect.vm.$emit('update:value', 'bocha')
    await flushPromises()

    const testSearchBtn = wrapper.findAll('button').find(b => b.text().includes('测试搜索'))
    expect(testSearchBtn).toBeDefined()
    await testSearchBtn!.trigger('click')
    await flushPromises()

    expect(mockApiAi.testSearchConfig).not.toHaveBeenCalled()
    expect(wrapper.text()).not.toContain('请填写搜索引擎 API Key')
    expect(wrapper.find('button[aria-label="关闭提示"]').exists()).toBe(false)

    const apiKeyInput = wrapper.find('input[type="password"]')
    expect(apiKeyInput.exists()).toBe(true)
    expect(apiKeyInput.element.closest('.n-input')?.classList.contains('n-input--error-status')).toBe(true)

    await apiKeyInput.setValue('sk-test')
    await flushPromises()
    expect(apiKeyInput.element.closest('.n-input')?.classList.contains('n-input--error-status')).toBe(false)
  })
})
