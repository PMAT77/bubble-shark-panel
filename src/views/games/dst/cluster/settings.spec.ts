import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import type { ClusterConfigDto } from '@/api/modules/cluster'
import DstRoomSettings from './settings.vue'

const {
  getClusterConfigMock,
  saveClusterConfigMock,
  beforeEachGuards,
  mockRoute,
} = vi.hoisted(() => ({
  getClusterConfigMock: vi.fn(),
  saveClusterConfigMock: vi.fn(),
  beforeEachGuards: [] as Array<(to: { name?: string, params?: Record<string, unknown> }, from: { name?: string, params?: Record<string, unknown> }) => unknown>,
  mockRoute: {
    name: 'desktopWorldRoom',
    params: { instanceId: 'inst-legacy' } as Record<string, string>,
    query: {} as Record<string, string>,
  },
}))

const reactiveRoute = reactive(mockRoute)

vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-router')>()
  return {
    ...actual,
    useRoute: () => reactiveRoute,
    useRouter: () => ({
      push: vi.fn(),
      beforeEach: (guard: (to: { name?: string, params?: Record<string, unknown> }, from: { name?: string, params?: Record<string, unknown> }) => unknown) => {
        beforeEachGuards.push(guard)
        return () => {
          const idx = beforeEachGuards.indexOf(guard)
          if (idx >= 0) beforeEachGuards.splice(idx, 1)
        }
      },
    }),
  }
})

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({ auth: () => true }),
}))

vi.mock('@/composables/useHostMemoryGuidance', () => ({
  useHostMemoryGuidance: () => ({
    guidance: { value: null },
    loading: { value: false },
    error: { value: null },
    refresh: vi.fn(),
  }),
}))

vi.mock('@/api/modules/cluster', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/modules/cluster')>()
  return {
    ...actual,
    default: {
      getClusterConfig: getClusterConfigMock,
      saveClusterConfig: saveClusterConfigMock,
    },
  }
})

vi.mock('@/api/modules/instance', () => ({
  default: {
    restartInstance: vi.fn(),
  },
}))

vi.mock('naive-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('naive-ui')>()
  return {
    ...actual,
    useDialog: () => ({ warning: vi.fn() }),
    useMessage: () => ({
      success: vi.fn(),
      error: vi.fn(),
      warning: vi.fn(),
      info: vi.fn(),
    }),
    useNotification: () => ({ warning: vi.fn(), error: vi.fn() }),
  }
})

function buildClusterDto(overrides: Partial<ClusterConfigDto> = {}): ClusterConfigDto {
  return {
    instanceId: 'inst-legacy',
    instanceName: '旧存档世界',
    instanceStatus: 'stopped',
    networkMode: 'offline',
    clusterName: 'Legacy World',
    clusterDescription: '',
    clusterPassword: '',
    gameMode: 'survival',
    maxPlayers: 6,
    pvp: false,
    pauseWhenEmpty: true,
    voteEnabled: true,
    clusterIntention: 'cooperative',
    clusterLanguage: 'zh',
    clusterLanguageDefaulted: true,
    tickRate: 15,
    whitelistSlots: 0,
    maxSnapshots: 6,
    shardEnabled: false,
    managedWorlds: false,
    bindIp: '127.0.0.1',
    masterIp: '127.0.0.1',
    masterPort: 10888,
    clusterKey: 'supersecretkey',
    steamGroupOnly: false,
    steamGroupId: '0',
    steamGroupAdmins: false,
    clusterTokenConfigured: false,
    clusterTokenMasked: null,
    panelRoomSaved: false,
    configDirty: false,
    effectiveHints: [],
    warnings: [],
    ...overrides,
  }
}

describe('DstRoomSettings.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    beforeEachGuards.length = 0
  })

  it('已停止的旧存档缺失 cluster_language 时允许直接保存默认中文且不触发离开拦截', async () => {
    getClusterConfigMock
      .mockResolvedValueOnce({ data: buildClusterDto({ clusterLanguageDefaulted: true }) })
      .mockResolvedValueOnce({ data: buildClusterDto({ clusterLanguageDefaulted: false }) })
    saveClusterConfigMock.mockResolvedValueOnce({ data: { saved: true, restarted: false } })

    const originalConfirm = window.confirm
    const confirmSpy = vi.fn().mockReturnValue(true)
    window.confirm = confirmSpy

    try {
      const wrapper = mount(DstRoomSettings, {
        global: {
          stubs: {
            FaPageMain: { template: '<div><slot name="title" /><slot /></div>' },
            FaFixedBar: { template: '<div class="fixed-bar-stub"><slot /></div>' },
            FaIcon: true,
            DstEmojiPicker: true,
            AppHostMemoryAlert: true,
          },
        },
      })

      await flushPromises()

      const bar = wrapper.find('.fixed-bar-stub')
      expect(bar.text()).toContain('当前语言尚未写入配置，点击保存后生效')

      const buttons = bar.findAll('button')
      const resetBtn = buttons.find(btn => btn.text().includes('放弃修改'))!
      const saveBtn = buttons.find(btn => btn.text().includes('保存配置'))!
      expect(resetBtn.attributes('disabled')).toBeDefined()
      expect(saveBtn.attributes('disabled')).toBeUndefined()

      // 未改动任何表单字段时，路由离开守卫不应弹确认框拦截浏览用户
      expect(beforeEachGuards).toHaveLength(1)
      expect(beforeEachGuards[0]!({ name: 'other', params: {} }, { name: 'desktopWorldRoom', params: {} })).toBe(true)
      expect(confirmSpy).not.toHaveBeenCalled()

      await saveBtn.trigger('click')
      await flushPromises()

      expect(saveClusterConfigMock).toHaveBeenCalledTimes(1)
      expect(saveClusterConfigMock.mock.calls[0]?.[0]).toMatchObject({
        instanceId: 'inst-legacy',
        clusterLanguage: 'zh',
        restart: false,
      })

      expect(bar.text()).toContain('已保存')
      const reloadedSaveBtn = bar.findAll('button').find(btn => btn.text().includes('保存配置'))!
      expect(reloadedSaveBtn.attributes('disabled')).toBeDefined()

      wrapper.unmount()
    }
    finally {
      window.confirm = originalConfirm
    }
  })
})
