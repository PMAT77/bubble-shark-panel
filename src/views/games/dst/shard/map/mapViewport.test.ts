import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { MapLandmarkPointDto, MapLegendEntryDto } from '@/api/modules/map'
import type { WorldPortalList } from '../../../../../../shared/contracts/world-management'
import {
  buildWormholeLinks,
  defaultVisibleLandmarkKeys,
  enrichMapLandmarksWithPortals,
  fitMapToContainer,
  focusViewportOnWorld,
  groupLandmarkLegend,
  screenToWorld,
  worldToGrid,
  zoomViewportAt,
} from './mapViewport'

describe('mapViewport 坐标与视口数学', () => {
  it('世界原点与屏幕坐标往返一致（默认 DST 右手系 +X 朝左，同时兼容 v2 flipX=false）', () => {
    const { baseScale, viewport } = fitMapToContainer(800, 600, 400, 400, 20)
    assert.equal(baseScale > 0, true)
    const center = worldToGrid(0, 0, 400, 400)
    assert.deepEqual(center, { gridX: 200, gridZ: 200 })

    // 默认 flipX=true 时，+X 指向左侧（gridX < width/2）
    const eastPoint = worldToGrid(80, 40, 400, 400)
    assert.deepEqual(eastPoint, { gridX: 180, gridZ: 210 })
    const screenX = viewport.panX + eastPoint.gridX * baseScale * viewport.zoom
    const screenY = viewport.panY + eastPoint.gridZ * baseScale * viewport.zoom
    assert.deepEqual(screenToWorld(screenX, screenY, viewport, baseScale, 400, 400), { x: 80, z: 40 })

    // 兼容旧版 v2 缓存（flipX=false 时 +X 朝右）
    const legacyPoint = worldToGrid(80, 40, 400, 400, false)
    assert.deepEqual(legacyPoint, { gridX: 220, gridZ: 210 })
    const legacyScreenX = viewport.panX + legacyPoint.gridX * baseScale * viewport.zoom
    const legacyScreenY = viewport.panY + legacyPoint.gridZ * baseScale * viewport.zoom
    assert.deepEqual(screenToWorld(legacyScreenX, legacyScreenY, viewport, baseScale, 400, 400, false), { x: 80, z: 40 })
  })

  it('以锚点缩放时锚点对应的地图点不发生漂移', () => {
    const before = { zoom: 1, panX: 100, panY: 50 }
    const anchorX = 340
    const anchorY = 220
    const after = zoomViewportAt(before, 2, anchorX, anchorY)
    const worldBeforeX = (anchorX - before.panX) / before.zoom
    const worldAfterX = (anchorX - after.panX) / after.zoom
    assert.equal(Math.abs(worldBeforeX - worldAfterX) < 1e-6, true)
  })

  it('聚焦指定世界坐标时将其摆到容器正中央', () => {
    const vp = focusViewportOnWorld(40, -20, 400, 400, 800, 600, 1.2, 2.5)
    const { gridX, gridZ } = worldToGrid(40, -20, 400, 400)
    assert.equal(Math.round(vp.panX + gridX * 1.2 * vp.zoom), 400)
    assert.equal(Math.round(vp.panY + gridZ * 1.2 * vp.zoom), 300)
  })
})

describe('地标与世界入口融合', () => {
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
            { id: '1', prefab: 'cave_entrance_open', destination: '2', receives: '1', automatic: false, available: true, active: true, x: -120, z: 80 },
            { id: '2', prefab: 'cave_entrance', destination: null, receives: null, automatic: false, available: false, active: false, x: 200, z: -100 },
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
          ],
        },
      },
    ],
  }

  it('按 portalId 关联双向状态，并自动补齐地图缺少的实时坐标入口', () => {
    const landmarks: MapLandmarkPointDto[] = [
      { id: 'cave_entrance:portal:1', key: 'cave_entrance', prefab: 'cave_entrance_open', label: '洞穴入口', category: 'world_portal', tier: 'core', x: -120, z: 80, tileX: 170, tileZ: 220, portalId: '1' },
      { id: 'wormhole:10:20', key: 'wormhole', prefab: 'wormhole', label: '虫洞', category: 'passage', tier: 'core', x: -40, z: 40, tileX: 190, tileZ: 210, pairGroup: 'w1' },
      { id: 'wormhole:30:40', key: 'wormhole', prefab: 'wormhole', label: '虫洞', category: 'passage', tier: 'core', x: 80, z: -40, tileX: 220, tileZ: 190, pairGroup: 'w1' },
    ]
    const enriched = enrichMapLandmarksWithPortals({
      landmarks,
      mapWidth: 400,
      mapHeight: 400,
      worldId: 'master',
      portalList,
    })

    const p1 = enriched.find(item => item.portalId === '1')
    assert.equal(p1?.portalInfo?.tone, 'paired')
    assert.equal(p1?.portalInfo?.badgeText, '#1 ↔ 地上2 #1')

    const p2 = enriched.find(item => item.portalId === '2')
    assert.ok(p2, '应自动补齐地图地标里暂缺但实时入口带坐标的 #2 洞口')
    assert.equal(p2.portalInfo?.tone, 'unpaired')
    assert.equal(p2.portalInfo?.badgeText, '#2 待配对')

    const links = buildWormholeLinks(enriched)
    assert.equal(links.length, 1)
    assert.equal(links[0]?.pairGroup, 'w1')
  })

  it('默认显隐与分组：core 默认开、dense 默认隐藏', () => {
    const legend: MapLegendEntryDto[] = [
      { key: 'landmark:cave_entrance', kind: 'landmark', label: '洞穴入口', color: '#00e5ff', shape: 'circle', count: 2, ratio: null, known: true, category: 'world_portal', tier: 'core', defaultVisible: true },
      { key: 'landmark:tentacle', kind: 'landmark', label: '触手', color: '#c2185b', shape: 'square', count: 180, ratio: null, known: true, category: 'resource', tier: 'dense', defaultVisible: false },
    ]
    const visible = defaultVisibleLandmarkKeys(legend, [])
    assert.equal(visible.has('cave_entrance'), true)
    assert.equal(visible.has('tentacle'), false)

    const groups = groupLandmarkLegend(legend)
    assert.deepEqual(groups.map(g => g.category), ['world_portal', 'resource'])
    assert.equal(groups[1]?.totalCount, 180)
  })
})
