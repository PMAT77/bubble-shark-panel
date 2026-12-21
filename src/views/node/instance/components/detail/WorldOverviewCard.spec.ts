import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import WorldOverviewCard from './WorldOverviewCard.vue'

const { authMock, getRuntimeMetaMock } = vi.hoisted(() => ({
  authMock: vi.fn(),
  getRuntimeMetaMock: vi.fn(),
}))

vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-router')>()
  return {
    ...actual,
    useRouter: () => ({ push: vi.fn() }),
  }
})

vi.mock('../../composables/useInstanceStartup', () => ({
  trackStartupAccepted: vi.fn(),
}))

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({ auth: authMock }),
}))

vi.mock('@/api/modules/system', () => ({
  default: {
    getRuntimeMeta: getRuntimeMetaMock,
  },
}))

vi.mock('@/api/modules/shard', () => ({
  default: {
    startShard: vi.fn(),
    initCaves: vi.fn(),
  },
}))

const sampleInstance = {
  id: 'inst-1',
  nodeId: 'local-node',
  name: '测试世界',
  gameCode: '343050',
  status: 'stopped',
  autoStart: false,
  installPath: '/data/instances/inst-1',
  configPath: null,
  queryPort: null,
  gamePort: 10999,
  rconPort: null,
  createdAt: '2026-12-07T00:00:00.000Z',
  updatedAt: '2026-12-07T00:00:00.000Z',
  updateAvailable: false,
} as never

const sampleOverview = {
  source: 'manifest',
  data: {
    worlds: [
      {
        id: 'master',
        displayName: '地上世界',
        kind: 'surface',
        role: 'master',
        enabled: true,
        configured: true,
        containerStatus: 'stopped',
        serverPort: 10999,
        worldgenPreset: 'SURVIVAL_TOGETHER',
        worldGenerated: true,
        customized: false,
      },
    ],
  },
} as never

