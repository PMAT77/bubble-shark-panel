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

function dispatchPointer(
  target: EventTarget,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  init: { clientX: number, clientY: number, button?: number, pointerId?: number },
) {
  const pointerId = init.pointerId ?? 1
  const event = typeof PointerEvent === 'function'
    ? new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: init.clientX,
        clientY: init.clientY,
        button: init.button ?? 0,
        pointerId,
      })
    : new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: init.clientX,
        clientY: init.clientY,
        button: init.button ?? 0,
      })
  if (!('pointerId' in event) || (event as PointerEvent).pointerId !== pointerId) {
    Object.defineProperty(event, 'pointerId', {
      value: pointerId,
      configurable: true,
    })
  }
  target.dispatchEvent(event)
}

function setViewportSize(width: number, height: number) {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true })
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true, writable: true })
}

describe('AiFloatingWidget', () => {
  beforeEach(() => {
    window.localStorage.clear()
    setViewportSize(1280, 800)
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
      global: { stubs: { teleport: true, FaIcon: true, AiChatPanel: true } },
    })
    expect(wrapper.find('button[aria-label="打开 AI 日志诊断"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('持有权限时渲染泡泡鲨鱼品牌标、灵动岛融边并默认静默吸附右侧且避开底部操作栏', async () => {
    vi.useFakeTimers()
    try {
      mockPermissions.add('ai:diagnose')
      const wrapper = mount(AiFloatingWidget, {
        props: { variant: 'desktop' },
        global: { stubs: { teleport: true, FaIcon: true, AiChatPanel: true } },
      })
      await wrapper.vm.$nextTick()
      const getBtn = () => wrapper.find('button[aria-label="打开 AI 日志诊断"]')
      expect(getBtn().exists()).toBe(true)
      expect(getBtn().classes()).toContain('ai-island-trigger--desktop')
      expect(getBtn().classes()).toContain('z-1035')
      expect(getBtn().attributes('data-dock-edge')).toBe('right')
      expect(getBtn().attributes('data-idle')).toBe('true')
      expect(getBtn().attributes('data-merge')).toBe('1.00')
      expect((getBtn().element as HTMLElement).style.right).toBe('0px')
      expect(getBtn().findAll('.ai-island-fillet')).toHaveLength(2)
      expect(getBtn().find('.ai-brand-icon').exists()).toBe(true)
      const top = Number.parseFloat((getBtn().element as HTMLElement).style.top)
      expect(top).toBeLessThanOrEqual(666)
      expect(useAiAssistant().selectedInstanceId.value).toBe('inst-42')

      // 悬停唤醒展开文字 + 触发丝绸高光，移开 260ms 后丝滑收拢
      await getBtn().trigger('mouseenter')
      expect(getBtn().attributes('data-idle')).toBe('false')
      expect(getBtn().classes()).toContain('ai-island-trigger--expanded')
      await getBtn().trigger('mouseleave')
      vi.advanceTimersByTime(300)
      await wrapper.vm.$nextTick()
      expect(getBtn().attributes('data-idle')).toBe('true')
      wrapper.unmount()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('拖拽走 GPU translate3d 与距离连续融边，松手弹簧吸附左边缘且不误触打开面板', async () => {
    vi.useFakeTimers()
    try {
      mockPermissions.add('ai:diagnose')
      const assistant = useAiAssistant()
      const wrapper = mount(AiFloatingWidget, {
        props: { variant: 'desktop' },
        global: { stubs: { teleport: true, FaIcon: true, AiChatPanel: true } },
      })
      await wrapper.vm.$nextTick()

      const getBtn = () => wrapper.find('button[aria-label="打开 AI 日志诊断"]')
      // 模拟真实浏览器拖拽流程：先 mouseenter，再 pointerdown + focus，拖走松手后无 mouseleave/blur
      await getBtn().trigger('mouseenter')
      const el = getBtn().element as HTMLElement
      vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
        x: 1176,
        y: 660,
        left: 1176,
        top: 660,
        right: 1280,
        bottom: 704,
        width: 104,
        height: 44,
        toJSON: () => ({}),
      } as DOMRect)

      dispatchPointer(el, 'pointerdown', { clientX: 1200, clientY: 680, pointerId: 1 })
      await getBtn().trigger('focus')
      // 拖到屏幕中左侧（远离边缘 -> merge 降为 0）
      dispatchPointer(window, 'pointermove', { clientX: 200, clientY: 320, pointerId: 1 })
      await wrapper.vm.$nextTick()
      expect(getBtn().attributes('data-dragging')).toBe('true')
      expect(getBtn().attributes('data-idle')).toBe('false')
      expect(getBtn().attributes('data-merge')).toBe('0.00')
      expect((getBtn().element as HTMLElement).style.transform).toContain('translate3d(176.00px,')

      // 拖入左边缘 40px 融合区（x = 20px -> 0 < merge < 1 连续融边）
      dispatchPointer(window, 'pointermove', { clientX: 44, clientY: 320, pointerId: 1 })
      await wrapper.vm.$nextTick()
      const midMerge = Number.parseFloat(getBtn().attributes('data-merge') || '0')
      expect(midMerge).toBeGreaterThan(0)
      expect(midMerge).toBeLessThan(1)

      // 模拟在偏离最终停靠点处松手，触发物理弹簧吸附
      dispatchPointer(window, 'pointerup', { clientX: 220, clientY: 320, pointerId: 1 })
      await wrapper.vm.$nextTick()

      // 紧随拖拽松手的 click 不应误开面板
      await getBtn().trigger('click')
      expect(assistant.open.value).toBe(false)

      // 推进帧让弹簧收敛至左边缘完全融边，并自动收拢为静默态
      vi.advanceTimersByTime(1500)
      await wrapper.vm.$nextTick()

      expect(getBtn().attributes('data-dragging')).toBe('false')
      expect(getBtn().attributes('data-dock-edge')).toBe('left')
      expect(getBtn().attributes('data-merge')).toBe('1.00')
      expect(getBtn().attributes('data-idle')).toBe('true')
      expect((getBtn().element as HTMLElement).style.left).toBe('0px')

      // 再次正常单击应打开诊断面板
      await getBtn().trigger('click')
      expect(assistant.open.value).toBe(true)
      wrapper.unmount()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('持久化停靠侧与高度比例，重挂载与窗口缩放后仍贴边且兼容 Web 端样式', async () => {
    mockPermissions.add('ai:diagnose')
    window.localStorage.setItem(
      'bsp_ai_floating_widget_pos_web',
      JSON.stringify({ edge: 'left', yRatio: 0.5 }),
    )

    const wrapper = mount(AiFloatingWidget, {
      props: { variant: 'web' },
      global: { stubs: { teleport: true, FaIcon: true, AiChatPanel: true } },
    })
    await wrapper.vm.$nextTick()
    const getBtn = () => wrapper.find('button[aria-label="打开 AI 日志诊断"]')
    expect(getBtn().classes()).toContain('ai-island-trigger--web')
    expect(getBtn().attributes('data-dock-edge')).toBe('left')
    expect((getBtn().element as HTMLElement).style.left).toBe('0px')

    // 使用方向键切回右侧并测试窗口缩放重新对齐右边缘与安全高度
    await getBtn().trigger('keydown', { key: 'ArrowRight' })
    expect(getBtn().attributes('data-dock-edge')).toBe('right')
    expect((getBtn().element as HTMLElement).style.right).toBe('0px')

    const topBeforeMove = Number.parseFloat((getBtn().element as HTMLElement).style.top)
    await getBtn().trigger('keydown', { key: 'ArrowUp' })
    expect(Number.parseFloat((getBtn().element as HTMLElement).style.top)).toBe(topBeforeMove - 24)

    setViewportSize(960, 600)
    window.dispatchEvent(new Event('resize'))
    await wrapper.vm.$nextTick()
    expect((getBtn().element as HTMLElement).style.right).toBe('0px')
    const resizedTop = Number.parseFloat((getBtn().element as HTMLElement).style.top)
    expect(resizedTop).toBeGreaterThanOrEqual(16)
    expect(resizedTop).toBeLessThanOrEqual(600 - 44 - 16)
    wrapper.unmount()
  })

  it('Web 端展开诊断面板层级高于顶部导航栏且顶栏不被遮挡，支持关闭事件', async () => {
    mockPermissions.add('ai:diagnose')
    const assistant = useAiAssistant()
    assistant.openAiDiagnose({ instanceId: 'inst-42' })

    const wrapper = mount(AiFloatingWidget, {
      props: { variant: 'web' },
      global: {
        stubs: {
          teleport: true,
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
    wrapper.unmount()
  })
})
