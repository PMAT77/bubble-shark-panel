import { flushPromises, mount } from '@vue/test-utils'
import { NAlert, NModal } from 'naive-ui'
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
  importLocalSaveDirectoryMock,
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
  importLocalSaveDirectoryMock: vi.fn(),
}))

const reactiveRoute = reactive(mockRoute)

vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-router')>()
  return {
    ...actual,
    useRoute: () => reactiveRoute,
    useRouter: () => ({ push: pushMock, replace: replaceMock }),
  }
})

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
    importLocalSaveDirectory: importLocalSaveDirectoryMock,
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
      pickOfflinePackage: vi.fn(),
      suggestDefaultDataRoot: vi.fn(),
      scanLocalKleiSaves: vi.fn().mockResolvedValue([]),
      openPathInExplorer: vi.fn(),
      openExternalUrl: vi.fn(),
      getSystemProxyStatus: vi.fn(),
      setFollowSystemProxy: vi.fn(),
      checkFirewallStatus: vi.fn(),
      configureFirewallWithUac: vi.fn(),
      restartBackend: vi.fn(),
      getUpdateStatus: vi.fn(),
      checkAppUpdate: vi.fn(),
      downloadAppUpdate: vi.fn(),
      cancelAppUpdateDownload: vi.fn(),
      quitAndInstallUpdate: vi.fn(),
      downloadAndInstallUpdate: vi.fn(),
      onUpdateStatusChange: vi.fn(() => () => {}),
      getDesktopPreferences: vi.fn(),
      updateDesktopPreferences: updateDesktopPreferencesMock,
      inspectDataRoot: vi.fn(),
      discoverExistingDataRoots: vi.fn(),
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

  it('does not render duplicate header NAlert banner, uses warning tone for partial world failure, and hides failure badge when stopped', async () => {
    const partialInstance = {
      ...sampleInstances[0],
      status: 'running',
      runtimeReadyAt: '2026-01-01T00:01:00.000Z',
      lastError: '洞穴启动失败：连接超时',
      lastErrorPhase: 'runtime',
      startup: {
        taskId: 'task-partial',
        status: 'failed',
        phase: 'failed',
        master: { state: 'ready' },
        caves: { state: 'failed' },
        diagnosis: { code: 'shard_connect_timeout', message: '洞穴未能在 300 秒内连接主世界' },
      },
    }
    const stoppedWithHistory = {
      ...sampleInstances[1],
      status: 'stopped',
      lastError: '历史错误原文',
      lastErrorPhase: 'runtime',
      startup: {
        taskId: 'task-old',
        status: 'failed',
        phase: 'failed',
        master: { state: 'failed' },
        caves: { state: 'stopped' },
        diagnosis: { code: 'shard_exited', message: '历史退出' },
      },
    }
    getInstanceListMock.mockResolvedValue({ data: [partialInstance, stoppedWithHistory] })

    const wrapper = mount(DesktopWorkbenchLayout, {
      global: { stubs: { FaIcon: true, RouterView: true } },
    })
    await flushPromises()

    // 方案 A：顶栏不再渲染跨 Tab 重复的 NAlert 错误横幅
    expect(wrapper.findComponent(NAlert).exists()).toBe(false)
    // 部分世界异常统一显示琥珀黄「洞穴异常」而非红色「启动失败」
    expect(wrapper.text()).toContain('洞穴异常')
    expect(wrapper.text()).toContain('主世界运行中 · 洞穴异常')
    expect(wrapper.text()).not.toContain('启动失败')
    expect(wrapper.text()).toContain('安全停服')
    // 已停服实例的侧边栏不再残留历史红字
    expect(wrapper.text()).not.toContain('点击查看')
    // 非概览 Tab 时顶栏状态徽章可点击跳回概览
    reactiveRoute.path = '/desktop/world/inst-1/mods'
    reactiveRoute.name = DESKTOP_ROUTE_NAMES.worldMods
    await flushPromises()
    const statusBadgeBtn = wrapper.findAll('header button').find(btn => btn.text().includes('洞穴异常'))
    expect(statusBadgeBtn).toBeDefined()
    await statusBadgeBtn!.trigger('click')
    expect(pushMock).toHaveBeenCalledWith({
      name: DESKTOP_ROUTE_NAMES.worldOverview,
      params: { instanceId: 'inst-1' },
    })
    wrapper.unmount()
  })

  it('prevents concurrent or duplicate local save imports and locks controls while importing', async () => {
    let resolveImport!: () => void
    importLocalSaveDirectoryMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveImport = () => resolve({ data: { isSuccess: true } })
    }))
    window.bspDesktop!.scanLocalKleiSaves = vi.fn().mockResolvedValue([
      {
        id: 'save-1',
        clusterDirName: 'Cluster_1',
        clusterPath: 'C:\\Saves\\Cluster_1',
        clusterName: '存档一',
        sourceLabel: '文档目录',
        hasMaster: true,
        hasCaves: true,
        hasTokenFile: true,
        modCount: 2,
        sizeBytes: 1024,
        updatedAt: null,
      },
      {
        id: 'save-2',
        clusterDirName: 'Cluster_2',
        clusterPath: 'C:\\Saves\\Cluster_2',
        clusterName: '存档二',
        sourceLabel: '文档目录',
        hasMaster: true,
        hasCaves: false,
        hasTokenFile: false,
        modCount: 0,
        sizeBytes: 1024,
        updatedAt: null,
      },
    ])

    const wrapper = mount(DesktopWorkbenchLayout, {
      global: { stubs: { FaIcon: true, RouterView: true } },
    })
    await flushPromises()

    const openImportBtn = wrapper.findAll('aside button').find(btn => btn.text().trim() === '导入')
    expect(openImportBtn).toBeDefined()
    await openImportBtn!.trigger('click')
    await flushPromises()

    const importBtns = () => [...document.body.querySelectorAll('button')].filter(btn => btn.textContent?.trim() === '导入')
    const modalButtons = importBtns().filter(btn => !wrapper.element.contains(btn))
    expect(modalButtons).toHaveLength(2)

    modalButtons[0]!.click()
    await flushPromises()
    // 尝试连续点击第一个和第二个按钮
    modalButtons[0]!.click()
    modalButtons[1]!.click()
    await flushPromises()

    expect(importLocalSaveDirectoryMock).toHaveBeenCalledTimes(1)
    expect(modalButtons[0]!.disabled).toBe(true)
    expect(modalButtons[1]!.disabled).toBe(true)
    const importModal = wrapper.findAllComponents(NModal).find(m => m.props('title') === '导入本机客户端存档')
    expect(importModal?.props('maskClosable')).toBe(false)
    expect(importModal?.props('closable')).toBe(false)

    resolveImport()
    await flushPromises()
    wrapper.unmount()
  })
})
