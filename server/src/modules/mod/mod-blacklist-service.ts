import fs from 'node:fs'
import type {
  GlobalModBlacklistAffectedInstanceDto,
  GlobalModBlacklistAddPayload,
  GlobalModBlacklistBatchAddPayload,
  GlobalModBlacklistBatchResult,
  GlobalModBlacklistEntryDto,
  GlobalModBlacklistMutationResult,
  GlobalModBlacklistUpdatePayload,
} from '../../../../shared/contracts/mod'
import { resolveInstanceInstallPath } from '../../infra/game-adapter/dst/cluster-service'
import {
  deleteGlobalModBlacklistEntry,
  getGameInstanceById,
  getGlobalModBlacklistByWorkshopId,
  getGlobalModBlacklistMap,
  listGlobalModBlacklist,
  listInstanceModsByWorkshopId,
  updateGlobalModBlacklistEntry,
  updateInstanceModByWorkshopId,
  upsertGlobalModBlacklistEntry,
  type DbGlobalModBlacklistEntry,
  type DbInstanceMod,
} from '../../shared/db/index'
import { syncInstanceModFilesFromDb } from './mod-file-sync-service'
import { normalizeWorkshopId } from './mod-view-helpers'

function toBlacklistDto(entry: DbGlobalModBlacklistEntry): GlobalModBlacklistEntryDto {
  return {
    workshopId: entry.workshopId,
    modName: entry.modName,
    reason: entry.reason,
    createdBy: entry.createdBy,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  }
}

export function formatModBlacklistError(
  entry: Pick<DbGlobalModBlacklistEntry, 'workshopId' | 'modName' | 'reason'>,
): string {
  const name = entry.modName?.trim()
  const label = name ? `${name} (${entry.workshopId})` : entry.workshopId
  const reason = entry.reason?.trim()
  return reason
    ? `Mod ${label} 已被全局禁用（原因：${reason}）`
    : `Mod ${label} 已被全局禁用`
}

export class ModBlacklistedError extends Error {
  readonly code = 'MOD_BLACKLISTED' as const
  readonly blacklistedWorkshopIds: string[]

  constructor(entries: Array<Pick<DbGlobalModBlacklistEntry, 'workshopId' | 'modName' | 'reason'>>) {
    super(entries[0] ? formatModBlacklistError(entries[0]) : '包含全局黑名单 Mod')
    this.name = 'ModBlacklistedError'
    this.blacklistedWorkshopIds = entries.map(item => item.workshopId)
  }
}

function isBlacklistTableUnavailableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : ''
  return (
    message.includes('SQLite database is not initialized')
    || message.includes('Database has not been initialized')
    || message.includes('no such table: global_mod_blacklist')
  )
}

/**
 * 容错读取全局黑名单映射。
 * 部分单元测试直接测试落盘同步逻辑而不初始化 SQLite，此时返回空映射。
 */
export async function getBlacklistLookupMapSafe(
  workshopIds?: string[],
): Promise<Map<string, DbGlobalModBlacklistEntry>> {
  try {
    return await getGlobalModBlacklistMap(workshopIds)
  }
  catch (error) {
    if (isBlacklistTableUnavailableError(error)) {
      return new Map()
    }
    throw error
  }
}

export async function findBlacklistedWorkshopEntries(
  workshopIds: string[],
): Promise<DbGlobalModBlacklistEntry[]> {
  const normalized = [...new Set(workshopIds.map(normalizeWorkshopId).filter(Boolean))]
  if (normalized.length === 0) {
    return []
  }
  const map = await getBlacklistLookupMapSafe(normalized)
  return normalized
    .map(id => map.get(id))
    .filter((entry): entry is DbGlobalModBlacklistEntry => Boolean(entry))
}

export async function listGlobalModBlacklistEntries(): Promise<GlobalModBlacklistEntryDto[]> {
  const rows = await listGlobalModBlacklist()
  return rows.map(toBlacklistDto)
}

export async function getBlacklistedWorkshopEntry(
  workshopId: string,
): Promise<DbGlobalModBlacklistEntry | undefined> {
  const normalized = normalizeWorkshopId(workshopId)
  if (!normalized) {
    return undefined
  }
  try {
    return await getGlobalModBlacklistByWorkshopId(normalized)
  }
  catch (error) {
    if (isBlacklistTableUnavailableError(error)) {
      return undefined
    }
    throw error
  }
}

async function resolveFallbackModName(workshopId: string): Promise<string | null> {
  const existingMods = await listInstanceModsByWorkshopId(workshopId)
  for (const mod of existingMods) {
    const candidate = mod.name?.trim()
    if (candidate && candidate !== `workshop-${workshopId}`) {
      return candidate
    }
  }
  return existingMods[0]?.name?.trim() || null
}

