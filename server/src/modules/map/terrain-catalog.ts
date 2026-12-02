import { deriveTileColor, type Rgb } from './color'

/**
 * 地块目录：ID → 官方名 / 中文名 / 分类 / 贴近 DST 原生小地图的复古色板。
 *
 * ID 与官方名来自游戏自己的 `GROUND` / `GROUND_NAMES` 表；此外提供按官方名的二级识别，
 * 避免如 `Docks`、`Grey Mosaic`、`Carpet` 等新增或偏移地块 ID 频繁被标成「未收录」。
 */

export type TileCategory = 'ocean' | 'shore' | 'land' | 'special'

export interface TileSpec {
  /** DST 地块常量值 */
  id: number
  /** 官方名（GROUND_NAMES） */
  name: string
  /** 界面上的中文名 */
  label: string
  category: TileCategory
  color: Rgb
}

export interface TileNameAlias {
  label: string
  category: TileCategory
  color: Rgb
}

/** 分类的中文标题，图例分组用 */
export const TILE_CATEGORY_LABELS: Record<TileCategory, string> = {
  ocean: '海域',
  shore: '海岸',
  land: '陆地',
  special: '其它地块',
}

export const TILE_CATALOG: readonly TileSpec[] = [
  // —— 边界与暗雾（深墨纸底，贴合原版小地图未探索黑雾） ——
  { id: 1, name: 'Impassable', label: '不可通行', category: 'special', color: { r: 12, g: 16, b: 24 } },
  { id: 0, name: 'Unexplored', label: '未探索', category: 'special', color: { r: 12, g: 16, b: 24 } },
  { id: 65535, name: 'INVALID', label: '无效地块', category: 'special', color: { r: 12, g: 16, b: 24 } },

  // —— 海洋：按原版小地图深浅青蓝分层 ——
  { id: 200, name: 'Fake Ground', label: '虚拟地面', category: 'ocean', color: { r: 17, g: 40, b: 74 } },
  { id: 201, name: 'Coastal Ocean', label: '近岸海域', category: 'ocean', color: { r: 30, g: 76, b: 122 } },
  { id: 202, name: 'Coastal Shore', label: '近岸浅滩', category: 'shore', color: { r: 74, g: 126, b: 158 } },
  { id: 203, name: 'Swell Ocean', label: '涌浪海域', category: 'ocean', color: { r: 22, g: 58, b: 104 } },
  { id: 204, name: 'Rough Ocean', label: '汹涌海域', category: 'ocean', color: { r: 15, g: 39, b: 76 } },
  { id: 205, name: 'Brinepool', label: '盐沼海域', category: 'ocean', color: { r: 26, g: 88, b: 96 } },
  { id: 206, name: 'Brinepool Shore', label: '盐沼浅滩', category: 'shore', color: { r: 88, g: 140, b: 150 } },
  { id: 207, name: 'Hazardous Ocean', label: '危险海域', category: 'ocean', color: { r: 54, g: 31, b: 72 } },
  { id: 208, name: 'Waterlogged Ocean', label: '浮木海域', category: 'ocean', color: { r: 34, g: 98, b: 84 } },
  { id: 257, name: 'Pirate Beach', label: '猴岛沙滩', category: 'shore', color: { r: 208, g: 192, b: 154 } },
  { id: 264, name: 'Ice Floe', label: '浮冰', category: 'ocean', color: { r: 196, g: 218, b: 230 } },
  { id: 32, name: 'Scale', label: '鳞片地面', category: 'land', color: { r: 42, g: 96, b: 86 } },

  // —— 海岸 ——
  { id: 42, name: 'Pebble Beach', label: '卵石滩', category: 'shore', color: { r: 168, g: 158, b: 124 } },
  { id: 44, name: 'Shell Beach', label: '贝壳滩', category: 'shore', color: { r: 206, g: 198, b: 178 } },

  // —— 陆地：还原原版小地图手绘水彩质感色系 ——
  { id: 2, name: 'Road', label: '小路', category: 'land', color: { r: 162, g: 138, b: 102 } },
  { id: 3, name: 'Rocky', label: '岩石地', category: 'land', color: { r: 118, g: 114, b: 108 } },
  { id: 4, name: 'Dirt', label: '泥土地', category: 'land', color: { r: 124, g: 96, b: 64 } },
  { id: 5, name: 'Savanna', label: '稀树草原', category: 'land', color: { r: 164, g: 156, b: 82 } },
  { id: 6, name: 'Grass', label: '草地', category: 'land', color: { r: 106, g: 136, b: 70 } },
  { id: 7, name: 'Forest', label: '森林', category: 'land', color: { r: 62, g: 94, b: 56 } },
  { id: 8, name: 'Marsh', label: '沼泽', category: 'land', color: { r: 78, g: 76, b: 68 } },
  { id: 10, name: 'Wood', label: '木地板', category: 'land', color: { r: 142, g: 110, b: 74 } },
  { id: 13, name: 'Cave', label: '洞穴地面', category: 'land', color: { r: 74, g: 66, b: 58 } },
  { id: 30, name: 'Deciduous', label: '落叶林', category: 'land', color: { r: 134, g: 106, b: 62 } },
  { id: 31, name: 'Desert Dirt', label: '沙漠土', category: 'land', color: { r: 186, g: 160, b: 114 } },
  { id: 43, name: 'Meteor', label: '陨石区', category: 'land', color: { r: 102, g: 94, b: 96 } },
  { id: 46, name: 'Moon Fungus', label: '月菌地面', category: 'land', color: { r: 124, g: 138, b: 162 } },
  { id: 47, name: 'Farming Soil', label: '耕地', category: 'land', color: { r: 104, g: 80, b: 58 } },

  // —— 地下、菌毯与遗迹 ——
  { id: 11, name: 'Carpet', label: '地毯地面', category: 'special', color: { r: 136, g: 72, b: 66 } },
  { id: 12, name: 'Checkers', label: '棋盘格地面', category: 'special', color: { r: 150, g: 148, b: 138 } },
  { id: 14, name: 'Blue Fungus', label: '蓝色菌毯', category: 'special', color: { r: 80, g: 108, b: 146 } },
  { id: 15, name: 'Sinkhole', label: '塌陷地', category: 'special', color: { r: 62, g: 68, b: 52 } },
  { id: 16, name: 'Under Rock', label: '岩层地面', category: 'special', color: { r: 78, g: 74, b: 68 } },
  { id: 17, name: 'Mud', label: '泥沼', category: 'special', color: { r: 94, g: 80, b: 58 } },
  { id: 18, name: 'Glowing Bricks', label: '发光砖地', category: 'special', color: { r: 144, g: 128, b: 92 } },
  { id: 19, name: 'Pale Bricks', label: '苍白砖地', category: 'special', color: { r: 164, g: 156, b: 136 } },
  { id: 20, name: 'Glowing Tiles', label: '发光地砖', category: 'special', color: { r: 132, g: 128, b: 118 } },
  { id: 21, name: 'Pale Tiles', label: '苍白地砖', category: 'special', color: { r: 126, g: 114, b: 96 } },
  { id: 22, name: 'Glowing Trim', label: '发光镶边', category: 'special', color: { r: 102, g: 98, b: 92 } },
  { id: 23, name: 'Pale Trim', label: '苍白镶边', category: 'special', color: { r: 142, g: 138, b: 128 } },
  { id: 24, name: 'Red Fungus', label: '红色菌毯', category: 'special', color: { r: 142, g: 76, b: 74 } },
  { id: 25, name: 'Green Fungus', label: '绿色菌毯', category: 'special', color: { r: 84, g: 126, b: 82 } },
  { id: 35, name: 'Gorge Peat Forest', label: '泥炭林', category: 'special', color: { r: 84, g: 76, b: 56 } },
  { id: 36, name: 'Gorge Park Grass', label: '公园草地', category: 'special', color: { r: 118, g: 142, b: 80 } },
  { id: 39, name: 'Gorge Soil', label: '园土', category: 'special', color: { r: 92, g: 74, b: 54 } },
  { id: 45, name: 'Archives', label: '档案库地面', category: 'special', color: { r: 148, g: 142, b: 122 } },
  { id: 260, name: 'Vent Flooring', label: '喷气地板', category: 'special', color: { r: 92, g: 88, b: 86 } },
  { id: 263, name: 'Docks', label: '码头地板', category: 'land', color: { r: 148, g: 116, b: 82 } },
  { id: 269, name: 'Grey Mosaic', label: '灰马赛克地面', category: 'land', color: { r: 132, g: 130, b: 126 } },
  { id: 272, name: 'Carpet', label: '地毯地面', category: 'special', color: { r: 136, g: 72, b: 66 } },
]

