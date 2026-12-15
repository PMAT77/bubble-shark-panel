import { readModDependencies, readModDependencyMap } from '../../infra/game-adapter/dst/mod-service'
import type { DbInstanceMod } from '../../shared/db/index'
import { MISSING_MOD_CONTENT_ERROR } from './mod-readiness-service'
import type { InstanceQueueState, ModDownloadQueueItem } from './mod-download-state'
import { modDownloadRuntime, uniqueOrderedIds } from './mod-download-state'

export interface BackfillPlan {
  eligibleIds: string[]
  /** 可以进入队列的 workshopId（依赖在前） */
  order: string[]
  /** 有 pending 但都在退避等待时的最早到期时间 */
  nextAvailableAt: string | null
  warnings: string[]
}

export interface SelectedBatch {
  items: ModDownloadQueueItem[]
  force: boolean
  /** 取走本批后仍在队列里的 id */
  restIds: string[]
  nextAvailableAt: string | null
  warnings: string[]
}

export function uniqueWarnings(warnings: string[]): string[] {
  return [...new Set(warnings)].slice(0, 5)
}

export function mergeQueueItems(
  current: ModDownloadQueueItem[],
  incoming: ModDownloadQueueItem[],
): ModDownloadQueueItem[] {
  const merged = [...current]
  const seen = new Set(merged.map(item => item.workshopId))
  for (const item of incoming) {
    if (seen.has(item.workshopId)) {
      continue
    }
    seen.add(item.workshopId)
    merged.push(item)
  }
  return merged
}

/**
 * 补齐项（pending）的选批计划。
 * - 只处理启用中的 Mod 或显式意图项；
 * - 依赖排在依赖者之前，依赖仍在退避时依赖者一并推迟。
 */
export async function buildBackfillPlan(input: {
  instanceId: string
  installPath: string
  mods: DbInstanceMod[]
  now: number
  persistDependencies?: boolean
  rootIds?: ReadonlySet<string>
}): Promise<BackfillPlan> {
  const { instanceId, installPath, mods, now } = input
  const dependencyMap = readModDependencyMap(installPath)
  const blacklistMap = await modDownloadRuntime.getGlobalModBlacklistMap()
  const byId = new Map(mods.map(mod => [mod.workshopId, mod]))
  const warnings: string[] = []
  const included = new Set<string>()
  const seeds: DbInstanceMod[] = []
  const dependencyCache = new Map<string, string[]>()
  const resolveDependencies = (workshopId: string): string[] => {
    const cached = dependencyCache.get(workshopId)
    if (cached) {
      return cached
    }
    const resolved = readModDependencies(installPath, workshopId, dependencyMap)
    dependencyCache.set(workshopId, resolved)
    return resolved
  }

  for (const mod of mods) {
    if ((input.rootIds ? !input.rootIds.has(mod.workshopId) : (!mod.enabled && !mod.downloadIntent)) || included.has(mod.workshopId)) {
      continue
    }
    if (blacklistMap.has(mod.workshopId)) {
      warnings.push(`Mod ${mod.workshopId} 已被全局禁用，已跳过下载`)
      continue
    }
    included.add(mod.workshopId)
    seeds.push(mod)
  }

  const queue = seeds.map(mod => mod.workshopId)
  let appendedCount = 0
  while (queue.length > 0) {
    const current = queue.shift() as string
    for (const dependencyId of resolveDependencies(current)) {
      if (included.has(dependencyId)) {
        continue
      }
      if (blacklistMap.has(dependencyId)) {
        warnings.push(`Mod ${current} 的依赖 ${dependencyId} 已被全局禁用，已跳过自动补全`)
        continue
      }
      const dependencyMod = byId.get(dependencyId)
      if (!dependencyMod) {
        appendedCount += 1
        if (input.persistDependencies) {
          await modDownloadRuntime.upsertInstanceMod({
            instanceId,
            workshopId: dependencyId,
            name: `workshop-${dependencyId}`,
            enabled: true,
            loadOrder: mods.length + appendedCount,
            installStatus: 'pending',
            installError: MISSING_MOD_CONTENT_ERROR,
            retryCount: 0,
            nextRetryAt: null,
          })
        }
      }
      else if (!dependencyMod.enabled) {
        warnings.push(`Mod ${current} 的依赖 ${dependencyId} 处于禁用状态，游戏可能无法加载该 Mod`)
      }
      included.add(dependencyId)
      queue.push(dependencyId)
    }
  }

  if (included.size === 0) {
    return { eligibleIds: [], order: [], nextAvailableAt: null, warnings: uniqueWarnings(warnings) }
  }

  const availableAt = (workshopId: string): number | null => {
    const raw = byId.get(workshopId)?.nextRetryAt
    if (!raw) {
      return null
    }
    const at = Date.parse(raw)
    return Number.isFinite(at) ? at : null
  }
  const isAvailable = (workshopId: string): boolean => {
    const at = availableAt(workshopId)
    return at === null || at <= now
  }

  let earliestRetryAt: number | null = null
  for (const workshopId of included) {
    const at = availableAt(workshopId)
    if (at === null || at <= now) {
      continue
    }
    earliestRetryAt = earliestRetryAt === null ? at : Math.min(earliestRetryAt, at)
  }

  const ordered: string[] = []
  const visiting = new Set<string>()
  const done = new Set<string>()
  const deferred = new Set<string>()
  const visit = (workshopId: string): void => {
    if (visiting.has(workshopId)) {
      warnings.push('检测到 Mod 循环依赖，将分别下载各项；请检查依赖配置')
      return
    }
    if (done.has(workshopId)) {
      return
    }
    visiting.add(workshopId)
    let blocked = !isAvailable(workshopId)
    for (const dependencyId of resolveDependencies(workshopId)) {
      if (!included.has(dependencyId)) {
        continue
      }
      visit(dependencyId)
      if (deferred.has(dependencyId)) {
        blocked = true
      }
    }
    visiting.delete(workshopId)
    done.add(workshopId)
    if (blocked) {
      deferred.add(workshopId)
      return
    }
    const mod = byId.get(workshopId)
    if (!mod || mod.installStatus === 'pending') ordered.push(workshopId)
  }

  const sortedSeeds = [...seeds].sort(
    (a, b) => Number(Boolean(b.downloadIntent)) - Number(Boolean(a.downloadIntent)) || a.loadOrder - b.loadOrder || a.createdAt.localeCompare(b.createdAt),
  )
  for (const seed of sortedSeeds) {
    visit(seed.workshopId)
  }
  for (const workshopId of included) {
    visit(workshopId)
  }

  return {
    eligibleIds: [...included].filter(id => byId.get(id)?.installStatus !== 'ready'),
    order: ordered,
    nextAvailableAt: earliestRetryAt === null ? null : new Date(earliestRetryAt).toISOString(),
    warnings: uniqueWarnings(warnings),
  }
}

