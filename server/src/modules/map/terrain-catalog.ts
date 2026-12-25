import { deriveTileColor, type Rgb, type TileSemanticTone } from './color'

/**
 * 地块目录：ID → 官方名 / 中文名 / 分类 / 地貌肌理 / 贴近 DST 原生小地图的复古色板。
 *
 * ID 与官方名来自游戏自己的 `GROUND` / `GROUND_NAMES` 表；提供按规范化官方名的优先识别，
 * 避免 Mod 动态分配或复写 ID（如 `40=jungle`、高段 ID 冲突）时张冠李戴或频繁标成「未收录」。
 */

export type TileCategory = 'ocean' | 'shore' | 'land' | 'special'

export type TileBiome =
  | 'void'
  | 'ocean'
  | 'shallow'
  | 'shore'
  | 'forest'
  | 'grass'
  | 'desert'
  | 'marsh'
  | 'rock'
  | 'fungus'
  | 'volcano'
  | 'snow'
  | 'underwater'
  | 'road'
  | 'floor'

export interface TileSpec {
  /** DST 地块常量值 */
  id: number
  /** 官方名（GROUND_NAMES） */
  name: string
  /** 界面上的中文名 */
  label: string
  category: TileCategory
  biome: TileBiome
  color: Rgb
}

export interface TileNameAlias {
  label: string
  category: TileCategory
  biome: TileBiome
  color: Rgb
}

export interface ResolvedTileMeta {
  known: boolean
  label: string
  category: TileCategory
  biome: TileBiome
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
  // —— 边界与暗雾（暖炭墨底，与洞穴/地上暗雾画布无缝融合） ——
  { id: 1, name: 'Impassable', label: '不可通行', category: 'special', biome: 'void', color: { r: 14, g: 13, b: 12 } },
  { id: 0, name: 'Unexplored', label: '未探索', category: 'special', biome: 'void', color: { r: 14, g: 13, b: 12 } },
  { id: 65535, name: 'INVALID', label: '无效地块', category: 'special', biome: 'void', color: { r: 14, g: 13, b: 12 } },

  // —— 海洋：DST 复古墨青蓝分层 ——
  { id: 200, name: 'Fake Ground', label: '虚拟地面', category: 'ocean', biome: 'ocean', color: { r: 18, g: 34, b: 48 } },
  { id: 201, name: 'Coastal Ocean', label: '近岸海域', category: 'ocean', biome: 'ocean', color: { r: 30, g: 64, b: 84 } },
  { id: 202, name: 'Coastal Shore', label: '近岸浅滩', category: 'shore', biome: 'shallow', color: { r: 66, g: 108, b: 122 } },
  { id: 203, name: 'Swell Ocean', label: '涌浪海域', category: 'ocean', biome: 'ocean', color: { r: 22, g: 50, b: 68 } },
  { id: 204, name: 'Rough Ocean', label: '汹涌海域', category: 'ocean', biome: 'ocean', color: { r: 16, g: 37, b: 54 } },
  { id: 205, name: 'Brinepool', label: '盐沼海域', category: 'ocean', biome: 'ocean', color: { r: 28, g: 76, b: 78 } },
  { id: 206, name: 'Brinepool Shore', label: '盐沼浅滩', category: 'shore', biome: 'shallow', color: { r: 74, g: 118, b: 122 } },
  { id: 207, name: 'Hazardous Ocean', label: '危险海域', category: 'ocean', biome: 'ocean', color: { r: 46, g: 32, b: 58 } },
  { id: 208, name: 'Waterlogged Ocean', label: '浮木海域', category: 'ocean', biome: 'ocean', color: { r: 34, g: 82, b: 68 } },
  { id: 257, name: 'Pirate Beach', label: '猴岛沙滩', category: 'shore', biome: 'desert', color: { r: 208, g: 192, b: 154 } },
  { id: 264, name: 'Ice Floe', label: '浮冰', category: 'ocean', biome: 'snow', color: { r: 196, g: 218, b: 230 } },
  { id: 32, name: 'Scale', label: '鳞片地面', category: 'land', biome: 'floor', color: { r: 42, g: 96, b: 86 } },

