import {
  CAVES_WORLDGEN_PRESETS,
  MASTER_WORLDGEN_PRESETS,
} from '../../../../../shared/constants/world-presets'
import type {
  CavesWorldgenPreset,
  MasterWorldgenPreset,
  ShardId,
  ShardWorldgenPreset,
} from '../../../../../shared/contracts/shard'
import type { WorldKind } from '../../../../../shared/contracts/world'
import { buildOverridesBlock, parseOverridesBlock } from './lua-overrides'

const MASTER_PRESETS: MasterWorldgenPreset[] = [...MASTER_WORLDGEN_PRESETS]
const CAVES_PRESETS: CavesWorldgenPreset[] = [...CAVES_WORLDGEN_PRESETS]

export function isValidWorldgenPreset(shardId: ShardId, preset: string): preset is ShardWorldgenPreset {
  if (shardId === 'master') {
    return (MASTER_PRESETS as string[]).includes(preset)
  }
  return (CAVES_PRESETS as string[]).includes(preset)
}

export function defaultWorldgenPreset(shardId: ShardId): ShardWorldgenPreset {
  return shardId === 'master' ? 'SURVIVAL_TOGETHER' : 'DST_CAVE'
}

export interface ParsedWorldgenOverride {
  preset: string | null
  overrides: Record<string, string>
  warnings: string[]
}

/** 取指定键的字符串值；`preset` 必须整词匹配，避免命中 `worldgen_preset` */
function matchPresetKey(content: string, key: string): string | null {
  const pattern = '(?:^|[^a-z_])' + key + '\\s*=\\s*["\']([^"\']+)["\']'
  const matched = content.match(new RegExp(pattern))
  return matched?.[1]?.trim() || null
}

/**
 * 解析 worldgenoverride.lua。
 * 预设键按 DST 的优先级读取：preset（同时指定 worldgen/settings 预设）→ worldgen_preset → settings_preset。
 */
export function parseWorldgenOverride(content: string): ParsedWorldgenOverride {
  const warnings: string[] = []
  const overrides = parseOverridesBlock(content)
  const preset = matchPresetKey(content, 'preset')
    ?? matchPresetKey(content, 'worldgen_preset')
    ?? matchPresetKey(content, 'settings_preset')
  if (!preset) {
    warnings.push('worldgenoverride.lua 中未识别 preset，将使用默认预设')
    return { preset: null, overrides, warnings }
  }
  return { preset, overrides, warnings }
}

/**
 * 世界生成覆盖文件内容。
 *
 * DST 的实际行为（scripts/shardindex.lua → ShardIndex:SetServerShardData）决定这个文件必须是
 * 「预设 + 全部覆盖项」的唯一真源：只要 preset 能同时解析出 worldgen 与 settings 预设，
 * DST 就会用本文件整份替换 world.options，把 leveldataoverride.lua 的结果丢弃；
 * 因此**不能**只写预设、把覆盖项留在另一个文件里。
 */
export function buildWorldgenOverride(
  preset: ShardWorldgenPreset,
  overrides: Record<string, string> = {},
): string {
  return [
    'return {',
    '  override_enabled = true,',
    '  preset = "' + preset + '",',
    buildOverridesBlock(overrides),
    '}',
    '',
  ].join('\n')
}

/**
 * 这两个键的合法取值由 DST 按世界位置解析（scripts/map/locations.lua）：
 * 洞穴是 task_set="cave_default"、start_location="caves"，地上是 "default"/"default"。
 * 洞穴配置里写地上取值时，DST 会用地上任务集生成洞穴地图（月亮岛在无海洋的洞穴里
 * 生成失败，三块月亮祭坛石被判 IMPASSABLE 移除，随后 PANIC: missing required prefab）。
 */
export const SURFACE_ONLY_LOCATION_OVERRIDES: Record<string, readonly string[]> = {
  task_set: ['default', 'classic'],
  start_location: ['default', 'plus', 'darkness'],
}

/**
 * 洞穴预设下丢弃误写的地上取值；cave_default/caves 与 Mod 自定义值原样保留
 * （只删已知的地上取值，不猜其它取值属于哪个世界）。
 */
export function stripSurfaceOnlyCaveOverrides(
  preset: string | null,
  overrides: Record<string, string>,
  worldKind?: WorldKind,
): Record<string, string> {
  if (worldKind === 'surface') {
    return overrides
  }
  const isCaveContext = worldKind === 'caves'
    || (preset !== null && (CAVES_PRESETS as string[]).includes(preset))
  if (!isCaveContext) {
    return overrides
  }
  const kept = Object.entries(overrides)
    .filter(([key, value]) => !SURFACE_ONLY_LOCATION_OVERRIDES[key]?.includes(value))
  return kept.length === Object.keys(overrides).length ? overrides : Object.fromEntries(kept)
}

export function validateWorldgenPreset(shardId: ShardId, preset: string): string | null {
  if (!isValidWorldgenPreset(shardId, preset)) {
    if (shardId === 'master') {
      return `主世界 worldgen 预设无效，支持 ${MASTER_PRESETS.join('、')}`
    }
    return `洞穴 worldgen 预设无效，支持 ${CAVES_PRESETS.join('、')}`
  }
  return null
}

export { CAVES_PRESETS, MASTER_PRESETS }