/** 插队项（用户显式动作）优先：同步取出并立刻登记为当前批次。 */
export function takeHeadBatch(state: InstanceQueueState): SelectedBatch | null {
  if (state.head.length === 0) {
    return null
  }
  const force = state.head[0].force
  const boundary = state.head.findIndex(item => item.force !== force)
  const items = state.head.slice(0, boundary < 0 ? state.head.length : boundary).slice(0, state.batchSize)
  const consumed = new Set(items)
  state.head = state.head.filter(item => !consumed.has(item))
  state.active = items
  return {
    items,
    force,
    restIds: uniqueOrderedIds([
      ...state.head.map(item => item.workshopId),
      ...state.waitingIds,
    ]),
    nextAvailableAt: null,
    warnings: state.warnings,
  }
}

/** 补齐项：由队列统一选批（可能为缺失依赖补一条待下载记录，所以是异步的） */
export async function planBackfillBatch(
  state: InstanceQueueState,
  mods: DbInstanceMod[],
): Promise<SelectedBatch> {
  const plan = await buildBackfillPlan({
    instanceId: state.instanceId,
    installPath: state.installPath,
    mods,
    now: Date.now(),
    persistDependencies: true,
    rootIds: state.includeBackfill ? undefined : state.requestedIds,
  })
  state.eligibleIds = plan.eligibleIds
  const first = plan.order[0]
  const force = mods.find(mod => mod.workshopId === first)?.downloadIntent === 'update'
  const ids = plan.order
    .filter(id => (mods.find(mod => mod.workshopId === id)?.downloadIntent === 'update') === force)
    .slice(0, state.batchSize)
  return {
    items: ids.map(workshopId => ({
      workshopId,
      force,
      source: mods.find(mod => mod.workshopId === workshopId)?.downloadIntent ? 'user' as const : 'backfill' as const,
    })),
    force,
    restIds: plan.order.filter(id => !ids.includes(id)),
    nextAvailableAt: plan.nextAvailableAt,
    warnings: plan.warnings,
  }
}

export function recalcQueueTotal(state: InstanceQueueState, mods: DbInstanceMod[]): void {
  const waiting = new Set(state.head.map(item => item.workshopId))
  for (const id of state.eligibleIds) {
    if (!mods.some(mod => mod.workshopId === id)) waiting.add(id)
  }
  for (const mod of mods) {
    if (mod.installStatus === 'pending' && (state.eligibleIds.includes(mod.workshopId) || (state.includeBackfill && (mod.enabled || mod.downloadIntent)))) {
      waiting.add(mod.workshopId)
    }
  }
  state.total = waiting.size + state.success + state.failed
}