  // —— 海岸 ——
  { id: 42, name: 'Pebble Beach', label: '卵石滩', category: 'shore', biome: 'desert', color: { r: 168, g: 158, b: 124 } },
  { id: 44, name: 'Shell Beach', label: '贝壳滩', category: 'shore', biome: 'desert', color: { r: 206, g: 198, b: 178 } },

  // —— 陆地：还原原版小地图手绘水彩质感色系 ——
  { id: 2, name: 'Road', label: '小路', category: 'land', biome: 'road', color: { r: 162, g: 138, b: 102 } },
  { id: 3, name: 'Rocky', label: '岩石地', category: 'land', biome: 'rock', color: { r: 118, g: 114, b: 108 } },
  { id: 4, name: 'Dirt', label: '泥土地', category: 'land', biome: 'road', color: { r: 124, g: 96, b: 64 } },
  { id: 5, name: 'Savanna', label: '稀树草原', category: 'land', biome: 'grass', color: { r: 164, g: 156, b: 82 } },
  { id: 6, name: 'Grass', label: '草地', category: 'land', biome: 'grass', color: { r: 106, g: 136, b: 70 } },
  { id: 7, name: 'Forest', label: '森林', category: 'land', biome: 'forest', color: { r: 62, g: 94, b: 56 } },
  { id: 8, name: 'Marsh', label: '沼泽', category: 'land', biome: 'marsh', color: { r: 75, g: 68, b: 74 } },
  { id: 10, name: 'Wood', label: '木地板', category: 'land', biome: 'floor', color: { r: 142, g: 110, b: 74 } },
  { id: 13, name: 'Cave', label: '洞穴地面', category: 'land', biome: 'rock', color: { r: 74, g: 66, b: 58 } },
  { id: 30, name: 'Deciduous', label: '落叶林', category: 'land', biome: 'forest', color: { r: 140, g: 100, b: 58 } },
  { id: 31, name: 'Desert Dirt', label: '沙漠土', category: 'land', biome: 'desert', color: { r: 186, g: 160, b: 114 } },
  { id: 43, name: 'Meteor', label: '陨石区', category: 'land', biome: 'rock', color: { r: 102, g: 94, b: 96 } },
  { id: 46, name: 'Moon Fungus', label: '月菌地面', category: 'land', biome: 'fungus', color: { r: 124, g: 138, b: 162 } },
  { id: 47, name: 'Farming Soil', label: '耕地', category: 'land', biome: 'road', color: { r: 104, g: 80, b: 58 } },

