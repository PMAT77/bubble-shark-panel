import type { ModItemDto, SteamModListQueryResultItem } from '@/api/modules/mod'
import { resolveMarketRowStatus } from './modDisplayHelpers'

export type ModBatchAction = 'subscribe' | 'unsubscribe' | 'enable' | 'disable'
export type ModInstalledBatchAction = Exclude<ModBatchAction, 'subscribe'>

export interface ModBatchContext {
  permissions: { install: boolean, toggle: boolean }
  isPendingWorkshop: (workshopId: string) => boolean
  busyIds?: ReadonlySet<string>
}

export interface ModBatchRunResult {
  succeeded: string[]
  failed: string[]
  stopped: boolean
}

export interface ModBatchOutcome {
  action: ModBatchAction
  succeeded: number
  failed: number
  skipped: number
}

export function batchActionLabel(action: ModBatchAction): string {
  return { subscribe: '批量订阅', unsubscribe: '批量取消订阅', enable: '批量启用', disable: '批量停用' }[action]
}

/** 当前工坊页条目能否直接发起订阅，不等同于工坊返回的订阅状态。 */
export function isMarketSubscriptionEligible(row: SteamModListQueryResultItem, context: ModBatchContext): boolean {
  return context.permissions.install
    && !row.blacklisted
    && !row.subscribed
    && !row.installed
    && !row.pendingDownload
    && !context.isPendingWorkshop(row.workshopId)
    && resolveMarketRowStatus(row, context.isPendingWorkshop) === null
}

export function isInstalledBatchEligible(action: ModInstalledBatchAction, mod: ModItemDto, context: ModBatchContext): boolean {
  if (context.busyIds?.has(mod.workshopId) || context.isPendingWorkshop(mod.workshopId)) {
    return false
  }
  if (action === 'unsubscribe') {
    return context.permissions.install && (mod.installStatus === 'ready' || mod.installStatus === 'failed')
  }
  if (!context.permissions.toggle || mod.installStatus !== 'ready' || mod.blacklisted) {
    return false
  }
  return action === 'enable' ? !mod.enabled : mod.enabled
}

/** 仅保留当前仍适用且仍存在的选择，顺序沿用选择顺序。 */
export function selectInstalledBatchTargets(
  action: ModInstalledBatchAction,
  mods: ModItemDto[],
  selectedIds: ReadonlyArray<string | number>,
  context: ModBatchContext,
): string[] {
  const byId = new Map(mods.map(mod => [mod.workshopId, mod]))
  return selectedIds
    .map(key => byId.get(String(key)))
    .filter((mod): mod is ModItemDto => Boolean(mod && isInstalledBatchEligible(action, mod, context)))
    .map(mod => mod.workshopId)
}

export function selectMarketSubscriptionTargets(
  rows: SteamModListQueryResultItem[],
  selectedIds: ReadonlyArray<string | number>,
  context: ModBatchContext,
): string[] {
  const byId = new Map(rows.map(row => [row.workshopId, row]))
  return selectedIds
    .map(key => byId.get(String(key)))
    .filter((row): row is SteamModListQueryResultItem => Boolean(row && isMarketSubscriptionEligible(row, context)))
    .map(row => row.workshopId)
}

export function formatModBatchOutcome(outcome: ModBatchOutcome): string {
  const done = outcome.action === 'subscribe' ? `已提交 ${outcome.succeeded} 个` : `已处理 ${outcome.succeeded} 个`
  const parts = [done]
  if (outcome.failed > 0) parts.push(`${outcome.failed} 个失败`)
  if (outcome.skipped > 0) parts.push(`跳过 ${outcome.skipped} 个不适用项`)
  const restart = outcome.action === 'enable' || outcome.action === 'disable' ? '；重启实例后生效' : ''
  return `${parts.join('，')}${restart}`
}

/**
 * 顺序执行现有单条动作。单项失败不阻断后续项；作用域变化后不再提交下一项，
 * 并丢弃迟到的响应。
 */
export async function runModBatch(
  ids: string[],
  perform: (workshopId: string) => Promise<void>,
  options: { isCurrent: () => boolean, onProgress?: (processed: number, total: number) => void },
): Promise<ModBatchRunResult> {
  const result: ModBatchRunResult = { succeeded: [], failed: [], stopped: false }
  for (const [index, workshopId] of ids.entries()) {
    if (!options.isCurrent()) {
      result.stopped = true
      break
    }
    try {
      await perform(workshopId)
      if (!options.isCurrent()) {
        result.stopped = true
        break
      }
      result.succeeded.push(workshopId)
    }
    catch {
      if (!options.isCurrent()) {
        result.stopped = true
        break
      }
      result.failed.push(workshopId)
    }
    options.onProgress?.(index + 1, ids.length)
  }
  return result
}
