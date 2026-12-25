import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import AiFloatingWidget from './AiFloatingWidget.vue'
import { useAiAssistant } from '@/composables/useAiAssistant'

const mockPermissions = new Set<string>()
const mockRoute = reactive({
  params: { instanceId: 'inst-42' } as Record<string, string>,
  query: {} as Record<string, string>,
})
const mockAccountStore = reactive({
  isLogin: true,
  token: 'test-token',
})

vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-router')>()
  return {
    ...actual,
    useRoute: () => mockRoute,
    useRouter: () => ({ push: vi.fn() }),
  }
})

vi.mock('@/composables/app/auth', () => ({
  default: () => ({
    auth: (key: string) => mockPermissions.has(key),
  }),
  useAppAuth: () => ({
    auth: (key: string) => mockPermissions.has(key),
  }),
}))

vi.mock('@/store/modules/app/account', () => ({
  useAppAccountStore: () => mockAccountStore,
}))

vi.mock('@/api/modules/ai', () => ({
  default: {
    getCapabilities: vi.fn().mockResolvedValue({
      data: {
        runtimeMode: 'native',
        models: [],
        searchConfigured: false,
        searchProviderLabel: '未配置',
        workshopOnlineSupported: true,
      },
    }),
    listSessions: vi.fn().mockResolvedValue({ data: { sessions: [] } }),
    listSessionMessages: vi.fn(),
    deleteSession: vi.fn(),
    streamChat: vi.fn(),
  },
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
    getInstanceList: vi.fn().mockResolvedValue({ data: [] }),
  },
}))

describe('AiFloatingWidget', () => {
  beforeEach(() => {
    mockPermissions.clear()
    mockAccountStore.isLogin = true
    mockRoute.params = { instanceId: 'inst-42' }
    const assistant = useAiAssistant()
    assistant.closeAiDiagnose()
    assistant.selectedInstanceId.value = ''

    vi.stubGlobal('useAppAuth', () => ({
      auth: (key: string) => mockPermissions.has(key),
    }))
    vi.stubGlobal('useAppAccountStore', () => mockAccountStore)
    vi.stubGlobal('useRoute', () => mockRoute)
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
  })

  it('无 ai:diagnose 权限时不渲染悬浮按钮', () => {
    const wrapper = mount(AiFloatingWidget, {
      props: { variant: 'web' },
      global: { stubs: { Teleport: true, FaIcon: true, AiChatPanel: true } },
    })
    expect(wrapper.find('button[aria-label="打开 AI 日志诊断"]').exists()).toBe(false)
  })

  it('持有权限时渲染双风格悬浮按钮并自动同步路由实例 ID', () => {
    mockPermissions.add('ai:diagnose')
    const wrapper = mount(AiFloatingWidget, {
      props: { variant: 'desktop' },
      global: { stubs: { Teleport: true, FaIcon: true, AiChatPanel: true } },
    })
    const btn = wrapper.find('button[aria-label="打开 AI 日志诊断"]')
    expect(btn.exists()).toBe(true)
    expect(btn.classes().join(' ')).toContain('border-[#E8923A]/50')
    expect(btn.classes().join(' ')).toContain('z-1035')
    expect(useAiAssistant().selectedInstanceId.value).toBe('inst-42')
  })

  it('Web 端展开诊断面板层级高于顶部导航栏且顶栏不被遮挡，支持关闭事件', async () => {
    mockPermissions.add('ai:diagnose')
    const assistant = useAiAssistant()
    assistant.openAiDiagnose({ instanceId: 'inst-42' })

    const wrapper = mount(AiFloatingWidget, {
      props: { variant: 'web' },
      global: {
        stubs: {
          Teleport: true,
          FaIcon: true,
          AiChatPanel: {
            template: '<button data-testid="close-stub" @click="$emit(\'close\')">关闭</button>',
          },
        },
      },
    })

    const aside = wrapper.find('aside')
    expect(aside.exists()).toBe(true)
    expect(aside.classes()).toContain('z-1040')
    expect(aside.classes()).toContain('top-4')

    await wrapper.find('[data-testid="close-stub"]').trigger('click')
    expect(assistant.open.value).toBe(false)
  })
})