  // —— 地下、菌毯、遗迹与暴食 ——
  { id: 11, name: 'Carpet', label: '地毯地面', category: 'special', biome: 'floor', color: { r: 136, g: 72, b: 66 } },
  { id: 12, name: 'Checkers', label: '棋盘格地面', category: 'special', biome: 'floor', color: { r: 150, g: 148, b: 138 } },
  { id: 14, name: 'Blue Fungus', label: '蓝色菌毯', category: 'special', biome: 'fungus', color: { r: 80, g: 108, b: 146 } },
  { id: 15, name: 'Sinkhole', label: '塌陷地', category: 'special', biome: 'rock', color: { r: 62, g: 68, b: 52 } },
  { id: 16, name: 'Under Rock', label: '岩层地面', category: 'special', biome: 'rock', color: { r: 78, g: 74, b: 68 } },
  { id: 17, name: 'Mud', label: '泥沼', category: 'special', biome: 'marsh', color: { r: 94, g: 80, b: 58 } },
  { id: 18, name: 'Glowing Bricks', label: '发光砖地', category: 'special', biome: 'floor', color: { r: 144, g: 128, b: 92 } },
  { id: 19, name: 'Pale Bricks', label: '苍白砖地', category: 'special', biome: 'floor', color: { r: 164, g: 156, b: 136 } },
  { id: 20, name: 'Glowing Tiles', label: '发光地砖', category: 'special', biome: 'floor', color: { r: 132, g: 128, b: 118 } },
  { id: 21, name: 'Pale Tiles', label: '苍白地砖', category: 'special', biome: 'floor', color: { r: 126, g: 114, b: 96 } },
  { id: 22, name: 'Glowing Trim', label: '发光镶边', category: 'special', biome: 'floor', color: { r: 102, g: 98, b: 92 } },
  { id: 23, name: 'Pale Trim', label: '苍白镶边', category: 'special', biome: 'floor', color: { r: 142, g: 138, b: 128 } },
  { id: 24, name: 'Red Fungus', label: '红色菌毯', category: 'special', biome: 'fungus', color: { r: 142, g: 76, b: 74 } },
  { id: 25, name: 'Green Fungus', label: '绿色菌毯', category: 'special', biome: 'fungus', color: { r: 84, g: 126, b: 82 } },
  { id: 35, name: 'Gorge Peat Forest', label: '泥炭林', category: 'special', biome: 'forest', color: { r: 84, g: 76, b: 56 } },
  { id: 36, name: 'Gorge Park Grass', label: '公园草地', category: 'special', biome: 'grass', color: { r: 118, g: 142, b: 80 } },
  { id: 38, name: 'Gorge Gateway', label: '暴食石道', category: 'special', biome: 'road', color: { r: 128, g: 122, b: 108 } },
  { id: 39, name: 'Gorge Soil', label: '园土', category: 'special', biome: 'road', color: { r: 92, g: 74, b: 54 } },
  { id: 41, name: 'Gorge Citystone', label: '暴食城砖', category: 'special', biome: 'floor', color: { r: 122, g: 118, b: 110 } },
  { id: 45, name: 'Archives', label: '档案库地面', category: 'special', biome: 'rock', color: { r: 148, g: 142, b: 122 } },
  { id: 260, name: 'Vent Flooring', label: '喷气地板', category: 'special', biome: 'floor', color: { r: 92, g: 88, b: 86 } },
  { id: 263, name: 'Docks', label: '码头地板', category: 'land', biome: 'floor', color: { r: 148, g: 116, b: 82 } },
  { id: 269, name: 'Grey Mosaic', label: '灰马赛克地面', category: 'land', biome: 'floor', color: { r: 132, g: 130, b: 126 } },
  { id: 272, name: 'Carpet', label: '地毯地面', category: 'special', biome: 'floor', color: { r: 136, g: 72, b: 66 } },
]

/** 规范化地块名称：忽略大小写，折叠 `_` / `-` 与连续空白 */
export function normalizeTileName(gameName?: string | null): string {
  return (gameName ?? '').trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ')
}

/**
 * 按规范化 `GROUND_NAMES` / `INVERTED_WORLD_TILES` 名称的识别表。
 * 优先级高于数字 ID，以防 Mod 动态分配/复写 ID（如 `40=jungle`、高段 ID 冲突）导致错配。
 * 注意：故意不收录 `'ice floe'`，以保留历史单测用合成 ID `60263=Ice Floe` 验证未收录流程。
 */
