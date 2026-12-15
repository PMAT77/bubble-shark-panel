import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import RoomOverviewCard from './RoomOverviewCard.vue'

const { authMock } = vi.hoisted(() => ({
  authMock: vi.fn(),
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}))

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({ auth: authMock }),
}))

const baseInstance = {
  id: 'inst-1',
  nodeId: 'local-node',
  name: '测试房间',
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
}

const stoppedInstance = baseInstance as never
const runningInstance = {
  ...baseInstance,
  status: 'running',
} as never

const sampleCluster = {
  clusterName: '我的饥荒房间',
  gameMode: 'survival',
  networkMode: 'public',
  shardEnabled: true,
} as never

describe('RoomOverviewCard.vue', () => {
  beforeEach(() => {
    authMock.mockReturnValue(true)
  })

  it('cluster 先到而 modList 仍在加载时，房间数据立即显示且仅 Mod 展示骨架占位', async () => {
    const wrapper = mount(RoomOverviewCard, {
      props: {
        instance: stoppedInstance,
        cluster: sampleCluster,
        onlinePlayers: null,
        modList: null,
        connectInfo: null,
        clusterLoading: false,
        modLoading: true,
        playersLoading: true,
      },
    })
    await flushPromises()

    expect(wrapper.find('.n-spin').exists()).toBe(false)
    expect(wrapper.text()).toContain('我的饥荒房间')
    expect(wrapper.text()).toContain('公网')
    expect(wrapper.text()).toContain('已开启')
    // Mod 仍在加载 → 仅 1 个局部骨架条（停服实例的在线玩家不闪骨架，直接显示 —）
    expect(wrapper.findAll('.n-skeleton').length).toBe(1)
  })

  it('运行中实例在线玩家仍在加载时展示在线人数骨架，收到数据后立即替换', async () => {
    const wrapper = mount(RoomOverviewCard, {
      props: {
        instance: runningInstance,
        cluster: sampleCluster,
        onlinePlayers: null,
        modList: { mods: [] } as never,
        connectInfo: null,
        clusterLoading: false,
        modLoading: false,
        playersLoading: true,
      },
    })
    await flushPromises()

    expect(wrapper.findAll('.n-skeleton').length).toBe(1)

    await wrapper.setProps({
      playersLoading: false,
      onlinePlayers: {
        running: true,
        onlinePlayerCount: 2,
        maxPlayers: 6,
      } as never,
    })
    await flushPromises()

    expect(wrapper.findAll('.n-skeleton').length).toBe(0)
    expect(wrapper.text()).toContain('2 / 6')
  })

  it('无对应权限的字段不显示骨架，仍展示 —', async () => {
    authMock.mockImplementation((permission: string) => permission === 'instance:read')
    const wrapper = mount(RoomOverviewCard, {
      props: {
        instance: runningInstance,
        cluster: null,
        onlinePlayers: null,
        modList: null,
        connectInfo: null,
        loading: true,
        clusterLoading: true,
        modLoading: true,
        playersLoading: true,
      },
    })
    await flushPromises()

    expect(wrapper.findAll('.n-skeleton').length).toBe(0)
    expect(wrapper.text()).toContain('—')
  })
})
