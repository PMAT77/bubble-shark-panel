import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorldRegistryDto } from '../../../../../../shared/contracts/world'
import type { WorldPortalList } from '../../../../../../shared/contracts/world-management'
import apiWorld from '@/api/modules/world-config'
import apiMap from '@/api/modules/map'
import WorldPortalWorkspace from './WorldPortalWorkspace.vue'

vi.mock('naive-ui', async () => {
  const actual = await vi.importActual<typeof import('naive-ui')>('naive-ui')
  return {
    ...actual,
    useMessage: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
  }
})

const registry: WorldRegistryDto = {
  instanceId: 'inst-1',
  source: 'manifest',
  worlds: [
    {
      id: 'master',
      directory: 'Master',
      displayName: 'Master',
      kind: 'surface',
      role: 'master',
      enabled: true,
      configured: true,
      gameShardId: '1',
      worldgenPreset: 'SURVIVAL_TOGETHER',
      issues: [],
    },
    {
      id: 'surface-2',
      directory: 'Surface2',
      displayName: '地上2',
      kind: 'surface',
      role: 'secondary',
      enabled: true,
      configured: true,
      gameShardId: '2',
      worldgenPreset: 'SURVIVAL_TOGETHER',
      issues: [],
    },
  ],
  unmanaged: [],
}

const portalList: WorldPortalList = {
  worlds: [
    {
      worldId: 'master',
      displayName: 'Master',
      live: true,
      message: null,
      snapshot: {
        gameId: '1',
        session: 's1',
        portals: [
          { id: '1', prefab: 'cave_entrance_open', destination: '2', receives: '1', automatic: false, available: true, active: true, x: -100, z: 40 },
          { id: '2', prefab: 'cave_entrance', destination: null, receives: null, automatic: false, available: false, active: false, x: 120, z: -60 },
        ],
      },
    },
    {
      worldId: 'surface-2',
      displayName: '地上2',
      live: true,
      message: null,
      snapshot: {
        gameId: '2',
        session: 's2',
        portals: [
          { id: '1', prefab: 'cave_entrance_open', destination: '1', receives: '1', automatic: false, available: true, active: true, x: 0, z: 0 },
          { id: '2', prefab: 'cave_entrance', destination: null, receives: null, automatic: false, available: false, active: false, x: 80, z: 80 },
        ],
      },
    },
  ],
}