const TILE_NAME_ALIASES: Record<string, TileNameAlias> = {
  // —— DST 原版扩展 / INVERTED_WORLD_TILES 常量名 ——
  'vent flooring': { label: '喷气地板', category: 'special', biome: 'floor', color: { r: 92, g: 88, b: 86 } },
  'vent floor': { label: '喷气地板', category: 'special', biome: 'floor', color: { r: 92, g: 88, b: 86 } },
  docks: { label: '码头地板', category: 'land', biome: 'floor', color: { r: 148, g: 116, b: 82 } },
  'monkey dock': { label: '猴岛码头', category: 'land', biome: 'floor', color: { r: 148, g: 116, b: 82 } },
  'monkey ground': { label: '猴岛沙滩', category: 'shore', biome: 'desert', color: { r: 208, g: 192, b: 154 } },
  carpet: { label: '地毯地面', category: 'special', biome: 'floor', color: { r: 136, g: 72, b: 66 } },
  carpet2: { label: '地毯地面', category: 'special', biome: 'floor', color: { r: 136, g: 72, b: 66 } },
  'grey mosaic': { label: '灰马赛克地面', category: 'land', biome: 'floor', color: { r: 132, g: 130, b: 126 } },
  'gray mosaic': { label: '灰马赛克地面', category: 'land', biome: 'floor', color: { r: 132, g: 130, b: 126 } },
  'mosaic grey': { label: '灰马赛克地面', category: 'land', biome: 'floor', color: { r: 132, g: 130, b: 126 } },
  'mosaic gray': { label: '灰马赛克地面', category: 'land', biome: 'floor', color: { r: 132, g: 130, b: 126 } },
  'red mosaic': { label: '红马赛克地面', category: 'land', biome: 'floor', color: { r: 146, g: 92, b: 86 } },
  'mosaic red': { label: '红马赛克地面', category: 'land', biome: 'floor', color: { r: 146, g: 92, b: 86 } },
  'blue mosaic': { label: '蓝马赛克地面', category: 'land', biome: 'floor', color: { r: 92, g: 116, b: 140 } },
  'mosaic blue': { label: '蓝马赛克地面', category: 'land', biome: 'floor', color: { r: 92, g: 116, b: 140 } },
  'ancient stonework': { label: '远古石工地面', category: 'special', biome: 'floor', color: { r: 140, g: 134, b: 118 } },
  cobblestones: { label: '卵石路', category: 'land', biome: 'road', color: { r: 158, g: 138, b: 108 } },
  'dragonfly flooring': { label: '鳞片地板', category: 'land', biome: 'floor', color: { r: 42, g: 96, b: 86 } },
  'beard rug': { label: '胡须地毯', category: 'special', biome: 'floor', color: { r: 74, g: 64, b: 58 } },
  beardrug: { label: '胡须地毯', category: 'special', biome: 'floor', color: { r: 74, g: 64, b: 58 } },
  vault: { label: '地窖石砖', category: 'special', biome: 'floor', color: { r: 114, g: 110, b: 102 } },
  'cotl gold': { label: '黄金地砖', category: 'special', biome: 'floor', color: { r: 168, g: 138, b: 74 } },
  'cotl brick': { label: '教徒砖地', category: 'special', biome: 'floor', color: { r: 126, g: 114, b: 102 } },
  gingerbread: { label: '姜饼地皮', category: 'special', biome: 'floor', color: { r: 146, g: 104, b: 68 } },
  'rift moon': { label: '月裂地皮', category: 'land', biome: 'fungus', color: { r: 108, g: 128, b: 146 } },
  shellbeach: { label: '贝壳滩', category: 'shore', biome: 'desert', color: { r: 206, g: 198, b: 178 } },
  pebblebeach: { label: '卵石滩', category: 'shore', biome: 'desert', color: { r: 168, g: 158, b: 124 } },
  fungusmoon: { label: '月菌地面', category: 'land', biome: 'fungus', color: { r: 124, g: 138, b: 162 } },
  archive: { label: '档案库地面', category: 'special', biome: 'rock', color: { r: 148, g: 142, b: 122 } },
  'farming soil': { label: '耕地', category: 'land', biome: 'road', color: { r: 104, g: 80, b: 58 } },
  'ocean coastal': { label: '近岸海域', category: 'ocean', biome: 'ocean', color: { r: 30, g: 64, b: 84 } },
  'ocean coastal shore': { label: '近岸浅滩', category: 'shore', biome: 'shallow', color: { r: 66, g: 108, b: 122 } },
  'ocean swell': { label: '涌浪海域', category: 'ocean', biome: 'ocean', color: { r: 22, g: 50, b: 68 } },
  'ocean rough': { label: '汹涌海域', category: 'ocean', biome: 'ocean', color: { r: 16, g: 37, b: 54 } },
  'ocean brinepool': { label: '盐沼海域', category: 'ocean', biome: 'ocean', color: { r: 28, g: 76, b: 78 } },
  'ocean brinepool shore': { label: '盐沼浅滩', category: 'shore', biome: 'shallow', color: { r: 74, g: 118, b: 122 } },
  'ocean hazardous': { label: '危险海域', category: 'ocean', biome: 'ocean', color: { r: 46, g: 32, b: 58 } },
  'ocean waterlog': { label: '浮木海域', category: 'ocean', biome: 'ocean', color: { r: 34, g: 82, b: 68 } },
  'gorge citystone': { label: '暴食城砖', category: 'special', biome: 'floor', color: { r: 122, g: 118, b: 110 } },
  'quagmire citystone': { label: '暴食城砖', category: 'special', biome: 'floor', color: { r: 122, g: 118, b: 110 } },
  'gorge gateway': { label: '暴食石道', category: 'special', biome: 'road', color: { r: 128, g: 122, b: 108 } },
  'quagmire gateway': { label: '暴食石道', category: 'special', biome: 'road', color: { r: 128, g: 122, b: 108 } },
  'quagmire peatforest': { label: '泥炭林', category: 'special', biome: 'forest', color: { r: 84, g: 76, b: 56 } },
  'quagmire parkfield': { label: '公园草地', category: 'special', biome: 'grass', color: { r: 118, g: 142, b: 80 } },
  'quagmire parkstone': { label: '暴食石道', category: 'special', biome: 'road', color: { r: 128, g: 122, b: 108 } },
  'quagmire soil': { label: '园土', category: 'special', biome: 'road', color: { r: 92, g: 74, b: 54 } },

  // —— 海难（Shipwrecked / Island Adventures） ——
  'water mangrove': { label: '红树林水域', category: 'ocean', biome: 'shallow', color: { r: 44, g: 82, b: 70 } },
  'ocean mangrove': { label: '红树林水域', category: 'ocean', biome: 'shallow', color: { r: 44, g: 82, b: 70 } },
  mangrove: { label: '红树林水域', category: 'ocean', biome: 'shallow', color: { r: 44, g: 82, b: 70 } },
  'water shallow': { label: '浅海', category: 'ocean', biome: 'shallow', color: { r: 54, g: 98, b: 108 } },
  'ocean shallow': { label: '浅海', category: 'ocean', biome: 'shallow', color: { r: 54, g: 98, b: 108 } },
  'water medium': { label: '中海', category: 'ocean', biome: 'ocean', color: { r: 34, g: 72, b: 90 } },
  'ocean medium': { label: '中海', category: 'ocean', biome: 'ocean', color: { r: 34, g: 72, b: 90 } },
  'water deep': { label: '深海', category: 'ocean', biome: 'ocean', color: { r: 22, g: 48, b: 68 } },
  'ocean deep': { label: '深海', category: 'ocean', biome: 'ocean', color: { r: 22, g: 48, b: 68 } },
  'water coral': { label: '珊瑚海域', category: 'ocean', biome: 'shallow', color: { r: 46, g: 102, b: 98 } },
  'ocean coral': { label: '珊瑚海域', category: 'ocean', biome: 'shallow', color: { r: 46, g: 102, b: 98 } },
  'water shipgraveyard': { label: '沉船墓地', category: 'ocean', biome: 'ocean', color: { r: 42, g: 58, b: 68 } },
  'ocean shipgraveyard': { label: '沉船墓地', category: 'ocean', biome: 'ocean', color: { r: 42, g: 58, b: 68 } },
  'water lilypond': { label: '睡莲池塘', category: 'ocean', biome: 'shallow', color: { r: 52, g: 88, b: 72 } },
  lilypond: { label: '睡莲池塘', category: 'ocean', biome: 'shallow', color: { r: 52, g: 88, b: 72 } },
  'water volcano': { label: '火山水域', category: 'ocean', biome: 'ocean', color: { r: 64, g: 42, b: 46 } },
  beach: { label: '沙滩', category: 'shore', biome: 'desert', color: { r: 186, g: 168, b: 126 } },
  'sandy beach': { label: '沙滩', category: 'shore', biome: 'desert', color: { r: 186, g: 168, b: 126 } },
  jungle: { label: '丛林', category: 'land', biome: 'forest', color: { r: 58, g: 86, b: 48 } },
  meadow: { label: '草甸', category: 'land', biome: 'grass', color: { r: 112, g: 132, b: 72 } },
  magmafield: { label: '熔岩地', category: 'land', biome: 'volcano', color: { r: 108, g: 68, b: 50 } },
  'magma field': { label: '熔岩地', category: 'land', biome: 'volcano', color: { r: 108, g: 68, b: 50 } },
  tidalmarsh: { label: '潮汐沼泽', category: 'land', biome: 'marsh', color: { r: 72, g: 84, b: 70 } },
  'tidal marsh': { label: '潮汐沼泽', category: 'land', biome: 'marsh', color: { r: 72, g: 84, b: 70 } },
  ash: { label: '灰烬地', category: 'land', biome: 'rock', color: { r: 104, g: 98, b: 91 } },
  volcano: { label: '火山地', category: 'land', biome: 'volcano', color: { r: 78, g: 56, b: 48 } },
  'volcano rock': { label: '火山岩', category: 'land', biome: 'volcano', color: { r: 62, g: 56, b: 54 } },
  'volcano noise': { label: '火山杂地', category: 'land', biome: 'volcano', color: { r: 84, g: 64, b: 52 } },
  obsidian: { label: '黑曜石地', category: 'special', biome: 'volcano', color: { r: 52, g: 46, b: 58 } },
  snakeskin: { label: '蛇皮地毯', category: 'special', biome: 'floor', color: { r: 96, g: 76, b: 64 } },
  flood: { label: '积水地', category: 'shore', biome: 'shallow', color: { r: 62, g: 96, b: 104 } },
  quicksand: { label: '流沙', category: 'shore', biome: 'desert', color: { r: 158, g: 138, b: 96 } },

  // —— 哈姆雷特（Hamlet / Porkland） ——
  deeprainforest: { label: '深雨林', category: 'land', biome: 'forest', color: { r: 46, g: 76, b: 48 } },
  'deep rainforest': { label: '深雨林', category: 'land', biome: 'forest', color: { r: 46, g: 76, b: 48 } },
  'deeprainforest nocanopy': { label: '露天深雨林', category: 'land', biome: 'forest', color: { r: 56, g: 86, b: 54 } },
  rainforest: { label: '雨林', category: 'land', biome: 'forest', color: { r: 70, g: 104, b: 60 } },
  plains: { label: '平原', category: 'land', biome: 'grass', color: { r: 146, g: 128, b: 74 } },
  foundation: { label: '石砖地基', category: 'special', biome: 'floor', color: { r: 124, g: 120, b: 110 } },
  gasjungle: { label: '毒气雨林', category: 'land', biome: 'marsh', color: { r: 84, g: 90, b: 54 } },
  'gas jungle': { label: '毒气雨林', category: 'land', biome: 'marsh', color: { r: 84, g: 90, b: 54 } },
  suburb: { label: '苔藓郊区', category: 'land', biome: 'grass', color: { r: 90, g: 102, b: 78 } },
  fields: { label: '农田', category: 'land', biome: 'grass', color: { r: 100, g: 112, b: 68 } },
  antfloor: { label: '蚁穴地面', category: 'special', biome: 'rock', color: { r: 104, g: 84, b: 58 } },
  'ant floor': { label: '蚁穴地面', category: 'special', biome: 'rock', color: { r: 104, g: 84, b: 58 } },
  painted: { label: '彩绘沙地', category: 'land', biome: 'desert', color: { r: 144, g: 98, b: 72 } },
  cobbleroad: { label: '鹅卵石路', category: 'land', biome: 'road', color: { r: 138, g: 126, b: 108 } },
  'cobble road': { label: '鹅卵石路', category: 'land', biome: 'road', color: { r: 138, g: 126, b: 108 } },
  checkeredlawn: { label: '方格草坪', category: 'special', biome: 'grass', color: { r: 102, g: 126, b: 76 } },
  'checkered lawn': { label: '方格草坪', category: 'special', biome: 'grass', color: { r: 102, g: 126, b: 76 } },
  battleground: { label: '远古战场', category: 'land', biome: 'rock', color: { r: 88, g: 78, b: 70 } },
  hamarchive: { label: '哈姆雷特遗迹', category: 'special', biome: 'floor', color: { r: 118, g: 112, b: 94 } },
  'ham archive': { label: '哈姆雷特遗迹', category: 'special', biome: 'floor', color: { r: 118, g: 112, b: 94 } },
  pigruins: { label: '猪人遗迹', category: 'special', biome: 'rock', color: { r: 106, g: 104, b: 90 } },
  'pig ruins': { label: '猪人遗迹', category: 'special', biome: 'rock', color: { r: 106, g: 104, b: 90 } },
  'pigruins nocanopy': { label: '露天猪人遗迹', category: 'special', biome: 'rock', color: { r: 116, g: 114, b: 98 } },
  batfloor: { label: '蝙蝠洞地面', category: 'special', biome: 'rock', color: { r: 72, g: 64, b: 74 } },
  'bat floor': { label: '蝙蝠洞地面', category: 'special', biome: 'rock', color: { r: 72, g: 64, b: 74 } },
  lawn: { label: '草坪', category: 'land', biome: 'grass', color: { r: 94, g: 124, b: 68 } },
  interior: { label: '室内地面', category: 'special', biome: 'floor', color: { r: 92, g: 82, b: 70 } },
  cliff: { label: '悬崖', category: 'special', biome: 'rock', color: { r: 60, g: 56, b: 52 } },

  // —— 热带体验（Tropical Experience）与海底世界等常见扩展 ——
  'underwater sandy': { label: '海底沙地', category: 'land', biome: 'underwater', color: { r: 70, g: 98, b: 96 } },
  'underwater rocky': { label: '海底岩地', category: 'land', biome: 'underwater', color: { r: 54, g: 74, b: 82 } },
  windy: { label: '飓风平原', category: 'land', biome: 'grass', color: { r: 122, g: 118, b: 82 } },
  frost: { label: '冰雪地面', category: 'land', biome: 'snow', color: { r: 162, g: 178, b: 188 } },
  snow: { label: '冰雪地面', category: 'land', biome: 'snow', color: { r: 162, g: 178, b: 188 } },
  glacier: { label: '冰雪地面', category: 'land', biome: 'snow', color: { r: 162, g: 178, b: 188 } },
  swamp: { label: '湿地沼泽', category: 'land', biome: 'marsh', color: { r: 74, g: 78, b: 66 } },
}

