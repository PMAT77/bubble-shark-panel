import type { MapLandmarkCategory, MapLandmarkTier } from '../../../../shared/contracts/map'
import type { Rgb } from './color'

/**
 * 关键地标目录：prefab → 中文名 + 分类 + 显隐层级 + 标记色。
 *
 * v2 起地标不再烤死在静态 PNG 上，而是随 `result.json` 下发坐标由前端以 DST 手绘风
 * SVG 图标渲染；这里的颜色与形状同时供图例、筛选芯片与旧版渲染回退共用。
 */

export type LandmarkCategory = MapLandmarkCategory
export type LandmarkTier = MapLandmarkTier

/** 标记形状（供兼容旧图例与经典渲染模式使用） */
export type LandmarkShape = 'circle' | 'square' | 'diamond'

export interface LandmarkSpec {
  /** 面板内部的分类键，图例、图标映射与默认显隐都按它走 */
  key: string
  label: string
  category: LandmarkCategory
  /** core 默认显示；dense 为密集资源默认隐藏，可在界面一键开启 */
  tier: LandmarkTier
  /** 标记颜色：每个地标两两唯一 */
  color: Rgb
  /** 游戏里对应的实体名；同一地标有多种形态时列全 */
  prefabs: readonly string[]
}

export const LANDMARK_CATEGORY_LABELS: Record<LandmarkCategory, string> = {
  world_portal: '世界入口与洞穴',
  passage: '传送通道',
  boss: '首领 Boss',
  poi: '关键据点',
  resource: '密集资源',
}

export const LANDMARK_CATEGORY_ORDER: Record<LandmarkCategory, number> = {
  world_portal: 0,
  passage: 1,
  boss: 2,
  poi: 3,
  resource: 4,
}

export const LANDMARK_SHAPES: Record<LandmarkCategory, LandmarkShape> = {
  world_portal: 'circle',
  passage: 'circle',
  boss: 'diamond',
  poi: 'square',
  resource: 'square',
}

/** 分类兜底色（仅未知 key 回落） */
export const LANDMARK_COLORS: Record<LandmarkCategory, Rgb> = {
  world_portal: { r: 0, g: 229, b: 255 },
  passage: { r: 0, g: 230, b: 118 },
  boss: { r: 255, g: 82, b: 82 },
  poi: { r: 255, g: 213, b: 79 },
  resource: { r: 179, g: 157, b: 219 },
}

