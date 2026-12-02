import type {
  MapLandmarkCategory,
  MapLandmarkPointDto,
  MapLegendEntryDto,
} from '@/api/modules/map'
import type { WorldPortalList } from '../../../../../../shared/contracts/world-management'
import { describeWorldPortals } from '../worldPortalPresentation'

export const UNITS_PER_TILE = 4
export const MIN_MAP_ZOOM = 0.65
export const MAX_MAP_ZOOM = 6

export interface MapViewportState {
  zoom: number
  /** 画布坐标系下，地图左上角相对容器左上角的偏移（CSS 像素） */
  panX: number
  panY: number
}

export type PortalMarkerTone = 'paired' | 'unpaired' | 'warning' | 'offline'

export interface EnrichedMapLandmark extends MapLandmarkPointDto {
  /** 映射到地图归一化像素坐标（0..mapWidth / 0..mapHeight，按格数单位） */
  gridX: number
  gridZ: number
  /** 世界入口联动元数据（非世界入口或无入口清单时为 null） */
  portalInfo: {
    worldId: string
    portalId: string
    state: string
    tone: PortalMarkerTone
    reciprocal: boolean
    bothLive: boolean
    peerWorldId: string | null
    peerWorldName: string | null
    peerPortalId: string | null
    badgeText: string
  } | null
}

export interface WormholeLink {
  pairGroup: string
  a: EnrichedMapLandmark
  b: EnrichedMapLandmark
}

export interface LandmarkLegendGroup {
  category: MapLandmarkCategory
  label: string
  entries: MapLegendEntryDto[]
  totalCount: number
}

export const LANDMARK_GROUP_META: readonly { category: MapLandmarkCategory, label: string }[] = [
  { category: 'world_portal', label: '世界入口与洞穴' },
  { category: 'passage', label: '传送通道' },
  { category: 'boss', label: '首领 Boss' },
  { category: 'poi', label: '关键据点' },
  { category: 'resource', label: '密集资源' },
]

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1
  return Math.min(MAX_MAP_ZOOM, Math.max(MIN_MAP_ZOOM, zoom))
}

/** 世界坐标 → 连续网格坐标（用于高精度图标定位，不丢失亚格位置；DST 右手俯视坐标系 +X 朝左） */
export function worldToGrid(x: number, z: number, width: number, height: number, flipX = true): { gridX: number, gridZ: number } {
  return {
    gridX: flipX ? width / 2 - x / UNITS_PER_TILE : x / UNITS_PER_TILE + width / 2,
    gridZ: z / UNITS_PER_TILE + height / 2,
  }
}

/** 屏幕/容器局部像素坐标 → 世界坐标 */
export function screenToWorld(
  clientOffsetX: number,
  clientOffsetY: number,
  viewport: MapViewportState,
  baseScale: number,
  mapWidth: number,
  mapHeight: number,
  flipX = true,
): { x: number, z: number } {
  const effectiveScale = baseScale * viewport.zoom
  if (effectiveScale <= 0) return { x: 0, z: 0 }
  const gridX = (clientOffsetX - viewport.panX) / effectiveScale
  const gridZ = (clientOffsetY - viewport.panY) / effectiveScale
  return {
    x: Math.round((flipX ? mapWidth / 2 - gridX : gridX - mapWidth / 2) * UNITS_PER_TILE),
    z: Math.round((gridZ - mapHeight / 2) * UNITS_PER_TILE),
  }
}

/** 让地图居中并贴合容器尺寸（留少量呼吸边距） */
export function fitMapToContainer(
  containerWidth: number,
  containerHeight: number,
  mapWidth: number,
  mapHeight: number,
  padding = 20,
): { baseScale: number, viewport: MapViewportState } {
  if (containerWidth <= 0 || containerHeight <= 0 || mapWidth <= 0 || mapHeight <= 0) {
    return { baseScale: 1, viewport: { zoom: 1, panX: 0, panY: 0 } }
  }
  const availW = Math.max(40, containerWidth - padding * 2)
  const availH = Math.max(40, containerHeight - padding * 2)
  const baseScale = Math.min(availW / mapWidth, availH / mapHeight)
  const panX = (containerWidth - mapWidth * baseScale) / 2
  const panY = (containerHeight - mapHeight * baseScale) / 2
  return {
    baseScale,
    viewport: { zoom: 1, panX, panY },
  }
}