/** 地块 ID → 颜色。渲染与图例共用此真源 */
export const DEFAULT_TILE_PALETTE: Record<number, Rgb> = Object.fromEntries(
  TILE_CATALOG.map(spec => [spec.id, spec.color]),
)

const BY_ID = new Map(TILE_CATALOG.map(spec => [spec.id, spec]))

/** 图例标签最长长度；契约里也是这么限的，超了会被拒 */
const MAX_LABEL_LENGTH = 32

function formatUnknownTileLabel(id: number, gameName?: string | null): string {
  const name = (gameName ?? '').trim()
  const label = name ? `${name}（未收录）` : `未收录地块 #${id}`
  return label.length > MAX_LABEL_LENGTH ? `${label.slice(0, MAX_LABEL_LENGTH - 1)}…` : label
}

/** 根据规范化地皮名或历史 ID 段，为未收录 Mod 地皮推断协调分类与笔触语义 */
function inferTileSemantics(
  id: number,
  normalizedName: string,
): { category: TileCategory, biome: TileBiome, semanticTone: TileSemanticTone | null } {
  if (normalizedName) {
    if (/(^| )(void|impassable|unexplored|invalid)( |$)/.test(normalizedName)) {
      return { category: 'special', biome: 'void', semanticTone: null }
    }
    if (/underwater|seabed/.test(normalizedName)) {
      return { category: 'land', biome: 'underwater', semanticTone: 'underwater' }
    }
    if (/shallow|brinepool shore|lilypond|flood/.test(normalizedName)) {
      return { category: 'ocean', biome: 'shallow', semanticTone: 'shallow' }
    }
    if (/water|ocean|sea|lake|river|pond/.test(normalizedName)) {
      return { category: 'ocean', biome: 'ocean', semanticTone: 'ocean' }
    }
    if (/beach|shore|sand|dune|coast/.test(normalizedName)) {
      return { category: 'shore', biome: 'shore', semanticTone: 'shore' }
    }
    if (/volcano|magma|lava|obsidian|caldera|brimstone/.test(normalizedName)) {
      return { category: 'land', biome: 'volcano', semanticTone: 'volcano' }
    }
    if (/snow|ice|frost|glacier|tundra/.test(normalizedName)) {
      return { category: 'land', biome: 'snow', semanticTone: 'snow' }
    }
    if (/rainforest|jungle|forest|wood|tree|deciduous|canopy|peat/.test(normalizedName)) {
      return { category: 'land', biome: 'forest', semanticTone: 'forest' }
    }
    if (/marsh|swamp|bog|mud|mire|wetland|tidal|gas/.test(normalizedName)) {
      return { category: 'land', biome: 'marsh', semanticTone: 'marsh' }
    }
    if (/desert|savanna|painted|arid/.test(normalizedName)) {
      return { category: 'land', biome: 'desert', semanticTone: 'desert' }
    }
    if (/fungus|mycelium|spore|moon|rift/.test(normalizedName)) {
      return { category: 'land', biome: 'fungus', semanticTone: 'fungus' }
    }
    if (/grass|meadow|plain|lawn|field|farm|park|suburb|moss/.test(normalizedName)) {
      return { category: 'land', biome: 'grass', semanticTone: 'grass' }
    }
    if (/road|path|cobble|trail|street|gateway/.test(normalizedName)) {
      return { category: 'land', biome: 'road', semanticTone: 'road' }
    }
    if (/floor|brick|tile|carpet|rug|dock|mosaic|foundation|archive|vault|marble|plank|checkers|trim|gold/.test(normalizedName)) {
      return { category: 'special', biome: 'floor', semanticTone: 'floor' }
    }
    if (/rock|stone|cave|ruin|cliff|ash|meteor|sinkhole|ant|bat|battle|dirt/.test(normalizedName)) {
      return { category: 'land', biome: 'rock', semanticTone: 'rock' }
    }
  }
  if (id >= 200 && id <= 256) {
    return { category: 'ocean', biome: 'ocean', semanticTone: null }
  }
  if (id >= 257 && id <= 260) {
    return { category: 'shore', biome: 'desert', semanticTone: null }
  }
  if (id >= 261 && id <= 288) {
    return { category: 'ocean', biome: 'ocean', semanticTone: null }
  }
  return { category: 'special', biome: 'rock', semanticTone: null }
}

