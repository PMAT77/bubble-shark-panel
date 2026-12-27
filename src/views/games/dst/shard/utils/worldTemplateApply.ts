import type { ShardId } from '@/api/modules/shard'
import type { ClusterGameMode } from '../../../../../../shared/contracts/cluster'
import { getWorldRuleOptionsForShard } from '../constants/dstWorldAssets'
import {
  buildWorldConfigRows,
  resolveRowLevelProfile,
  type DstWorldConfigTab,
} from '../constants/dstWorldRuleCatalog'
import { defaultLevelValue, normalizeLevelValue } from '../constants/dstWorldRuleLevels'

/**
 * 从当前表单草稿中提取“相对目录默认档位有差异”的覆盖项，供「存为模板」使用。
 */
export function extractCustomizedOverrides(
  shard: ShardId,
  tab: DstWorldConfigTab,
  local: Record<string, string>,
): Record<string, string> {
  const rows = buildWorldConfigRows(shard, tab, getWorldRuleOptionsForShard(shard))
  const result: Record<string, string> = {}
  for (const row of rows) {
    if (row.readOnly) {
      continue
    }
    const raw = local[row.overrideKey]
    if (!raw) {
      continue
    }
    const profile = resolveRowLevelProfile(row)
    const normalized = normalizeLevelValue(profile.levels, raw)
    const defaultVal = defaultLevelValue(profile.levels)
    if (normalized !== defaultVal) {
      result[row.overrideKey] = normalized
    }
  }
  return result
}

/**
 * 将模板中的覆盖项应用到当前草稿：
 * - 模板显式声明的键写入模板值；
 * - 原草稿 / 已保存基线中存在、但新模板未声明的键显式还原为目录默认档位，
 *   确保差异提交逻辑会把被重置回默认的旧覆盖项下发到服务端。
 */
export function buildAppliedOverrides(
  shard: ShardId,
  tab: DstWorldConfigTab,
  templateOverrides: Record<string, string>,
  previousLocal: Record<string, string>,
  persistedBaseline?: Record<string, string> | null,
): Record<string, string> {
  const rows = buildWorldConfigRows(shard, tab, getWorldRuleOptionsForShard(shard))
  const next: Record<string, string> = {}
  for (const row of rows) {
    if (row.readOnly) {
      continue
    }
    const profile = resolveRowLevelProfile(row)
    const key = row.overrideKey
    if (templateOverrides[key] !== undefined) {
      next[key] = normalizeLevelValue(profile.levels, templateOverrides[key])
      continue
    }
    if (previousLocal[key] !== undefined || persistedBaseline?.[key] !== undefined) {
      next[key] = defaultLevelValue(profile.levels)
    }
  }
  return next
}

export function gameModeLabelZh(mode: ClusterGameMode | null | undefined): string {
  switch (mode) {
    case 'survival':
      return '生存'
    case 'endless':
      return '无尽'
    case 'wilderness':
      return '荒野'
    case 'easy':
      return '轻松'
    case 'darkandwildernes':
      return '暗无天日'
    default:
      return ''
  }
}

export function worldgenPresetLabelZh(preset: string): string {
  switch (preset) {
    case 'SURVIVAL_TOGETHER':
      return '联机生存'
    case 'SURVIVAL_TOGETHER_CLASSIC':
      return '联机经典'
    case 'SURVIVAL_DEFAULT_PLUS':
      return '资源丰富'
    case 'COMPLETE_DARKNESS':
      return '永恒黑暗'
    case 'TERRARIA':
      return '泰拉瑞亚'
    case 'DST_CAVE':
      return '标准洞穴'
    case 'DST_CAVE_PLUS':
      return '资源丰富洞穴'
    case 'TERRARIA_CAVE':
      return '泰拉瑞亚洞穴'
    default:
      return preset
  }
}
