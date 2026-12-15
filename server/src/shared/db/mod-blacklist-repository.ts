import { desc, eq, inArray } from 'drizzle-orm'
import { ensureDb, nowIso } from './connection'
import { globalModBlacklist, instanceMods } from './schema/index'
import type { DbGlobalModBlacklistEntry, DbInstanceMod } from './types'
import { listInstanceMods } from './instance-repository'

function mapBlacklistRow(row: {
  workshopId: string
  modName: string | null
  reason: string
  createdBy: string
  createdAt: string
  updatedAt: string
}): DbGlobalModBlacklistEntry {
  return {
    workshopId: row.workshopId,
    modName: row.modName?.trim() || null,
    reason: row.reason,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export async function listGlobalModBlacklist(): Promise<DbGlobalModBlacklistEntry[]> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select({
      workshopId: globalModBlacklist.workshopId,
      modName: globalModBlacklist.modName,
      reason: globalModBlacklist.reason,
      createdBy: globalModBlacklist.createdBy,
      createdAt: globalModBlacklist.createdAt,
      updatedAt: globalModBlacklist.updatedAt,
    })
    .from(globalModBlacklist)
    .orderBy(desc(globalModBlacklist.createdAt), desc(globalModBlacklist.workshopId))
  return rows.map(mapBlacklistRow)
}

export async function getGlobalModBlacklistByWorkshopId(workshopId: string): Promise<DbGlobalModBlacklistEntry | undefined> {
  const trimmed = workshopId.trim()
  if (!trimmed) {
    return undefined
  }
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select({
      workshopId: globalModBlacklist.workshopId,
      modName: globalModBlacklist.modName,
      reason: globalModBlacklist.reason,
      createdBy: globalModBlacklist.createdBy,
      createdAt: globalModBlacklist.createdAt,
      updatedAt: globalModBlacklist.updatedAt,
    })
    .from(globalModBlacklist)
    .where(eq(globalModBlacklist.workshopId, trimmed))
    .limit(1)
  return rows[0] ? mapBlacklistRow(rows[0]) : undefined
}

export async function getGlobalModBlacklistMap(workshopIds?: string[]): Promise<Map<string, DbGlobalModBlacklistEntry>> {
  const normalizedIds = workshopIds
    ? [...new Set(workshopIds.map(id => id.trim()).filter(Boolean))]
    : undefined
  if (normalizedIds && normalizedIds.length === 0) {
    return new Map()
  }
  const { drizzleDb } = ensureDb()
  const baseQuery = drizzleDb
    .select({
      workshopId: globalModBlacklist.workshopId,
      modName: globalModBlacklist.modName,
      reason: globalModBlacklist.reason,
      createdBy: globalModBlacklist.createdBy,
      createdAt: globalModBlacklist.createdAt,
      updatedAt: globalModBlacklist.updatedAt,
    })
    .from(globalModBlacklist)
  const rows = normalizedIds
    ? await baseQuery.where(inArray(globalModBlacklist.workshopId, normalizedIds))
    : await baseQuery
  return new Map(rows.map(row => [row.workshopId, mapBlacklistRow(row)]))
}

export async function upsertGlobalModBlacklistEntry(input: {
  workshopId: string
  modName?: string | null
  reason?: string
  createdBy?: string
}): Promise<DbGlobalModBlacklistEntry> {
  const { drizzleDb } = ensureDb()
  const workshopId = input.workshopId.trim()
  const existing = await getGlobalModBlacklistByWorkshopId(workshopId)
  const now = nowIso()
  const modName = input.modName !== undefined
    ? (input.modName?.trim() || null)
    : (existing?.modName ?? null)
  const reason = input.reason !== undefined ? input.reason.trim() : (existing?.reason ?? '')
  const createdBy = existing?.createdBy || input.createdBy?.trim() || ''

  if (existing) {
    await drizzleDb
      .update(globalModBlacklist)
      .set({
        modName,
        reason,
        updatedAt: now,
      })
      .where(eq(globalModBlacklist.workshopId, workshopId))
    return {
      workshopId,
      modName,
      reason,
      createdBy,
      createdAt: existing.createdAt,
      updatedAt: now,
    }
  }

  await drizzleDb.insert(globalModBlacklist).values({
    workshopId,
    modName,
    reason,
    createdBy,
    createdAt: now,
    updatedAt: now,
  })
  return {
    workshopId,
    modName,
    reason,
    createdBy,
    createdAt: now,
    updatedAt: now,
  }
}

export async function updateGlobalModBlacklistEntry(
  workshopId: string,
  patch: { modName?: string | null, reason?: string },
): Promise<DbGlobalModBlacklistEntry | undefined> {
  const { drizzleDb } = ensureDb()
  const existing = await getGlobalModBlacklistByWorkshopId(workshopId)
  if (!existing) {
    return undefined
  }
  const now = nowIso()
  const nextName = patch.modName !== undefined ? (patch.modName?.trim() || null) : existing.modName
  const nextReason = patch.reason !== undefined ? patch.reason.trim() : existing.reason
  await drizzleDb
    .update(globalModBlacklist)
    .set({
      modName: nextName,
      reason: nextReason,
      updatedAt: now,
    })
    .where(eq(globalModBlacklist.workshopId, existing.workshopId))
  return {
    ...existing,
    modName: nextName,
    reason: nextReason,
    updatedAt: now,
  }
}

export async function deleteGlobalModBlacklistEntry(workshopId: string): Promise<boolean> {
  const { drizzleDb } = ensureDb()
  const existing = await getGlobalModBlacklistByWorkshopId(workshopId)
  if (!existing) {
    return false
  }
  await drizzleDb
    .delete(globalModBlacklist)
    .where(eq(globalModBlacklist.workshopId, existing.workshopId))
  return true
}

/** 按工坊 ID 查找跨所有实例的安装记录，用于拉黑时联动停用和名称兜底 */
export async function listInstanceModsByWorkshopId(workshopId: string): Promise<DbInstanceMod[]> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select({ instanceId: instanceMods.instanceId })
    .from(instanceMods)
    .where(eq(instanceMods.workshopId, workshopId.trim()))
  const instanceIds = [...new Set(rows.map(row => row.instanceId))]
  const matched: DbInstanceMod[] = []
  for (const instanceId of instanceIds) {
    const mods = await listInstanceMods(instanceId)
    const target = mods.find(mod => mod.workshopId === workshopId.trim())
    if (target) {
      matched.push(target)
    }
  }
  return matched
}