describe('WorldOverviewCard.vue', () => {
  beforeEach(() => {
    authMock.mockReturnValue(true)
    getRuntimeMetaMock.mockResolvedValue({
      data: {
        runtimeMode: 'desktop',
        runtimeStatus: 'running',
      },
    })
  })

  it('首次加载（overview 为空）渲染结构化骨架占位而不渲染贴左转圈', async () => {
    const wrapper = mount(WorldOverviewCard, {
      props: {
        instance: sampleInstance,
        overview: null,
        loading: true,
      },
    })
    await flushPromises()

    expect(wrapper.find('.n-spin').exists()).toBe(false)
    expect(wrapper.find('[aria-busy="true"]').exists()).toBe(true)
    expect(wrapper.find('[role="status"]').text()).toContain('正在加载世界概览')
    expect(wrapper.findAll('.n-skeleton').length).toBeGreaterThan(0)
    expect(wrapper.findAll('.world-overview-grid > div').length).toBe(1)
  })

  it('expectedWorldCount 为 2 时渲染两张并列骨架子卡', async () => {
    const wrapper = mount(WorldOverviewCard, {
      props: {
        instance: sampleInstance,
        overview: null,
        loading: true,
        expectedWorldCount: 2,
      },
    })
    await flushPromises()

    expect(wrapper.findAll('.world-overview-grid > div').length).toBe(2)
  })

  it('已有 overview 时静默或手动刷新保留真实世界卡片不闪烁回骨架', async () => {
    const wrapper = mount(WorldOverviewCard, {
      props: {
        instance: sampleInstance,
        overview: sampleOverview,
        loading: true,
      },
    })
    await flushPromises()

    expect(wrapper.find('[aria-busy="true"]').exists()).toBe(false)
    expect(wrapper.findAll('.n-skeleton').length).toBe(0)
    expect(wrapper.text()).toContain('地上世界')
    expect(wrapper.text()).toContain('10999')
  })

  it('无权读取世界或加载失败时正确展示空态文案', async () => {
    authMock.mockImplementation((permission: string) => permission !== 'world:read')
    const deniedWrapper = mount(WorldOverviewCard, {
      props: {
        instance: sampleInstance,
        overview: null,
        loading: false,
      },
    })
    await flushPromises()
    expect(deniedWrapper.text()).toContain('无权查看世界配置')

    authMock.mockReturnValue(true)
    const errorWrapper = mount(WorldOverviewCard, {
      props: {
        instance: sampleInstance,
        overview: null,
        loading: false,
        error: '目录读取失败',
      },
    })
    await flushPromises()
    expect(errorWrapper.text()).toContain('目录读取失败')
  })

  it('legacy 模式下未开启洞穴时不再渲染底部冗余横条，并在标题行右侧提供世界设置入口', async () => {
    const wrapper = mount(WorldOverviewCard, {
      props: {
        instance: sampleInstance,
        overview: {
          source: 'legacy',
          data: {
            clusterShardEnabled: false,
            shards: [
              {
                id: 'master',
                isMaster: true,
                configured: true,
                containerStatus: 'stopped',
                serverPort: 10999,
                worldgenPreset: 'SURVIVAL_TOGETHER',
                worldGenerated: false,
              },
              {
                id: 'caves',
                isMaster: false,
                configured: false,
                containerStatus: 'not_created',
                serverPort: null,
                worldgenPreset: null,
                worldGenerated: false,
              },
            ],
          },
        } as never,
      },
    })
    await flushPromises()

    expect(wrapper.text()).not.toContain('未开启洞穴')
    expect(wrapper.text()).toContain('世界设置')
  })

  it('legacy 模式下开启洞穴但尚未准备好时保留「准备洞穴」操作条', async () => {
    const wrapper = mount(WorldOverviewCard, {
      props: {
        instance: sampleInstance,
        overview: {
          source: 'legacy',
          data: {
            clusterShardEnabled: true,
            shards: [
              {
                id: 'master',
                isMaster: true,
                configured: true,
                containerStatus: 'stopped',
                serverPort: 10999,
                worldgenPreset: 'SURVIVAL_TOGETHER',
                worldGenerated: true,
              },
              {
                id: 'caves',
                isMaster: false,
                configured: false,
                containerStatus: 'not_created',
                serverPort: null,
                worldgenPreset: null,
                worldGenerated: false,
              },
            ],
          },
        } as never,
      },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('洞穴尚未准备好')
    expect(wrapper.text()).toContain('准备洞穴')
  })

  it('洞穴启动失败时在分片卡片内直接展示原因并将按钮文案改为重试启动', async () => {
    const failedInstance = {
      ...(sampleInstance as Record<string, unknown>),
      status: 'running',
      runtimeReadyAt: '2026-12-07T00:01:00.000Z',
      startup: {
        taskId: 't-caves',
        status: 'failed',
        phase: 'failed',
        elapsedSeconds: 300,
        remainingSeconds: null,
        master: { state: 'ready', memoryPeakMb: null },
        caves: { state: 'failed', memoryPeakMb: null, diagnosis: { code: 'shard_connect_timeout', message: '洞穴未能在等待期限内连接主世界' } },
        diagnosis: { code: 'shard_connect_timeout', message: '洞穴未能在等待期限内连接主世界' },
      },
    } as never
    const wrapper = mount(WorldOverviewCard, {
      props: {
        instance: failedInstance,
        overview: {
          source: 'legacy',
          data: {
            clusterShardEnabled: true,
            shards: [
              { id: 'master', isMaster: true, configured: true, containerStatus: 'running', serverPort: 10999, worldgenPreset: 'SURVIVAL_TOGETHER', worldGenerated: true },
              { id: 'caves', isMaster: false, configured: true, containerStatus: 'stopped', serverPort: 11000, worldgenPreset: 'DST_CAVE', worldGenerated: true },
            ],
          },
        } as never,
      },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('洞穴未能在等待期限内连接主世界')
    expect(wrapper.text()).toContain('重试启动')
  })
})