/** 以锚点 (anchorX, anchorY) 为中心缩放，避免画面跳动 */
export function zoomViewportAt(
  viewport: MapViewportState,
  nextZoomRaw: number,
  anchorX: number,
  anchorY: number,
): MapViewportState {
  const nextZoom = clampZoom(nextZoomRaw)
  if (nextZoom === viewport.zoom) return viewport
  const ratio = nextZoom / viewport.zoom
  return {
    zoom: nextZoom,
    panX: anchorX - (anchorX - viewport.panX) * ratio,
    panY: anchorY - (anchorY - viewport.panY) * ratio,
  }
}

/** 将视口平滑聚焦到指定世界坐标 */
export function focusViewportOnWorld(
  x: number,
  z: number,
  mapWidth: number,
  mapHeight: number,
  containerWidth: number,
  containerHeight: number,
  baseScale: number,
  targetZoom = 2.2,
  flipX = true,
): MapViewportState {
  const zoom = clampZoom(targetZoom)
  const { gridX, gridZ } = worldToGrid(x, z, mapWidth, mapHeight, flipX)
  const scale = baseScale * zoom
  return {
    zoom,
    panX: containerWidth / 2 - gridX * scale,
    panY: containerHeight / 2 - gridZ * scale,
  }
}

function resolvePortalTone(state: string, reciprocal: boolean): PortalMarkerTone {
  if (state.includes('离线') || state === '上次记录') return 'offline'
  if (reciprocal && (state === '双向已配对' || state === '自动配对')) return 'paired'
  if (state === '待配对') return 'unpaired'
  return 'warning'
}

/**
 * 将地图静态地标点与实时世界入口列表融合：
 * 1. 按 `portalId` 精确匹配，缺失时按世界坐标近邻匹配（≤28 单位）；
 * 2. 若某实时入口有坐标但地图缓存里未收录，自动补点，确保配对工作台绝不漏入口。
 */
export function enrichMapLandmarksWithPortals(input: {
  landmarks: readonly MapLandmarkPointDto[]
  mapWidth: number
  mapHeight: number
  worldId?: string
  portalList?: WorldPortalList | null
  flipX?: boolean
}): EnrichedMapLandmark[] {
  const { landmarks, mapWidth, mapHeight, worldId, portalList, flipX = true } = input
  const portalView = portalList ? describeWorldPortals(portalList) : null
  const worldGroup = worldId && portalView
    ? portalView.worlds.find(w => w.worldId === worldId)
    : undefined
  const worldNameMap = new Map(portalView?.worlds.map(w => [w.worldId, w.displayName]) ?? [])

  const portalEntries = worldGroup?.entries ?? []
  const byId = new Map(portalEntries.map(e => [e.endpoint.id, e]))
  const matchedIds = new Set<string>()

  const buildPortalInfo = (entry: (typeof portalEntries)[number]) => {
    const peerWorldId = entry.reverseKey ? entry.reverseKey.split('/')[0] ?? null : null
    const peerPortalId = entry.endpoint.receives ?? null
    const peerWorldName = peerWorldId ? (worldNameMap.get(peerWorldId) ?? peerWorldId) : null
    const tone = resolvePortalTone(entry.state, entry.reciprocal)
    let badgeText = `#${entry.endpoint.id} ${entry.state}`
    if (entry.reciprocal && entry.route) {
      badgeText = `#${entry.endpoint.id} ↔ ${entry.route}`
    }
    else if (entry.route) {
      badgeText = `#${entry.endpoint.id} → ${entry.route}`
    }
    return {
      worldId: entry.worldId,
      portalId: entry.endpoint.id,
      state: entry.state,
      tone,
      reciprocal: entry.reciprocal,
      bothLive: entry.live && entry.peerLive,
      peerWorldId,
      peerWorldName,
      peerPortalId,
      badgeText,
    }
  }

  const enriched: EnrichedMapLandmark[] = landmarks.map((lm) => {
    const { gridX, gridZ } = worldToGrid(lm.x, lm.z, mapWidth, mapHeight, flipX)
    let entry = lm.portalId ? byId.get(lm.portalId) : undefined

    if (!entry && lm.category === 'world_portal' && portalEntries.length > 0) {
      let bestDist = 28
      for (const candidate of portalEntries) {
        if (matchedIds.has(candidate.endpoint.id)) continue
        if (candidate.x === undefined || candidate.z === undefined) continue
        const dist = Math.hypot(candidate.x - lm.x, candidate.z - lm.z)
        if (dist <= bestDist) {
          bestDist = dist
          entry = candidate
        }
      }
    }

    if (entry) {
      matchedIds.add(entry.endpoint.id)
    }

    const portalInfo = entry
      ? buildPortalInfo(entry)
      : (lm.portalId
          ? {
              worldId: worldId ?? '',
              portalId: lm.portalId,
              state: '洞口',
              tone: 'unpaired' as const,
              reciprocal: false,
              bothLive: false,
              peerWorldId: null,
              peerWorldName: null,
              peerPortalId: null,
              badgeText: `#${lm.portalId}`,
            }
          : null)

    return {
      ...lm,
      portalId: entry?.endpoint.id ?? lm.portalId ?? null,
      gridX,
      gridZ,
      portalInfo,
    }
  })

  // 补齐实时入口列表中带有坐标但尚未落入旧地形地标中的入口
  if (mapWidth > 0 && mapHeight > 0) {
    for (const entry of portalEntries) {
      if (matchedIds.has(entry.endpoint.id)) continue
      if (entry.x === undefined || entry.z === undefined) continue
      const { gridX, gridZ } = worldToGrid(entry.x, entry.z, mapWidth, mapHeight, flipX)
      if (gridX < 0 || gridZ < 0 || gridX >= mapWidth || gridZ >= mapHeight) continue
      const isExit = entry.prefab === 'cave_exit'
      enriched.push({
        id: `${isExit ? 'cave_exit' : 'cave_entrance'}:live:${entry.endpoint.id}`,
        key: isExit ? 'cave_exit' : 'cave_entrance',
        prefab: entry.prefab,
        label: isExit ? '洞穴楼梯' : '洞穴入口',
        category: 'world_portal',
        tier: 'core',
        x: entry.x,
        z: entry.z,
        tileX: Math.floor(gridX),
        tileZ: Math.floor(gridZ),
        portalId: entry.endpoint.id,
        gridX,
        gridZ,
        portalInfo: buildPortalInfo(entry),
      })
    }
  }

  return enriched
}