/** 按 ID 查目录项；未收录的返回 undefined */
export function findTileSpec(id: number): TileSpec | undefined {
  return BY_ID.get(id)
}

/** 按游戏官方名查规范化别名 */
export function findTileAliasByName(gameName?: string | null): TileNameAlias | undefined {
  const normalized = normalizeTileName(gameName)
  return normalized ? TILE_NAME_ALIASES[normalized] : undefined
}

/**
 * 统一解析地块元数据（图例与渲染器共用此单一真源）。
 *
 * 解析优先级：
 * 1. 游戏回传的 `gameName` 命中规范化别名表 → 优先按名识别（杜绝 Mod 动态/覆盖 ID 冲突）；
 * 2. 命中固定 ID 目录，且无名 / 属于原版 `< 256` 段 / 与该 ID 原版名一致 → 使用目录项；
 * 3. 否则进入低饱和语义推断（`known: false`），并保留原版名供图例展示。
 * 若显式传入了非默认自定义 `palette` 且包含 `id`，颜色覆盖为 `palette[id]`。
 */
export function resolveTileMeta(
  id: number,
  gameName?: string | null,
  palette: Record<number, Rgb> = DEFAULT_TILE_PALETTE,
): ResolvedTileMeta {
  const customColor = palette !== DEFAULT_TILE_PALETTE && Object.hasOwn(palette, id)
    ? palette[id]
    : undefined
  const normalizedName = normalizeTileName(gameName)

  const alias = normalizedName ? TILE_NAME_ALIASES[normalizedName] : undefined
  if (alias) {
    return {
      known: true,
      label: alias.label,
      category: alias.category,
      biome: alias.biome,
      color: customColor ?? alias.color,
    }
  }

  const spec = BY_ID.get(id)
  if (spec && (!normalizedName || id < 256 || normalizeTileName(spec.name) === normalizedName)) {
    return {
      known: true,
      label: spec.label,
      category: spec.category,
      biome: spec.biome,
      color: customColor ?? palette[id] ?? spec.color,
    }
  }

  const inferred = inferTileSemantics(id, normalizedName)
  return {
    known: false,
    label: formatUnknownTileLabel(id, gameName),
    category: inferred.category,
    biome: inferred.biome,
    color: customColor ?? deriveTileColor(id, inferred.semanticTone),
  }
}

/** 这个地块有没有收录（复用统一解析引擎） */
export function isKnownTile(id: number, gameName?: string | null): boolean {
  return resolveTileMeta(id, gameName).known
}

/** 地块的实际用色（优先自定义色板，其次按名/ID 解析，最后低饱和语义派生） */
export function resolveTileColor(id: number, palette: Record<number, Rgb>, gameName?: string | null): Rgb {
  return resolveTileMeta(id, gameName, palette).color
}

/** 图例上的名字 */
export function tileLabel(id: number, gameName?: string | null): string {
  return resolveTileMeta(id, gameName).label
}