export const LANDMARK_CATALOG: readonly LandmarkSpec[] = [
  // —— 世界入口与洞穴（默认开） ——
  { key: 'cave_entrance', label: '洞穴入口', category: 'world_portal', tier: 'core', color: { r: 0, g: 229, b: 255 }, prefabs: ['cave_entrance', 'cave_entrance_open'] },
  { key: 'cave_exit', label: '洞穴楼梯', category: 'world_portal', tier: 'core', color: { r: 245, g: 176, b: 65 }, prefabs: ['cave_exit'] },

  // —— 传送通道（默认开） ——
  { key: 'multiplayer_portal', label: '绚丽之门', category: 'passage', tier: 'core', color: { r: 236, g: 112, b: 179 }, prefabs: ['multiplayer_portal', 'multiplayer_portal_moonrock'] },
  { key: 'wormhole', label: '虫洞', category: 'passage', tier: 'core', color: { r: 0, g: 230, b: 118 }, prefabs: ['wormhole', 'wormhole_limited_1', 'wormhole_limited_2'] },
  { key: 'resurrectionstone', label: '复活石', category: 'passage', tier: 'core', color: { r: 224, g: 64, b: 251 }, prefabs: ['resurrectionstone'] },
  { key: 'atrium_gate', label: '远古大门', category: 'passage', tier: 'core', color: { r: 83, g: 109, b: 254 }, prefabs: ['atrium_gate'] },

  // —— 首领 Boss（默认开） ——
  { key: 'dragonfly', label: '龙蝇', category: 'boss', tier: 'core', color: { r: 255, g: 82, b: 82 }, prefabs: ['dragonfly'] },
  { key: 'beequeenhive', label: '蜂后巢', category: 'boss', tier: 'core', color: { r: 255, g: 112, b: 67 }, prefabs: ['beequeenhive'] },
  { key: 'antlion', label: '蚁狮', category: 'boss', tier: 'core', color: { r: 255, g: 160, b: 0 }, prefabs: ['antlion'] },
  { key: 'klaus_sack', label: '克劳斯赃物袋', category: 'boss', tier: 'core', color: { r: 229, g: 57, b: 53 }, prefabs: ['klaus_sack'] },
  { key: 'crabking', label: '帝王蟹', category: 'boss', tier: 'core', color: { r: 38, g: 166, b: 154 }, prefabs: ['crabking'] },
  { key: 'minotaur', label: '远古守护者', category: 'boss', tier: 'core', color: { r: 171, g: 71, b: 188 }, prefabs: ['minotaur'] },
  { key: 'toadstool_cap', label: '毒菌蟾蜍', category: 'boss', tier: 'core', color: { r: 124, g: 179, b: 66 }, prefabs: ['toadstool_cap'] },

  // —— 关键据点（默认开） ——
  { key: 'pigking', label: '猪王', category: 'poi', tier: 'core', color: { r: 255, g: 213, b: 79 }, prefabs: ['pigking'] },
  { key: 'oasislake', label: '绿洲湖', category: 'poi', tier: 'core', color: { r: 38, g: 198, b: 218 }, prefabs: ['oasislake'] },
  { key: 'moonbase', label: '月台遗址', category: 'poi', tier: 'core', color: { r: 236, g: 239, b: 241 }, prefabs: ['moonbase'] },
  { key: 'glommerstatue', label: '格罗姆雕像', category: 'poi', tier: 'core', color: { r: 255, g: 128, b: 171 }, prefabs: ['glommerstatue'] },
  { key: 'walrus_camp', label: '海象营地', category: 'poi', tier: 'core', color: { r: 129, g: 212, b: 250 }, prefabs: ['walrus_camp'] },
  { key: 'hermithouse', label: '寄居蟹之家', category: 'poi', tier: 'core', color: { r: 141, g: 110, b: 99 }, prefabs: ['hermithouse', 'hermithouse_construction1', 'hermithouse_construction2', 'hermithouse_construction3'] },
  { key: 'monkeyqueen', label: '月亮码头女王', category: 'poi', tier: 'core', color: { r: 255, g: 179, b: 0 }, prefabs: ['monkeyqueen'] },
  { key: 'ancient_altar', label: '远古伪科学站', category: 'poi', tier: 'core', color: { r: 212, g: 175, b: 55 }, prefabs: ['ancient_altar', 'ancient_altar_broken'] },
  { key: 'octopusking', label: '章鱼王', category: 'poi', tier: 'core', color: { r: 244, g: 81, b: 30 }, prefabs: ['octopusking'] },

  // —— 密集资源（默认收起，可按类一键开启） ——
  { key: 'pighouse', label: '猪人房', category: 'resource', tier: 'dense', color: { r: 255, g: 152, b: 0 }, prefabs: ['pighouse'] },
  { key: 'mermhouse', label: '鱼人房', category: 'resource', tier: 'dense', color: { r: 77, g: 182, b: 172 }, prefabs: ['mermhouse'] },
  { key: 'tallbirdnest', label: '高鸟巢', category: 'resource', tier: 'dense', color: { r: 255, g: 241, b: 118 }, prefabs: ['tallbirdnest'] },
  { key: 'spiderden', label: '蜘蛛巢', category: 'resource', tier: 'dense', color: { r: 179, g: 157, b: 219 }, prefabs: ['spiderden', 'spider_den'] },
  { key: 'rabbithole', label: '兔洞', category: 'resource', tier: 'dense', color: { r: 188, g: 170, b: 164 }, prefabs: ['rabbithole', 'rabbit_hole'] },
  { key: 'beehive', label: '蜂巢', category: 'resource', tier: 'dense', color: { r: 255, g: 202, b: 40 }, prefabs: ['beehive'] },
  { key: 'tentacle', label: '触手', category: 'resource', tier: 'dense', color: { r: 194, g: 24, b: 91 }, prefabs: ['tentacle'] },
]

const BY_PREFAB = new Map<string, LandmarkSpec>(
  LANDMARK_CATALOG.flatMap(spec => spec.prefabs.map(prefab => [prefab, spec] as const)),
)

const BY_KEY = new Map(LANDMARK_CATALOG.map(spec => [spec.key, spec]))

/** 按 prefab 查目录项；不在白名单里的返回 null */
export function resolveLandmark(prefab: string): LandmarkSpec | null {
  return BY_PREFAB.get(prefab) ?? null
}

export function findLandmarkByKey(key: string): LandmarkSpec | null {
  return BY_KEY.get(key) ?? null
}

/** 标记色；未知 key 回落到分类兜底色 */
export function landmarkColor(key: string): Rgb {
  const spec = BY_KEY.get(key)
  if (spec) {
    return spec.color
  }
  return LANDMARK_COLORS.boss
}

/** 标记形状；图例与经典渲染模式共用 */
export function landmarkShape(key: string): LandmarkShape {
  return LANDMARK_SHAPES[BY_KEY.get(key)?.category ?? 'boss']
}

/** 默认是否勾选显示（core 为真，dense 为假） */
export function landmarkDefaultVisible(key: string): boolean {
  const spec = BY_KEY.get(key)
  return spec ? spec.tier === 'core' : true
}

/** 生成注入 Lua 脚本的白名单表内容：`pigking=1,cave_entrance=1,...` */
export function landmarkScriptWhitelist(): string {
  return LANDMARK_CATALOG
    .flatMap(spec => spec.prefabs)
    .map(prefab => `${prefab}=1`)
    .join(',')
}
