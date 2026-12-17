import { flushPromises, mount } from '@vue/test-utils'
import { NAlert } from 'naive-ui'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, inject, onActivated, onDeactivated, onMounted, reactive } from 'vue'
import DesktopWorkbenchLayout from '../DesktopWorkbenchLayout.vue'
import { DESKTOP_WORKBENCH_INSTANCES_KEY } from '../desktop-preferences'
import { DESKTOP_PATHS, DESKTOP_ROUTE_NAMES } from '../desktop-routes'

const {
  pushMock,
  replaceMock,
  mockRoute,
  getInstanceListMock,
  deleteInstanceMock,
  getRoomSummariesMock,
  getDesktopNetworkSettingsMock,
  updateDesktopPreferencesMock,
} = vi.hoisted(() => ({
  pushMock: vi.fn(),
  replaceMock: vi.fn(),
  mockRoute: {
    path: '/desktop/world/inst-1/overview',
    name: 'desktopWorldOverview',
    params: { instanceId: 'inst-1' } as Record<string, string>,
    query: {} as Record<string, string>,
  },
  getInstanceListMock: vi.fn(),
  deleteInstanceMock: vi.fn(),
  getRoomSummariesMock: vi.fn(),
  getDesktopNetworkSettingsMock: vi.fn(),
  updateDesktopPreferencesMock: vi.fn(),
}))

const reactiveRoute = reactive(mockRoute)

vi.mock('vue-router', () => ({
  useRoute: () => reactiveRoute,
  useRouter: () => ({ push: pushMock, replace: replaceMock }),
}))

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({ auth: () => true }),
}))

vi.mock('@/store/modules/app/account', () => ({
  useAppAccountStore: () => ({ isGuestRole: false }),
}))

vi.mock('@/composables/useScheduleRunNotifier', () => ({
  useScheduleRunNotifier: vi.fn(),
}))

vi.mock('@/api/modules/instance', () => ({
  default: {
    getInstanceList: getInstanceListMock,
    getInstanceConnectInfo: vi.fn().mockResolvedValue({ data: { command: 'c_connect("127.0.0.1", 10999)' } }),
    getInstanceWorldState: vi.fn().mockResolvedValue({ data: { available: false, cycles: null, season: null } }),
    startInstance: vi.fn(),
    stopInstance: vi.fn(),
    updateInstance: vi.fn(),
    deleteInstance: deleteInstanceMock,
  },
}))

vi.mock('@/api/modules/dst-summary', () => ({
  default: {
    getRoomSummaries: getRoomSummariesMock,
  },
}))

vi.mock('@/api/modules/system', () => ({
  default: {
    getDesktopNetworkSettings: getDesktopNetworkSettingsMock,
  },
}))

vi.mock('@/api/modules/cluster', () => ({
  default: {
    getClusterConfig: vi.fn(),
    saveClusterConfig: vi.fn(),
  },
}))

vi.mock('@/api/modules/backup', () => ({
  default: {
    importLocalSaveDirectory: vi.fn(),
  },
}))

vi.mock('naive-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('naive-ui')>()
  return {
    ...actual,
    useMessage: () => ({
      success: vi.fn(),
      error: vi.fn(),
      warning: vi.fn(),
      info: vi.fn(),
    }),
  }
})

