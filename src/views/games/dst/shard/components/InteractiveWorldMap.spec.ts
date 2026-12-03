import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import type { EnrichedMapLandmark } from '../map/mapViewport'
import InteractiveWorldMap from './InteractiveWorldMap.vue'

function makeLandmarks(): EnrichedMapLandmark[] {
  return [
    {
      id: 'cave_entrance:portal:1',
      key: 'cave_entrance',
      prefab: 'cave_entrance_open',
      label: '洞穴入口',
      category: 'world_portal',
      tier: 'core',
      x: -80,
      z: 40,
      tileX: 180,
      tileZ: 210,
      gridX: 180,
      gridZ: 210,
      portalId: '1',
      portalInfo: {
        worldId: 'master',
        portalId: '1',
        state: '双向已配对',
        tone: 'paired',
        reciprocal: true,
        bothLive: true,
        peerWorldId: 'surface-2',
        peerWorldName: '地上2',
        peerPortalId: '1',
        badgeText: '#1 ↔ 地上2 #1',
      },
    },
    {
      id: 'wormhole:10:10',
      key: 'wormhole',
      prefab: 'wormhole',
      label: '虫洞',
      category: 'passage',
      tier: 'core',
      x: -40,
      z: -40,
      tileX: 190,
      tileZ: 190,
      gridX: 190,
      gridZ: 190,
      pairGroup: 'w1',
      portalInfo: null,
    },
    {
      id: 'wormhole:30:30',
      key: 'wormhole',
      prefab: 'wormhole',
      label: '虫洞',
      category: 'passage',
      tier: 'core',
      x: 80,
      z: 80,
      tileX: 220,
      tileZ: 220,
      gridX: 220,
      gridZ: 220,
      pairGroup: 'w1',
      portalInfo: null,
    },
  ]
}

describe('InteractiveWorldMap', () => {
  it('渲染世界入口徽标，点击入口触发 select-portal，点击虫洞渲染互通连线', async () => {
    const wrapper = mount(InteractiveWorldMap, {
      props: {
        imageUrl: '',
        mapWidth: 400,
        mapHeight: 400,
        worldName: '主世界',
        landmarks: makeLandmarks(),
        visibleKeys: new Set(['cave_entrance', 'wormhole']),
      },
      global: {
        stubs: {
          FaIcon: true,
        },
      },
    })

    expect(wrapper.text()).toContain('#1 ↔ 地上2 #1')
    expect(wrapper.findAll('.wormhole-arc')).toHaveLength(0)

    const pins = wrapper.findAll('.map-pin-hit')
    expect(pins).toHaveLength(3)

    const portalText = wrapper.find('text.portal-badge-text')
    expect(portalText.exists()).toBe(true)
    expect(portalText.attributes('font-size')).toBeUndefined()
    expect(portalText.attributes('font-weight')).toBeUndefined()

    // 排序后世界入口置顶在最后；点击任意虫洞点亮互通虚线弧线
    const wormholePin = pins.find(pin => !pin.text().includes('#1'))!
    await wormholePin.trigger('click')
    expect(wrapper.findAll('.wormhole-arc')).toHaveLength(1)
    expect(wrapper.text()).toContain('虫洞互通已高亮')

    // 点击世界入口触发 select-portal
    const portalPin = pins.find(pin => pin.text().includes('#1'))!
    await portalPin.trigger('click')
    const emitted = wrapper.emitted('select-portal')
    expect(emitted).toHaveLength(1)
    const selected = emitted?.[0]?.[0] as EnrichedMapLandmark | undefined
    expect(selected?.portalId).toBe('1')
  })

  it('洞口数量超过 4 个时默认紧凑显示 #id，选中或高亮时展开完整指向文本', async () => {
    const manyPortals: EnrichedMapLandmark[] = [1, 2, 3, 4, 5].map(idx => ({
      id: `cave_entrance:portal:${idx}`,
      key: 'cave_entrance',
      prefab: 'cave_entrance_open',
      label: '洞穴入口',
      category: 'world_portal',
      tier: 'core',
      x: idx * 20,
      z: idx * 10,
      tileX: 200 + idx,
      tileZ: 200 + idx,
      gridX: 200 + idx,
      gridZ: 200 + idx,
      portalId: String(idx),
      portalInfo: {
        worldId: 'master',
        portalId: String(idx),
        state: '自动配对',
        tone: 'paired',
        reciprocal: true,
        bothLive: true,
        peerWorldId: 'caves',
        peerWorldName: '洞穴',
        peerPortalId: String(idx),
        badgeText: `#${idx} ↔ 洞穴 #${idx}`,
      },
    }))

    const wrapper = mount(InteractiveWorldMap, {
      props: {
        imageUrl: '',
        mapWidth: 400,
        mapHeight: 400,
        worldName: '主世界',
        landmarks: manyPortals,
        visibleKeys: new Set(['cave_entrance']),
      },
      global: { stubs: { FaIcon: true } },
    })

    const texts = wrapper.findAll('text.portal-badge-text').map(el => el.text())
    expect(texts).toEqual(['#1', '#2', '#3', '#4', '#5'])

    await wrapper.setProps({ selectedPortalId: '2' })
    const afterSelect = wrapper.findAll('text.portal-badge-text').map(el => el.text())
    expect(afterSelect).toEqual(['#1', '#3', '#4', '#5', '#2 ↔ 洞穴 #2'])

    await wrapper.setProps({ selectedPortalId: null, highlightedPortalId: '5' })
    const afterHighlight = wrapper.findAll('text.portal-badge-text').map(el => el.text())
    expect(afterHighlight).toEqual(['#1', '#2', '#3', '#4', '#5 ↔ 洞穴 #5'])
  })

  it('旧缓存模式下隐藏普通地标，仅叠加具备实时坐标的世界入口', () => {
    const wrapper = mount(InteractiveWorldMap, {
      props: {
        imageUrl: '',
        mapWidth: 400,
        mapHeight: 400,
        landmarks: makeLandmarks(),
        legacyMode: true,
      },
      global: {
        stubs: {
          FaIcon: true,
        },
      },
    })

    const pins = wrapper.findAll('.map-pin-hit')
    expect(pins).toHaveLength(1)
    expect(pins[0]!.text()).toContain('#1 ↔ 地上2 #1')
  })

  it('支持透传自定义 heightClass 控制画布高度', () => {
    const wrapper = mount(InteractiveWorldMap, {
      props: {
        imageUrl: '',
        mapWidth: 400,
        mapHeight: 400,
        landmarks: [],
        heightClass: 'h-[min(60vh,520px)] xl:flex-1 xl:min-h-[420px]',
      },
      global: { stubs: { FaIcon: true } },
    })

    const stage = wrapper.find('.interactive-world-map')
    expect(stage.classes()).toContain('xl:flex-1')
    expect(stage.classes()).toContain('xl:min-h-[420px]')
  })
})
