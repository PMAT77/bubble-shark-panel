import { flushPromises, mount } from '@vue/test-utils'
import { KeepAlive, defineComponent, h, reactive } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_ROUTE_NAMES } from '@/views/desktop/desktop-routes'
import NodeInstanceDetail from './detail.vue'

const {
  mockRoute,
  replaceMock,
  pushMock,
  getInstanceListMock,
  getClusterConfigMock,
  overviewMock,
  getModListMock,
} = vi.hoisted(() => ({
  mockRoute: {
    name: 'desktopWorldOverview',
    params: { instanceId: 'inst-1' } as Record<string, string>,
    query: {} as Record<string, string>,
  },
  replaceMock: vi.fn(),
  pushMock: vi.fn(),
  getInstanceListMock: vi.fn(),
  getClusterConfigMock: vi.fn(),
  overviewMock: vi.fn(),
  getModListMock: vi.fn(),
}))

const reactiveRoute = reactive(mockRoute)

vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-router')>()
  return {
    ...actual,
    useRoute: () => reactiveRoute,
    useRouter: () => ({ replace: replaceMock, push: pushMock }),
  }
})

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({ auth: () => true }),
}))

vi.mock('@/store/modules/app/account', () => ({
  useAppAccountStore: () => ({ isGuestRole: false }),
}))

vi.mock('./composables/useInstanceStartup', () => ({
  useInstanceStartup: () => ({
    syncStartupPolling: vi.fn(),
    stopStartupPolling: vi.fn(),
  }),
}))

vi.mock('@/api/modules/instance', () => ({
  default: {
    getInstanceList: getInstanceListMock,
    getInstanceConnectInfo: vi.fn(),
    getInstanceWorldState: vi.fn(),
    getManagedWorldState: vi.fn(),
  },
}))

vi.mock('@/api/modules/cluster', () => ({
  default: {
    getClusterConfig: getClusterConfigMock,
    getOnlinePlayers: vi.fn(),
  },
}))

vi.mock('@/api/modules/mod', () => ({
  default: {
    getModList: getModListMock,
  },
}))

vi.mock('@/api/modules/world-config', () => ({
  default: {
    overview: overviewMock,
  },
}))

const sampleInstance = {
  id: 'inst-1',
  nodeId: 'local-node',
  name: 'MyDSTWorld',
  gameCode: '343050',
  status: 'stopped',
  autoStart: false,
  installPath: 'D:\\BubbleSharkData\\instances\\inst-1',
  configPath: null,
  queryPort: null,
  gamePort: 10999,
  rconPort: null,
  createdAt: '2026-12-07T00:00:00.000Z',
  updatedAt: '2026-12-07T00:00:00.000Z',
  updateAvailable: false,
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function mountKeepAliveDetail() {
  const Host = defineComponent({
    setup() {
      return () => h(KeepAlive, null, { default: () => h(NodeInstanceDetail) })
    },
  })
  return mount(Host, {
    global: {
      stubs: {
        FaPageMain: { template: '<div><slot name="title" /><slot /></div>' },
        FaIcon: true,
        CommandCenterCard: true,
        InstanceFilesCard: true,
        InstanceMigrationCard: true,
        InstanceControlCard: {
          template: '<button data-testid="trigger-child-refresh" @click="$emit(\'refreshed\')">child-refresh</button>',
          emits: ['refreshed'],
        },
        RoomOverviewCard: true,
        WorldOverviewCard: true,
      },
    },
  })
}

describe('detail.vue KeepAlive 与刷新按钮状态', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reactiveRoute.name = DESKTOP_ROUTE_NAMES.worldOverview
    reactiveRoute.params = { instanceId: 'inst-1' }
    reactiveRoute.query = {}

    getClusterConfigMock.mockResolvedValue({ data: { clusterName: 'MyDSTWorld', shardEnabled: false } })
    overviewMock.mockResolvedValue({ data: { source: 'legacy', data: { clusterShardEnabled: false, shards: [] } } })
    getModListMock.mockResolvedValue({ data: { mods: [] } })
  })

  it('KeepAlive 首次挂载不会触发两次 loadDetail，加载完成后刷新按钮停止转圈', async () => {
    const firstList = deferred<{ data: typeof sampleInstance[] }>()
    getInstanceListMock.mockReturnValueOnce(firstList.promise)

    const wrapper = mountKeepAliveDetail()
    await flushPromises()

    expect(getInstanceListMock).toHaveBeenCalledTimes(1)

    firstList.resolve({ data: [sampleInstance] })
    await flushPromises()

    expect(getInstanceListMock).toHaveBeenCalledTimes(1)
    const refreshBtn = wrapper.findAll('button').find(btn => btn.text().includes('刷新'))
    expect(refreshBtn).toBeDefined()
    expect(refreshBtn!.classes()).not.toContain('n-button--loading')
  })

  it('手动刷新期间被静默刷新抢占序号时，结束后仍正确解除刷新按钮 loading 状态', async () => {
    getInstanceListMock.mockResolvedValueOnce({ data: [sampleInstance] })

    const wrapper = mountKeepAliveDetail()
    await flushPromises()

    const refreshBtn = wrapper.findAll('button').find(btn => btn.text().includes('刷新'))
    expect(refreshBtn).toBeDefined()

    const manualList = deferred<{ data: typeof sampleInstance[] }>()
    const silentList = deferred<{ data: typeof sampleInstance[] }>()
    getInstanceListMock.mockReturnValueOnce(manualList.promise)
    getInstanceListMock.mockReturnValueOnce(silentList.promise)

    // 触发手动刷新（silent = false, seq = 2）
    await refreshBtn!.trigger('click')
    expect(refreshBtn!.classes()).toContain('n-button--loading')

    // 未完成前被子组件静默刷新抢占（silent = true, seq = 3）
    await wrapper.find('[data-testid="trigger-child-refresh"]').trigger('click')

    manualList.resolve({ data: [sampleInstance] })
    await flushPromises()

    silentList.resolve({ data: [sampleInstance] })
    await flushPromises()

    expect(refreshBtn!.classes()).not.toContain('n-button--loading')
  })
})
