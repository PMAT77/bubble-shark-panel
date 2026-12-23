import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import AiChatPanel from './AiChatPanel.vue'
import { useAiAssistant } from '@/composables/useAiAssistant'
import type { AiStreamEvent } from '@/api/modules/ai'

const mockPermissions = new Set<string>(['ai:diagnose', 'instance:read', 'settings:write'])
const mockAccountStore = reactive({
  isLogin: true,
  token: 'test-token',
})

const mockStreamChat = vi.hoisted(() => vi.fn())
const mockGetCapabilities = vi.hoisted(() => vi.fn())
const mockApiAi = vi.hoisted(() => ({
  getCapabilities: mockGetCapabilities,
  listSessions: vi.fn().mockResolvedValue({
    data: {
      sessions: [
        { id: 's1', instanceId: 'inst-1', title: '测试会话', mode: 'local', profileId: null, createdAt: '', updatedAt: '' },
      ],
    },
  }),
  listSessionMessages: vi.fn(),
  deleteSession: vi.fn(),
  streamChat: mockStreamChat,
}))

vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-router')>()
  return {
    ...actual,
    useRouter: () => ({ push: vi.fn() }),
  }
})

vi.mock('@/composables/app/auth', () => ({
  default: () => ({ auth: (key: string) => mockPermissions.has(key) }),
  useAppAuth: () => ({ auth: (key: string) => mockPermissions.has(key) }),
}))

vi.mock('@/store/modules/app/account', () => ({
  useAppAccountStore: () => mockAccountStore,
}))

vi.mock('@/api/modules/ai', () => ({
  default: mockApiAi,
  AI_LOCAL_PROFILE_ID: 'local',
  DEFAULT_AI_CONTEXT_OPTIONS: {
    includeLogs: true,
    includeMods: true,
    includeConfig: true,
    redactPlayerIds: true,
    redactPaths: true,
    redactPublicIps: true,
  },
}))

vi.mock('@/api/modules/instance', () => ({
  default: {
    getInstanceList: vi.fn().mockResolvedValue({
      data: [{ id: 'inst-1', name: 'MyDSTWorld' }],
    }),
  },
}))

vi.mock('naive-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('naive-ui')>()
  return {
    ...actual,
    useMessage: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }),
  }
})