/**
 * 按游戏 `GROUND_NAMES` 官方名的二级识别表（大小写不敏感）。
 * 用于真机版本中出现的新增/偏移 ID 地皮（如 Docks / Grey Mosaic / Carpet2 等），
 * 避免依赖猜测数字 ID。
 */
const TILE_NAME_ALIASES: Record<string, TileNameAlias> = {
  'vent flooring': { label: '喷气地板', category: 'special', color: { r: 92, g: 88, b: 86 } },
  docks: { label: '码头地板', category: 'land', color: { r: 148, g: 116, b: 82 } },
  'monkey dock': { label: '猴岛码头', category: 'land', color: { r: 148, g: 116, b: 82 } },
  carpet: { label: '地毯地面', category: 'special', color: { r: 136, g: 72, b: 66 } },
  'grey mosaic': { label: '灰马赛克地面', category: 'land', color: { r: 132, g: 130, b: 126 } },
  'gray mosaic': { label: '灰马赛克地面', category: 'land', color: { r: 132, g: 130, b: 126 } },
  'red mosaic': { label: '红马赛克地面', category: 'land', color: { r: 146, g: 92, b: 86 } },
  'blue mosaic': { label: '蓝马赛克地面', category: 'land', color: { r: 92, g: 116, b: 140 } },
  'ancient stonework': { label: '远古石工地面', category: 'special', color: { r: 140, g: 134, b: 118 } },
  'cobblestones': { label: '卵石路', category: 'land', color: { r: 158, g: 138, b: 108 } },
  'dragonfly flooring': { label: '鳞片地板', category: 'land', color: { r: 42, g: 96, b: 86 } },
  'beard rug': { label: '胡须地毯', category: 'special', color: { r: 74, g: 64, b: 58 } },
  'vault': { label: '地窖石砖', category: 'special', color: { r: 114, g: 110, b: 102 } },
}

