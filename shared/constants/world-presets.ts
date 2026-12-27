import type { ClusterGameMode } from '../contracts/cluster'
import type { CavesWorldgenPreset, MasterWorldgenPreset, ShardWorldgenPreset } from '../contracts/shard'
import type { WorldKind } from '../contracts/world'

export interface OfficialWorldPresetDefinition {
  id: string
  name: string
  description: string
  worldKind: WorldKind
  worldgenPreset: ShardWorldgenPreset
  ruleOverrides: Readonly<Record<string, string>>
  worldgenOverrides: Readonly<Record<string, string>>
  /** 仅作轻提示：建议用户在房间设置中按需同步大厅显示的游戏模式，不自动改写 cluster.ini */
  recommendedGameMode: ClusterGameMode | null
}

export const MASTER_WORLDGEN_PRESETS: readonly MasterWorldgenPreset[] = [
  'SURVIVAL_TOGETHER',
  'SURVIVAL_TOGETHER_CLASSIC',
  'SURVIVAL_DEFAULT_PLUS',
  'COMPLETE_DARKNESS',
  'TERRARIA',
] as const

export const CAVES_WORLDGEN_PRESETS: readonly CavesWorldgenPreset[] = [
  'DST_CAVE',
  'DST_CAVE_PLUS',
  'COMPLETE_DARKNESS',
  'TERRARIA_CAVE',
] as const

/**
 * DST 内置官方世界预设模板（对齐游戏内游玩风格与世界生成预设）。
 *
 * 规则与生成键均受控于 `WORLD_CONFIG_KEYS` 与前端 `DST_WORLD_CONFIG_CATALOG`，
 * 套用时将显式展开到草稿表单，便于直观审阅、二次微调，以及在已生成世界上安全仅套用规则。
 */