/** 提取可绘制的虫洞互通配对连线（每组取前两个端点） */
export function buildWormholeLinks(landmarks: readonly EnrichedMapLandmark[]): WormholeLink[] {
  const groups = new Map<string, EnrichedMapLandmark[]>()
  for (const lm of landmarks) {
    if (!lm.pairGroup) continue
    const list = groups.get(lm.pairGroup) ?? []
    list.push(lm)
    groups.set(lm.pairGroup, list)
  }
  const links: WormholeLink[] = []
  for (const [pairGroup, list] of groups) {
    if (list.length >= 2) {
      links.push({ pairGroup, a: list[0]!, b: list[1]! })
    }
  }
  return links
}

/** 计算默认可见的地标 key 集合（core 默认开，dense 密集资源默认关） */
export function defaultVisibleLandmarkKeys(
  legend: readonly MapLegendEntryDto[],
  landmarks: readonly MapLandmarkPointDto[],
): Set<string> {
  const visible = new Set<string>()
  for (const entry of legend) {
    if (entry.kind !== 'landmark') continue
    const rawKey = entry.key.startsWith('landmark:') ? entry.key.slice('landmark:'.length) : entry.key
    if (entry.defaultVisible ?? entry.tier !== 'dense') {
      visible.add(rawKey)
    }
  }
  for (const lm of landmarks) {
    if (lm.tier !== 'dense') {
      visible.add(lm.key)
    }
  }
  return visible
}

/** 将地标图例按 5 大分类有序分组，供侧栏筛选使用 */
export function groupLandmarkLegend(legend: readonly MapLegendEntryDto[]): LandmarkLegendGroup[] {
  const buckets = new Map<MapLandmarkCategory, MapLegendEntryDto[]>()
  for (const entry of legend) {
    if (entry.kind !== 'landmark') continue
    const category: MapLandmarkCategory = entry.category
      ?? (entry.shape === 'circle' ? 'passage' : entry.shape === 'diamond' ? 'boss' : 'poi')
    const list = buckets.get(category) ?? []
    list.push(entry)
    buckets.set(category, list)
  }
  return LANDMARK_GROUP_META
    .map(({ category, label }) => {
      const entries = buckets.get(category) ?? []
      return {
        category,
        label,
        entries,
        totalCount: entries.reduce((sum, item) => sum + item.count, 0),
      }
    })
    .filter(group => group.entries.length > 0)
}