/** 地块 ID → 颜色。渲染与图例共用此真源 */
export const DEFAULT_TILE_PALETTE: Record<number, Rgb> = Object.fromEntries(
  TILE_CATALOG.map(spec => [spec.id, spec.color]),
)

const BY_ID = new Map(TILE_CATALOG.map(spec => [spec.id, spec]))

/** 按 ID 查目录项；未收录的返回 undefined */
export function findTileSpec(id: number): TileSpec | undefined {
  return BY_ID.get(id)
}

/** 按游戏官方名查二级别名（仅用于未按 ID 收录的地块） */
export function findTileAliasByName(gameName?: string | null): TileNameAlias | undefined {
  const normalized = (gameName ?? '').trim().toLowerCase()
  return normalized ? TILE_NAME_ALIASES[normalized] : undefined
}

/** 这个地块有没有收录（支持按 ID 或已知官方名二级识别） */
export function isKnownTile(id: number, gameName?: string | null): boolean {
  return BY_ID.has(id) || Boolean(findTileAliasByName(gameName))
}

/** 地块的实际用色（优先色板，再按官方名二级识别，最后按 ID 稳定派生） */
export function resolveTileColor(id: number, palette: Record<number, Rgb>, gameName?: string | null): Rgb {
  return palette[id] ?? findTileAliasByName(gameName)?.color ?? deriveTileColor(id)
}

/** 图例标签最长长度；契约里也是这么限的，超了会被拒 */
const MAX_LABEL_LENGTH = 32

/** 图例上的名字：ID 目录中文名 → 官方名二级中文名 → `游戏官方名（未收录）` → `未收录地块 #N` */
export function tileLabel(id: number, gameName?: string | null): string {
  const spec = BY_ID.get(id)
  if (spec) {
    return spec.label
  }
  const alias = findTileAliasByName(gameName)
  if (alias) {
    return alias.label
  }
  const name = (gameName ?? '').trim()
  const label = name ? `${name}（未收录）` : `未收录地块 #${id}`
  return label.length > MAX_LABEL_LENGTH ? `${label.slice(0, MAX_LABEL_LENGTH - 1)}…` : label
}