export const OFFICIAL_WORLD_PRESETS: readonly OfficialWorldPresetDefinition[] = [
  // ── 地上官方预设 ──────────────────────────────────────────────
  {
    id: 'official:surface:survival',
    name: '标准生存',
    description: '标准联机生存体验，死亡变为幽灵，全员阵亡将触发世界重置倒计时。',
    worldKind: 'surface',
    worldgenPreset: 'SURVIVAL_TOGETHER',
    ruleOverrides: {},
    worldgenOverrides: {},
    recommendedGameMode: 'survival',
  },
  {
    id: 'official:surface:relaxed',
    name: '轻松模式',
    description: '饥饿、温度与黑暗伤害非致命，绚丽之门可复活且无重置倒计时，怪物与灾害压力更轻。',
    worldKind: 'surface',
    worldgenPreset: 'SURVIVAL_TOGETHER',
    ruleOverrides: {
      portalresurection: 'always',
      ghostsanitydrain: 'none',
      resettime: 'none',
      extrastartingitems: 'always',
      healthpenalty: 'none',
      lessdamagetaken: 'always',
      temperaturedamage: 'nonlethal',
      hunger: 'nonlethal',
      darkness: 'nonlethal',
      shadowcreatures: 'rare',
      brightmarecreatures: 'rare',
      hounds: 'rare',
      wildfires: 'rare',
      basicresource_regrowth: 'default',
    },
    worldgenOverrides: {},
    recommendedGameMode: 'easy',
  },
  {
    id: 'official:surface:endless',
    name: '无尽模式',
    description: '取消全员阵亡重置世界，绚丽之门随时可复活，适合长期建家与休闲联机。',
    worldKind: 'surface',
    worldgenPreset: 'SURVIVAL_TOGETHER',
    ruleOverrides: {
      portalresurection: 'always',
      resettime: 'none',
      basicresource_regrowth: 'default',
    },
    worldgenOverrides: {},
    recommendedGameMode: 'endless',
  },
  {
    id: 'official:surface:wilderness',
    name: '荒野模式',
    description: '随机位置出生，死亡直接重新选择角色而非变为幽灵，取消世界重置倒计时。',
    worldKind: 'surface',
    worldgenPreset: 'SURVIVAL_TOGETHER',
    ruleOverrides: {
      spawnmode: 'random',
      ghostenabled: 'none',
      resettime: 'none',
      basicresource_regrowth: 'default',
    },
    worldgenOverrides: {},
    recommendedGameMode: 'wilderness',
  },
  {
    id: 'official:surface:lights_out',
    name: '暗无天日',
    description: '世界永久处于黑夜并搭配暗夜初始营地，极度考验照明与理智管理。',
    worldKind: 'surface',
    worldgenPreset: 'COMPLETE_DARKNESS',
    ruleOverrides: {
      day: 'onlynight',
    },
    worldgenOverrides: {
      start_location: 'darkness',
    },
    recommendedGameMode: 'darkandwildernes',
  },
  {
    id: 'official:surface:classic',
    name: '联机经典',
    description: '采用经典生物群落任务集生成地图，接近早期单机与经典联机版地形结构。',
    worldKind: 'surface',
    worldgenPreset: 'SURVIVAL_TOGETHER_CLASSIC',
    ruleOverrides: {},
    worldgenOverrides: {
      task_set: 'classic',
    },
    recommendedGameMode: 'survival',
  },
  {
    id: 'official:surface:plus',
    name: '资源丰富',
    description: '加强版初始营地与更充裕的基础资源分布，前期开荒更顺畅。',
    worldKind: 'surface',
    worldgenPreset: 'SURVIVAL_DEFAULT_PLUS',
    ruleOverrides: {},
    worldgenOverrides: {
      start_location: 'plus',
      berrybush: 'often',
      carrot: 'often',
      flint: 'often',
      grass: 'often',
      sapling: 'often',
      trees: 'often',
    },
    recommendedGameMode: 'survival',
  },
  {
    id: 'official:surface:terraria',
    name: '泰拉瑞亚',
    description: '以泰拉瑞亚联动预设生成地上世界，保留标志性盒中泰拉与相关地形风格。',
    worldKind: 'surface',
    worldgenPreset: 'TERRARIA',
    ruleOverrides: {
      eyeofterror: 'often',
    },
    worldgenOverrides: {
      terrariumchest: 'default',
    },
    recommendedGameMode: 'survival',
  },

  // ── 洞穴官方预设 ──────────────────────────────────────────────
  {
    id: 'official:caves:standard',
    name: '标准洞穴',
    description: '标准地下洞穴与远古遗迹配置，适合搭配多数地上世界。',
    worldKind: 'caves',
    worldgenPreset: 'DST_CAVE',
    ruleOverrides: {},
    worldgenOverrides: {},
    recommendedGameMode: null,
  },
  {
    id: 'official:caves:relaxed',
    name: '轻松洞穴',
    description: '配合轻松模式的洞穴规则：降低地震、蠕虫袭击与遗迹梦魇频率，关闭酸雨。',
    worldKind: 'caves',
    worldgenPreset: 'DST_CAVE',
    ruleOverrides: {
      earthquakes: 'rare',
      wormattacks: 'rare',
      nightmarecreatures: 'rare',
      acidrain_enabled: 'none',
    },
    worldgenOverrides: {},
    recommendedGameMode: null,
  },
  {
    id: 'official:caves:plus',
    name: '资源丰富洞穴',
    description: '洞穴内基础资源、荧光花与落水洞光照更充裕，探索压力更小。',
    worldKind: 'caves',
    worldgenPreset: 'DST_CAVE_PLUS',
    ruleOverrides: {},
    worldgenOverrides: {
      cavelight: 'fast',
      flower_cave: 'often',
      flint: 'often',
      grass: 'often',
      sapling: 'often',
    },
    recommendedGameMode: null,
  },
  {
    id: 'official:caves:darkness',
    name: '永恒黑暗洞穴',
    description: '洞穴极暗挑战预设，适合与地上「暗无天日」配套使用。',
    worldKind: 'caves',
    worldgenPreset: 'COMPLETE_DARKNESS',
    ruleOverrides: {},
    worldgenOverrides: {
      cavelight: 'never',
    },
    recommendedGameMode: null,
  },
] as const

export function findOfficialWorldPreset(id: string): OfficialWorldPresetDefinition | undefined {
  return OFFICIAL_WORLD_PRESETS.find(item => item.id === id)
}

export function listOfficialWorldPresets(worldKind?: WorldKind): readonly OfficialWorldPresetDefinition[] {
  if (!worldKind) {
    return OFFICIAL_WORLD_PRESETS
  }
  return OFFICIAL_WORLD_PRESETS.filter(item => item.worldKind === worldKind)
}