const sampleInstances = [
  {
    id: 'inst-1',
    nodeId: 'local-node',
    name: '主世界档',
    gameCode: '343050',
    status: 'stopped',
    installPath: 'D:\\BubbleSharkData\\instances\\inst-1',
    configPath: null,
    queryPort: null,
    gamePort: 10999,
    rconPort: null,
    lastCommand: null,
    lastError: null,
    lastErrorPhase: null,
    runtimeWarning: null,
    runtimeReadyAt: null,
    runtimeFailureKind: null,
    unexpectedExitAt: null,
    installLogStatus: 'success',
    installPercent: 100,
    installLogUpdatedAt: null,
    updateAvailable: false,
    localBuildId: '1',
    remoteBuildId: '1',
    updateCheckedAt: null,
    runtimeStartedAt: null,
    autoStart: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'inst-2',
    nodeId: 'local-node',
    name: '测试档二',
    gameCode: '343050',
    status: 'stopped',
    installPath: 'D:\\BubbleSharkData\\instances\\inst-2',
    configPath: null,
    queryPort: null,
    gamePort: 11001,
    rconPort: null,
    lastCommand: null,
    lastError: null,
    lastErrorPhase: null,
    runtimeWarning: null,
    runtimeReadyAt: null,
    runtimeFailureKind: null,
    unexpectedExitAt: null,
    installLogStatus: 'success',
    installPercent: 100,
    installLogUpdatedAt: null,
    updateAvailable: false,
    localBuildId: '1',
    remoteBuildId: '1',
    updateCheckedAt: null,
    runtimeStartedAt: null,
    autoStart: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
]

describe('DesktopWorkbenchLayout.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    reactiveRoute.path = '/desktop/world/inst-1/overview'
    reactiveRoute.name = DESKTOP_ROUTE_NAMES.worldOverview
    reactiveRoute.params = { instanceId: 'inst-1' }
    reactiveRoute.query = {}

    getInstanceListMock.mockResolvedValue({ data: sampleInstances })
    getRoomSummariesMock.mockResolvedValue({ data: { items: [], collectedAt: '2026-01-01T00:00:00.000Z' } })
    getDesktopNetworkSettingsMock.mockResolvedValue({
      data: { lanAccessEnabled: false, port: 8888, host: '127.0.0.1', lanAddresses: [], hasCustomPassword: false },
    })
    updateDesktopPreferencesMock.mockResolvedValue({
      dataRoot: 'D:\\BubbleSharkData',
      defaultWorldRoot: 'D:\\BubbleSharkData\\instances',
      lastActiveInstanceId: 'inst-2',
      minimizeToTray: true,
      followSystemProxy: true,
    })

    window.bspDesktop = {
      version: '1.1.0',
      isPortable: false,
      consumeBootstrapSession: vi.fn(),
      pickAsciiDirectory: vi.fn(),
      suggestDefaultDataRoot: vi.fn(),
      scanLocalKleiSaves: vi.fn().mockResolvedValue([]),
      openPathInExplorer: vi.fn(),
      openExternalUrl: vi.fn(),
      getSystemProxyStatus: vi.fn(),
      setFollowSystemProxy: vi.fn(),
      checkFirewallStatus: vi.fn(),
      configureFirewallWithUac: vi.fn(),
      restartBackend: vi.fn(),
      checkAppUpdate: vi.fn(),
      downloadAndInstallUpdate: vi.fn(),
      getDesktopPreferences: vi.fn(),
      updateDesktopPreferences: updateDesktopPreferencesMock,
      changeDataRoot: vi.fn(),
      getReleaseNotes: vi.fn().mockResolvedValue({
        currentVersion: '1.2.3',
        lastSeenVersion: '1.2.3',
        hasUnread: false,
        currentEntry: null,
        versions: [],
        availableUpdate: null,
        releaseUrl: 'https://github.com/PMAT77/bubble-shark-panel/releases/tag/v1.2.3',
      }),
      markReleaseNotesSeen: vi.fn(),
      onOpenReleaseNotes: vi.fn(() => () => {}),
    }
  })

  afterEach(() => {
    delete window.bspDesktop
  })

  it('renders 224px world sidebar, 7 tabs, teleport anchors, and switches worlds with preference persistence', async () => {
    const wrapper = mount(DesktopWorkbenchLayout, {
      global: {
        stubs: {
          FaIcon: true,
          RouterView: { template: '<div data-testid="router-view-stub" />' },
        },
      },
    })
    await flushPromises()

    expect(wrapper.find('#fixed-content-before-area').exists()).toBe(true)
    expect(wrapper.find('#fixed-content-after-area').exists()).toBe(true)
    expect(wrapper.text()).toContain('我的世界 (2)')
    expect(wrapper.text()).toContain('主世界档')
    expect(wrapper.text()).toContain('测试档二')
    expect(wrapper.text()).toContain('仅本机')

    for (const label of ['概览', '世界与地形', '房间设置', '模组', '玩家', '实时控制台', '备份与定时']) {
      expect(wrapper.text()).toContain(label)
    }

    const secondWorldBtn = wrapper.findAll('aside button').find(btn => btn.text().includes('测试档二'))
    expect(secondWorldBtn).toBeDefined()
    await secondWorldBtn!.trigger('click')
    await flushPromises()

    expect(updateDesktopPreferencesMock).toHaveBeenCalledWith({ lastActiveInstanceId: 'inst-2' })
    expect(pushMock).toHaveBeenCalledWith({
      name: DESKTOP_ROUTE_NAMES.worldOverview,
      params: { instanceId: 'inst-2' },
    })

    // 切到全部世界总览时左栏常驻，右侧控制条与 7 Tab 隐藏
    reactiveRoute.path = DESKTOP_PATHS.gallery
    reactiveRoute.name = DESKTOP_ROUTE_NAMES.gallery
    reactiveRoute.params = {}
    await flushPromises()

    expect(wrapper.text()).toContain('我的世界 (2)')
    expect(wrapper.find('nav[aria-label="世界工作台页签"]').exists()).toBe(false)
  })

  it('provides read-only workbench instances snapshot and preserves NodeInstanceDetail via KeepAlive across tab switches', async () => {
    let mountedOverviewCount = 0
    let activatedOverviewCount = 0
    let deactivatedOverviewCount = 0
    let readInjectedNames = (): string[] => []

    const MockOverviewPage = defineComponent({
      name: 'NodeInstanceDetail',
      setup() {
        const workbenchInstances = inject(DESKTOP_WORKBENCH_INSTANCES_KEY, null)
        readInjectedNames = () => workbenchInstances?.value.map(item => item.name) ?? []
        onMounted(() => {
          mountedOverviewCount += 1
        })
        onActivated(() => {
          activatedOverviewCount += 1
        })
        onDeactivated(() => {
          deactivatedOverviewCount += 1
        })
        return () => h('div', { 'data-testid': 'mock-overview' }, workbenchInstances?.value.map(item => item.name).join(',') ?? '')
      },
    })

    const MockRoomPage = defineComponent({
      name: 'MockRoomSettings',
      setup() {
        return () => h('div', { 'data-testid': 'mock-room' }, 'room-page')
      },
    })

    const RouterViewStub = defineComponent({
      name: 'RouterView',
      setup(_, { slots }) {
        return () => slots.default?.({
          Component: reactiveRoute.name === DESKTOP_ROUTE_NAMES.worldOverview ? MockOverviewPage : MockRoomPage,
          route: reactiveRoute,
        })
      },
    })

    const wrapper = mount(DesktopWorkbenchLayout, {
      global: {
        stubs: {
          FaIcon: true,
          RouterView: RouterViewStub,
        },
      },
    })
    await flushPromises()

    expect(mountedOverviewCount).toBe(1)
    expect(activatedOverviewCount).toBe(1)
    expect(readInjectedNames()).toEqual(['主世界档', '测试档二'])
    expect(wrapper.find('[data-testid="mock-overview"]').text()).toContain('主世界档')

    // 切到房间设置，再切回概览：NodeInstanceDetail 走 KeepAlive 激活而不是重新挂载
    reactiveRoute.path = '/desktop/world/inst-1/room'
    reactiveRoute.name = DESKTOP_ROUTE_NAMES.worldRoom
    await flushPromises()

    expect(deactivatedOverviewCount).toBe(1)
    expect(wrapper.find('[data-testid="mock-room"]').exists()).toBe(true)

    reactiveRoute.path = '/desktop/world/inst-1/overview'
    reactiveRoute.name = DESKTOP_ROUTE_NAMES.worldOverview
    await flushPromises()

    expect(mountedOverviewCount).toBe(1)
    expect(activatedOverviewCount).toBe(2)
    expect(wrapper.find('[data-testid="mock-overview"]').exists()).toBe(true)
  })

  it('dismisses a startup failure for the current task and shows a later failure again', async () => {
    const legacyStartup = {
      taskId: 'task-legacy',
      status: 'failed',
      phase: 'failed',
      master: { state: 'failed' },
      caves: { state: 'stopped' },
      diagnosis: { code: 'DST_CLUSTER_TOKEN_INVALID', message: '旧版：Klei 集群令牌缺失或无效' },
    }
    const failure = {
      ...sampleInstances[0],
      status: 'error',
      lastError: '旧错误原文',
      lastErrorPhase: 'runtime',
      startup: legacyStartup,
    }
    getInstanceListMock.mockResolvedValue({ data: [failure, sampleInstances[1]] })

    const wrapper = mount(DesktopWorkbenchLayout, {
      global: { stubs: { FaIcon: true, RouterView: true } },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('上次启动失败，原因待核实')

    await wrapper.findComponent(NAlert).vm.$emit('close')
    await flushPromises()
    expect(wrapper.text()).not.toContain('上次启动失败，原因待核实')
    expect(wrapper.text()).toContain('启动失败')
    expect(wrapper.text()).toContain('重试启动')
    wrapper.unmount()

    const remounted = mount(DesktopWorkbenchLayout, {
      global: { stubs: { FaIcon: true, RouterView: true } },
    })
    await flushPromises()
    expect(remounted.text()).not.toContain('上次启动失败，原因待核实')
    remounted.unmount()

    getInstanceListMock.mockResolvedValue({
      data: [{ ...failure, startup: { ...legacyStartup, taskId: 'task-new' } }, sampleInstances[1]],
    })
    const nextFailure = mount(DesktopWorkbenchLayout, {
      global: { stubs: { FaIcon: true, RouterView: true } },
    })
    await flushPromises()
    expect(nextFailure.text()).toContain('上次启动失败，原因待核实')
    nextFailure.unmount()
  })
})
