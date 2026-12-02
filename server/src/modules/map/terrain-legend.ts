import type { MapLandmarkCategory, MapLandmarkTier } from '../../../../shared/contracts/map'
import { toHexColor, type Rgb } from './color'
import {
  LANDMARK_CATEGORY_ORDER,
  findLandmarkByKey,
  landmarkColor,
  landmarkDefaultVisible,
  landmarkShape,
} from './landmark-catalog'
import { isKnownTile, resolveTileColor, tileLabel } from './terrain-catalog'
import { countTiles } from './terrain-stats'
import type { MarkShape, MapLandmark } from './terrain-render'
import type { TileGrid } from './terrain-rle'

/**
 * 图例：把“这张图上到底有什么”变成人能读的列表。
 *
 * - 只列真实出现过的项（count > 0）
 * - 颜色与渲染底图同源（含按官方名二级识别后的颜色）
 * - 未收录地块仍置顶提示；地标附带分类、分级与默认显隐元数据
 */

export interface LegendEntry {
  key: string
  kind: 'terrain' | 'landmark'
  label: string
  color: string
  shape: MarkShape | null
  count: number
  ratio: number | null
  known: boolean
  category?: MapLandmarkCategory
  tier?: MapLandmarkTier
  defaultVisible?: boolean
}

function byCountDescending(a: LegendEntry, b: LegendEntry): number {
  if (b.count !== a.count) {
    return b.count - a.count
  }
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
}

export function buildTerrainLegend(
  tiles: TileGrid,
  palette: Record<number, Rgb>,
  gameNames: ReadonlyMap<number, string> = new Map(),
): LegendEntry[] {
  const total = tiles.length
  if (total === 0) {
    return []
  }
  const entries: LegendEntry[] = []
  for (const [tile, count] of countTiles(tiles)) {
    const gameName = gameNames.get(tile)
    entries.push({
      key: `terrain:${tile}`,
      kind: 'terrain',
      label: tileLabel(tile, gameName),
      color: toHexColor(resolveTileColor(tile, palette, gameName)),
      shape: null,
      count,
      ratio: count / total,
      known: isKnownTile(tile, gameName),
    })
  }
  return entries.sort((a, b) => {
    if (a.known !== b.known) {
      return a.known ? 1 : -1
    }
    return byCountDescending(a, b)
  })
}

export function buildLandmarkLegend(landmarks: readonly MapLandmark[]): LegendEntry[] {
  if (landmarks.length === 0) {
    return []
  }
  const counted = new Map<string, number>()
  for (const landmark of landmarks) {
    counted.set(landmark.key, (counted.get(landmark.key) ?? 0) + 1)
  }
  const entries: LegendEntry[] = []
  for (const [key, count] of counted) {
    const spec = findLandmarkByKey(key)
    entries.push({
      key: `landmark:${key}`,
      kind: 'landmark',
      label: spec?.label ?? key,
      color: toHexColor(landmarkColor(key)),
      shape: landmarkShape(key),
      count,
      ratio: null,
      known: true,
      ...(spec
        ? {
            category: spec.category,
            tier: spec.tier,
            defaultVisible: landmarkDefaultVisible(key),
          }
        : {}),
    })
  }
  return entries.sort((a, b) => {
    const orderA = a.category ? LANDMARK_CATEGORY_ORDER[a.category] : 99
    const orderB = b.category ? LANDMARK_CATEGORY_ORDER[b.category] : 99
    if (orderA !== orderB) {
      return orderA - orderB
    }
    return byCountDescending(a, b)
  })
}

export function buildLegend(input: {
  tiles: TileGrid
  palette: Record<number, Rgb>
  landmarks: readonly MapLandmark[]
  gameNames?: ReadonlyMap<number, string>
}): LegendEntry[] {
  return [
    ...buildTerrainLegend(input.tiles, input.palette, input.gameNames ?? new Map()),
    ...buildLandmarkLegend(input.landmarks),
  ]
}