describe('WorldPortalWorkspace', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('展示双向路线与待配对计数，去掉覆盖横幅，支持选点提交并切换分列连线拓扑', async () => {
    const account = useAppAccountStore()
    account.permissions = ['world:read', 'world:write', 'world.map:read', 'world.map:generate']
    account.token = 'tok'

    vi.spyOn(apiMap, 'getWorldMap').mockResolvedValue({
      data: {
        instanceId: 'inst-1',
        shard: null,
        worldId: 'master',
        status: 'idle',
        exportedAt: null,
        imagePath: null,
        width: null,
        height: null,
        renderScale: null,
        seed: null,
        landmarkCount: null,
        legend: [],
        filledRatio: null,
        ageSeconds: null,
        message: null,
      },
    })
    const pairSpy = vi.spyOn(apiWorld, 'pair').mockResolvedValue({ data: portalList })

    const wrapper = mount(WorldPortalWorkspace, {
      props: {
        instanceId: 'inst-1',
        registry,
        portalList,
        reading: false,
        error: '',
      },
      global: { stubs: { FaIcon: true } },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('1 组双向已配对')
    expect(wrapper.text()).toContain('2 个待配对')
    expect(wrapper.text()).toContain('主世界 #1')

    // 选中已有旧路线的 #1 时不出现常驻黄色说明横幅
    const chipOnes = wrapper.findAll('button').filter(btn => btn.text().trim() === '#1')
    await chipOnes[0]!.trigger('click')
    await chipOnes[1]!.trigger('click')
    expect(wrapper.find('.n-alert').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('确认后将覆盖为新双向路线')

    // 改选两个待配对编号芯片 #2 并直接提交配对
    const chipButtons = wrapper.findAll('button').filter(btn => btn.text().trim() === '#2')
    expect(chipButtons.length).toBeGreaterThanOrEqual(2)
    await chipButtons[0]!.trigger('click')
    await chipButtons[1]!.trigger('click')

    const confirmBtn = wrapper.findAll('button').find(btn => btn.text().includes('确认双向配对并保存'))
    expect(confirmBtn).toBeDefined()
    await confirmBtn!.trigger('click')
    await flushPromises()
    expect(pairSpy).toHaveBeenCalledTimes(1)

    // 切换到分列连线拓扑模式
    const topoBtn = wrapper.findAll('button').find(btn => btn.text().includes('分列连线拓扑'))
    expect(topoBtn).toBeDefined()
    await topoBtn!.trigger('click')
    const topoRegion = wrapper.find('[role="region"][aria-label="多世界入口连线拓扑图"]')
    expect(topoRegion.exists()).toBe(true)
    expect(topoRegion.findAll('svg text')).toHaveLength(0)
  })

  it('三世界拓扑支持跨列顶部弧线避让、原生 HTML 卡片、单向异常连线与过滤切换', async () => {
    const account = useAppAccountStore()
    account.permissions = ['world:read', 'world:write', 'world.map:read']
    account.token = 'tok'
    vi.spyOn(apiMap, 'getWorldMap').mockResolvedValue({
      data: {
        instanceId: 'inst-1',
        shard: null,
        worldId: 'master',
        status: 'idle',
        exportedAt: null,
        imagePath: null,
        width: null,
        height: null,
        renderScale: null,
        seed: null,
        landmarkCount: null,
        legend: [],
        filledRatio: null,
        ageSeconds: null,
        message: null,
      },
    })

    const threeWorldRegistry: WorldRegistryDto = {
      ...registry,
      worlds: [
        registry.worlds[0]!,
        {
          id: 'caves',
          directory: 'Caves',
          displayName: 'Caves',
          kind: 'caves',
          role: 'secondary',
          enabled: true,
          configured: true,
          gameShardId: '3',
          worldgenPreset: 'DST_CAVE',
          issues: [],
        },
        registry.worlds[1]!,
      ],
    }

    const threeWorldPortals: WorldPortalList = {
      worlds: [
        {
          worldId: 'master',
          displayName: 'Master',
          live: true,
          message: null,
          snapshot: {
            gameId: '1',
            session: 's1',
            portals: [
              // 跨列双向：主世界 #1 <-> 地上2 #1
              { id: '1', prefab: 'cave_entrance_open', destination: '2', receives: '1', automatic: false, available: true, active: true, x: -50, z: 20 },
              // 单向异常：主世界 #2 -> 洞穴 #2（洞穴 #2 未指回）
              { id: '2', prefab: 'cave_entrance', destination: '3', receives: '2', automatic: false, available: true, active: true, x: 40, z: 60 },
            ],
          },
        },
        {
          worldId: 'caves',
          displayName: 'Caves',
          live: true,
          message: null,
          snapshot: {
            gameId: '3',
            session: 's3',
            portals: [
              { id: '2', prefab: 'cave_exit', destination: null, receives: null, automatic: false, available: false, active: false, x: 0, z: 0 },
            ],
          },
        },
        {
          worldId: 'surface-2',
          displayName: '地上2',
          live: true,
          message: null,
          snapshot: {
            gameId: '2',
            session: 's2',
            portals: [
              { id: '1', prefab: 'cave_entrance_open', destination: '1', receives: '1', automatic: false, available: true, active: true, x: 10, z: 10 },
            ],
          },
        },
      ],
    }

    const wrapper = mount(WorldPortalWorkspace, {
      props: {
        instanceId: 'inst-1',
        registry: threeWorldRegistry,
        portalList: threeWorldPortals,
        reading: false,
        error: '',
      },
      global: { stubs: { FaIcon: true } },
    })
    await flushPromises()

    const topoBtn = wrapper.findAll('button').find(btn => btn.text().includes('分列连线拓扑'))!
    await topoBtn.trigger('click')

    const topoRegion = wrapper.find('[role="region"][aria-label="多世界入口连线拓扑图"]')
    expect(topoRegion.text()).toContain('主世界')
    expect(topoRegion.text()).toContain('洞穴')
    expect(topoRegion.text()).toContain('地上2')
    // 默认展示双向 + 单向异常共 2 条可见连线，且单向连线带箭头
    expect(topoRegion.findAll('path[marker-end="url(#topo-oneway-arrow)"]')).toHaveLength(1)
    const visibleEdgePaths = topoRegion.findAll('svg g path[stroke-linecap="round"]')
    expect(visibleEdgePaths).toHaveLength(2)

    // 验证跨列连线经过顶部走廊（y=12），位于列头上方不穿堂遮挡中间列
    const crossPathD = visibleEdgePaths[0]!.attributes('d') ?? ''
    expect(crossPathD).toContain(',12 ')

    // 过滤切换：仅双向 / 仅单向异常
    const onlyReciprocalBtn = wrapper.findAll('button').find(btn => btn.text().includes('仅双向 (1)'))!
    await onlyReciprocalBtn.trigger('click')
    expect(topoRegion.findAll('svg g path[stroke-linecap="round"]')).toHaveLength(1)
    expect(topoRegion.findAll('path[marker-end="url(#topo-oneway-arrow)"]')).toHaveLength(0)

    const onlyOneWayBtn = wrapper.findAll('button').find(btn => btn.text().includes('仅单向异常 (1)'))!
    await onlyOneWayBtn.trigger('click')
    expect(topoRegion.findAll('svg g path[stroke-linecap="round"]')).toHaveLength(1)
    expect(topoRegion.findAll('path[marker-end="url(#topo-oneway-arrow)"]')).toHaveLength(1)
  })

  it('双地图模式使用自适应弹性高度与限高路线区，并同步派发 modeChange', async () => {
    const account = useAppAccountStore()
    account.permissions = ['world:read', 'world:write', 'world.map:read']
    account.token = 'tok'

    vi.spyOn(apiMap, 'getWorldMap').mockImplementation(async (_instId, worldId) => ({
      data: {
        instanceId: 'inst-1',
        shard: null,
        worldId,
        status: 'ready',
        exportedAt: '2026-12-02T00:00:00Z',
        imagePath: `/maps/${worldId}.png`,
        width: 425,
        height: 425,
        renderScale: 2,
        seed: '12345',
        landmarkCount: 10,
        legend: [],
        filledRatio: 1,
        ageSeconds: 10,
        message: null,
        renderVersion: 3,
      },
    }))

    const wrapper = mount(WorldPortalWorkspace, {
      props: {
        instanceId: 'inst-1',
        registry,
        portalList,
        reading: false,
        error: '',
      },
      global: { stubs: { FaIcon: true } },
    })
    await flushPromises()

    expect(wrapper.emitted('modeChange')).toEqual([['maps']])

    const routesBox = wrapper.find('[aria-label="已设定的入口路线"]')
    expect(routesBox.exists()).toBe(true)
    expect(routesBox.classes()).toContain('max-h-24')
    expect(routesBox.classes()).toContain('overflow-y-auto')

    const maps = wrapper.findAll('.interactive-world-map')
    expect(maps).toHaveLength(2)
    for (const mapEl of maps) {
      expect(mapEl.classes()).toContain('lg:flex-1')
      expect(mapEl.classes()).toContain('lg:min-h-[420px]')
      expect(mapEl.classes()).not.toContain('h-[430px]')
    }

    const topoBtn = wrapper.findAll('button').find(btn => btn.text().includes('分列连线拓扑'))!
    await topoBtn.trigger('click')
    expect(wrapper.emitted('modeChange')).toEqual([['maps'], ['topo']])
  })
})