/**
 * 在不强停或重启运行中服务器的前提下，停用所有实例里命中的黑名单 Mod 并刷新配置落盘。
 */
export async function disableBlacklistedWorkshopAcrossInstances(
  workshopIds: string[],
): Promise<GlobalModBlacklistAffectedInstanceDto[]> {
  const normalized = [...new Set(workshopIds.map(normalizeWorkshopId).filter(Boolean))]
  if (normalized.length === 0) {
    return []
  }

  const modsByInstance = new Map<string, DbInstanceMod[]>()
  for (const workshopId of normalized) {
    const mods = await listInstanceModsByWorkshopId(workshopId)
    for (const mod of mods) {
      const bucket = modsByInstance.get(mod.instanceId) ?? []
      bucket.push(mod)
      modsByInstance.set(mod.instanceId, bucket)
    }
  }

  const affected: GlobalModBlacklistAffectedInstanceDto[] = []
  for (const [instanceId, mods] of modsByInstance) {
    const instance = await getGameInstanceById(instanceId)
    let wasEnabled = false
    let disabledAny = false

    for (const mod of mods) {
      if (mod.enabled) {
        wasEnabled = true
        const updated = await updateInstanceModByWorkshopId(instanceId, mod.workshopId, { enabled: false })
        if (updated && !updated.enabled) {
          disabledAny = true
        }
      }
    }

    const installPath = instance ? resolveInstanceInstallPath(instance) : ''
    const hasReadyFiles = mods.some(mod => mod.installStatus === 'ready')
    if (installPath && fs.existsSync(installPath) && (disabledAny || hasReadyFiles)) {
      await syncInstanceModFilesFromDb(instanceId, installPath)
    }

    affected.push({
      instanceId,
      instanceName: instance?.name ?? instanceId,
      running: instance?.status === 'running',
      wasEnabled,
      disabled: disabledAny,
    })
  }

  return affected
}

export async function addGlobalModBlacklistEntry(
  payload: GlobalModBlacklistAddPayload,
  createdBy: string,
): Promise<GlobalModBlacklistMutationResult> {
  const workshopId = normalizeWorkshopId(payload.workshopId)
  const modName = payload.modName?.trim() || await resolveFallbackModName(workshopId)
  const entry = await upsertGlobalModBlacklistEntry({
    workshopId,
    modName,
    reason: payload.reason ?? '',
    createdBy,
  })
  const affectedInstances = payload.disableExisting !== false
    ? await disableBlacklistedWorkshopAcrossInstances([workshopId])
    : []

  return {
    entry: toBlacklistDto(entry),
    affectedInstances,
  }
}

export async function batchAddGlobalModBlacklistEntries(
  payload: GlobalModBlacklistBatchAddPayload,
  createdBy: string,
): Promise<GlobalModBlacklistBatchResult> {
  const deduped = new Map<string, {
    workshopId: string
    modName?: string
    reason: string
  }>()

  const defaultReason = (payload.reason ?? '').trim()
  for (const item of payload.entries) {
    const workshopId = normalizeWorkshopId(item.workshopId)
    if (!workshopId) {
      continue
    }
    const prev = deduped.get(workshopId)
    const itemName = item.modName?.trim() || prev?.modName
    const itemReason = item.reason?.trim() || defaultReason || prev?.reason || ''
    deduped.set(workshopId, {
      workshopId,
      modName: itemName,
      reason: itemReason,
    })
  }

  const savedEntries: GlobalModBlacklistEntryDto[] = []
  const targetIds: string[] = []
  for (const item of deduped.values()) {
    const modName = item.modName || await resolveFallbackModName(item.workshopId)
    const saved = await upsertGlobalModBlacklistEntry({
      workshopId: item.workshopId,
      modName,
      reason: item.reason,
      createdBy,
    })
    savedEntries.push(toBlacklistDto(saved))
    targetIds.push(item.workshopId)
  }

  const affectedInstances = payload.disableExisting !== false && targetIds.length > 0
    ? await disableBlacklistedWorkshopAcrossInstances(targetIds)
    : []

  return {
    entries: savedEntries,
    affectedInstances,
  }
}

export async function updateGlobalModBlacklistEntryReason(
  workshopId: string,
  payload: GlobalModBlacklistUpdatePayload,
): Promise<GlobalModBlacklistEntryDto | undefined> {
  const normalized = normalizeWorkshopId(workshopId)
  if (!normalized) {
    return undefined
  }
  const updated = await updateGlobalModBlacklistEntry(normalized, {
    modName: payload.modName,
    reason: payload.reason,
  })
  return updated ? toBlacklistDto(updated) : undefined
}

export async function removeGlobalModBlacklistEntry(workshopId: string): Promise<boolean> {
  const normalized = normalizeWorkshopId(workshopId)
  if (!normalized) {
    return false
  }
  return deleteGlobalModBlacklistEntry(normalized)
}