describe('AiChatPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetCapabilities.mockResolvedValue({
      data: {
        runtimeMode: 'desktop',
        models: [],
        searchConfigured: false,
        searchProviderLabel: '未配置',
        workshopOnlineSupported: true,
      },
    })
    const assistant = useAiAssistant()
    assistant.selectedInstanceId.value = 'inst-1'
    assistant.selectedProfileId.value = 'local'
    assistant.thinkingEnabled.value = false
    assistant.attachedContexts.logs = false
    assistant.attachedContexts.mods = false
    assistant.attachedContexts.config = false

    vi.stubGlobal('useAppAuth', () => ({ auth: (key: string) => mockPermissions.has(key) }))
    vi.stubGlobal('useAppAccountStore', () => mockAccountStore)
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
  })

  it('默认输入框干净不挂芯片，支持 @ 弹出附加并点击 × 移除', async () => {
    const wrapper = mount(AiChatPanel, {
      props: { variant: 'desktop' },
      global: { stubs: { FaIcon: true } },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('本地离线')
    expect(wrapper.text()).not.toContain('免费本地')
    expect(wrapper.text()).not.toContain('已脱敏')
    expect(wrapper.text()).not.toContain('@运行日志')
    expect(wrapper.text()).toContain('深度思考')
    expect(wrapper.text()).toContain('一键体检')

    // 输入 @ 弹出上下文选择菜单并选中运行日志附加芯片
    const textarea = wrapper.find('textarea')
    await textarea.setValue('@')
    await flushPromises()
    expect(wrapper.find('[role="listbox"]').exists()).toBe(true)

    const logOption = wrapper.findAll('[role="listbox"] button').find(b => b.text().includes('@运行日志'))
    expect(logOption).toBeDefined()
    await logOption!.trigger('mousedown')
    await flushPromises()
    expect(useAiAssistant().attachedContexts.logs).toBe(true)
    expect(wrapper.text()).toContain('@运行日志')
    expect((textarea.element as HTMLTextAreaElement).value).toBe('')

    // 点击移除运行日志芯片
    await wrapper.find('button[aria-label="移除运行日志"]').trigger('click')
    expect(useAiAssistant().attachedContexts.logs).toBe(false)
    expect(wrapper.text()).not.toContain('@运行日志')
  })

  it('自定义模型模式支持开启深度思考透传 thinking、实时展示思考链，且不渲染本地体检卡', async () => {
    mockGetCapabilities.mockResolvedValueOnce({
      data: {
        runtimeMode: 'desktop',
        models: [
          { id: 'p-ds', name: 'DeepSeek', model: 'deepseek-chat', protocol: 'openai-compatible', isDefault: true, supportsNativeWebSearch: false },
        ],
        searchConfigured: false,
        searchProviderLabel: '未配置',
        workshopOnlineSupported: true,
      },
    })

    mockStreamChat.mockImplementationOnce(async (_payload, _token, handlers: { onEvent: (e: AiStreamEvent) => void }) => {
      handlers.onEvent({
        type: 'meta',
        data: { sessionId: 's1', userMessageId: 'u1', mode: 'llm', modelLabel: 'DeepSeek (deepseek-chat)', webSearch: false },
      })
      handlers.onEvent({
        type: 'report',
        data: {
          instanceId: 'inst-1',
          instanceName: 'MyDSTWorld',
          generatedAt: '',
          healthStatus: 'warning',
          summary: 'SHOULD_NOT_RENDER_FOR_LLM',
          findings: [],
          contextSummary: {
            instanceId: 'inst-1',
            instanceName: 'MyDSTWorld',
            status: 'running',
            runtimeMode: 'desktop',
            worldCount: 1,
            logLinesCount: 5,
            modCount: 1,
            enabledModCount: 1,
            includeLogs: true,
            includeMods: true,
            includeConfig: true,
            redaction: { secrets: 0, playerIds: 0, paths: 0, ips: 0 },
          },
        },
      })
      handlers.onEvent({ type: 'thinking', data: { text: '先判断是否为普通打招呼' } })
      handlers.onEvent({ type: 'delta', data: { text: '你好！有什么可以帮你的？' } })
      handlers.onEvent({ type: 'done', data: { sessionId: 's1', messageId: 'a1', durationMs: 200 } })
    })

    const wrapper = mount(AiChatPanel, {
      props: { variant: 'desktop' },
      global: { stubs: { FaIcon: true } },
    })
    await flushPromises()

    // 开启深度思考开关
    const thinkingBtn = wrapper.findAll('button').find(b => b.text().includes('深度思考'))
    expect(thinkingBtn).toBeDefined()
    await thinkingBtn!.trigger('click')
    expect(useAiAssistant().thinkingEnabled.value).toBe(true)

    await wrapper.find('textarea').setValue('你好')
    await wrapper.findAll('button').find(b => b.text().includes('发送诊断'))!.trigger('click')
    await flushPromises()

    const sentPayload = mockStreamChat.mock.calls[0]?.[0]
    expect(sentPayload.thinking).toBe(true)
    expect(sentPayload.explicitContext).toBe(false)
    expect(wrapper.text()).toContain('已深度思考')
    expect(wrapper.text()).toContain('你好！有什么可以帮你的？')
    expect(wrapper.text()).not.toContain('SHOULD_NOT_RENDER_FOR_LLM')
    expect(wrapper.text()).not.toContain('本地离线体检')
  })

  it('本地离线无关输入展示引导卡而非体检卡，体检报告使用「查看相关日志」文案', async () => {
    const summaryBase = {
      instanceId: 'inst-1',
      instanceName: 'MyDSTWorld',
      status: 'running',
      runtimeMode: 'desktop',
      worldCount: 1,
      logLinesCount: 5,
      modCount: 1,
      enabledModCount: 1,
      includeLogs: true,
      includeMods: true,
      includeConfig: true,
      redaction: { secrets: 0, playerIds: 0, paths: 0, ips: 0 },
    }

    mockStreamChat.mockImplementationOnce(async (_payload, _token, handlers: { onEvent: (e: AiStreamEvent) => void }) => {
      handlers.onEvent({
        type: 'meta',
        data: { sessionId: 's1', userMessageId: 'u1', mode: 'local', modelLabel: '本地离线规则诊断', webSearch: false },
      })
      handlers.onEvent({
        type: 'report',
        data: {
          instanceId: 'inst-1',
          instanceName: 'MyDSTWorld',
          generatedAt: '',
          healthStatus: 'warning',
          summary: '当前为本地离线规则模式，仅支持一键体检与故障关键词检索，暂不支持自由对话。',
          findings: [],
          contextSummary: summaryBase,
          queryIntent: 'unrecognized_chat',
          otherFindingsCount: 1,
        },
      })
      handlers.onEvent({ type: 'done', data: { sessionId: 's1', messageId: 'a1', durationMs: 20 } })
    })

    const wrapper = mount(AiChatPanel, {
      props: { variant: 'desktop' },
      global: { stubs: { FaIcon: true } },
    })
    await flushPromises()

    await wrapper.find('textarea').setValue('123')
    await wrapper.findAll('button').find(b => b.text().includes('发送诊断'))!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('暂不支持自由对话')
    expect(wrapper.text()).toContain('检测到当前实例存在 1 项待排查问题')
    expect(wrapper.text()).toContain('运行完整离线体检')

    mockStreamChat.mockImplementationOnce(async (_payload, _token, handlers: { onEvent: (e: AiStreamEvent) => void }) => {
      handlers.onEvent({
        type: 'meta',
        data: { sessionId: 's1', userMessageId: 'u2', mode: 'local', modelLabel: '本地离线规则诊断', webSearch: false },
      })
      handlers.onEvent({
        type: 'report',
        data: {
          instanceId: 'inst-1',
          instanceName: 'MyDSTWorld',
          generatedAt: '',
          healthStatus: 'warning',
          summary: '共检出 0 项严重问题、1 项警告。',
          queryIntent: 'full_check',
          otherFindingsCount: 0,
          contextSummary: summaryBase,
          findings: [
            {
              ruleId: 'mod:download_failed',
              severity: 'warning',
              category: 'mod',
              title: '1 个已启用 Mod 下载或安装失败',
              summary: '失败项：Abigail Skins',
              evidence: ['workshop-3760349961: timeout'],
              steps: ['前往模组管理重试下载'],
              actions: [{ type: 'navigate_mods', label: '前往模组管理', instanceId: 'inst-1' }],
            },
          ],
        },
      })
      handlers.onEvent({ type: 'done', data: { sessionId: 's1', messageId: 'a2', durationMs: 30 } })
    })

    await wrapper.findAll('button').find(b => b.text().includes('运行完整离线体检'))!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('查看相关日志')
    expect(wrapper.text()).not.toContain('查看脱敏证据')
    expect(wrapper.text()).toContain('排查建议')
  })
})
