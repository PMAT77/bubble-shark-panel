import { randomUUID } from 'node:crypto'
import { and, desc, eq } from 'drizzle-orm'
import { ensureDb, nowIso } from './connection'
import { instanceModVersions } from './schema/index'

export interface DbInstanceModVersion {
  id: string
  instanceId: string
  workshopId: string
  contentSha256: string
  modVersion: string | null
  workshopUpdatedAt: string | null
  sizeBytes: number
  archivePath: string
  lastGoodBootAt: string | null
  createdAt: string
}

function mapRow(row: typeof instanceModVersions.$inferSelect): DbInstanceModVersion {
  return {
    id: row.id,
    instanceId: row.instanceId,
    workshopId: row.workshopId,
    contentSha256: row.contentSha256,
    modVersion: row.modVersion ?? null,
    workshopUpdatedAt: row.workshopUpdatedAt ?? null,
    sizeBytes: Number(row.sizeBytes ?? 0),
    archivePath: row.archivePath,
    lastGoodBootAt: row.lastGoodBootAt ?? null,
    createdAt: row.createdAt,
  }
}

export async function listInstanceModVersions(
  instanceId: string,
  workshopId?: string,
): Promise<DbInstanceModVersion[]> {
  const { drizzleDb } = ensureDb()
  const condition = workshopId
    ? and(eq(instanceModVersions.instanceId, instanceId), eq(instanceModVersions.workshopId, workshopId))
    : eq(instanceModVersions.instanceId, instanceId)
  const rows = await drizzleDb
    .select()
    .from(instanceModVersions)
    .where(condition)
    .orderBy(desc(instanceModVersions.createdAt))
  return rows.map(mapRow)
}

export async function getInstanceModVersionById(
  instanceId: string,
  workshopId: string,
  versionId: string,
): Promise<DbInstanceModVersion | undefined> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select()
    .from(instanceModVersions)
    .where(and(
      eq(instanceModVersions.id, versionId),
      eq(instanceModVersions.instanceId, instanceId),
      eq(instanceModVersions.workshopId, workshopId),
    ))
    .limit(1)
  return rows[0] ? mapRow(rows[0]) : undefined
}

export async function findInstanceModVersionBySha256(
  instanceId: string,
  workshopId: string,
  contentSha256: string,
): Promise<DbInstanceModVersion | undefined> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select()
    .from(instanceModVersions)
    .where(and(
      eq(instanceModVersions.instanceId, instanceId),
      eq(instanceModVersions.workshopId, workshopId),
      eq(instanceModVersions.contentSha256, contentSha256),
    ))
    .orderBy(desc(instanceModVersions.createdAt))
    .limit(1)
  return rows[0] ? mapRow(rows[0]) : undefined
}

export async function createInstanceModVersion(input: {
  id?: string
  instanceId: string
  workshopId: string
  contentSha256: string
  modVersion?: string | null
  workshopUpdatedAt?: string | null
  sizeBytes: number
  archivePath: string
  lastGoodBootAt?: string | null
  createdAt?: string
}): Promise<DbInstanceModVersion> {
  const { drizzleDb } = ensureDb()
  const id = input.id?.trim() || `mv_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const createdAt = input.createdAt ?? nowIso()
  await drizzleDb.insert(instanceModVersions).values({
    id,
    instanceId: input.instanceId,
    workshopId: input.workshopId,
    contentSha256: input.contentSha256,
    modVersion: input.modVersion?.trim() || null,
    workshopUpdatedAt: input.workshopUpdatedAt?.trim() || null,
    sizeBytes: Math.max(0, Math.trunc(input.sizeBytes)),
    archivePath: input.archivePath,
    lastGoodBootAt: input.lastGoodBootAt ?? null,
    createdAt,
  })
  return {
    id,
    instanceId: input.instanceId,
    workshopId: input.workshopId,
    contentSha256: input.contentSha256,
    modVersion: input.modVersion?.trim() || null,
    workshopUpdatedAt: input.workshopUpdatedAt?.trim() || null,
    sizeBytes: Math.max(0, Math.trunc(input.sizeBytes)),
    archivePath: input.archivePath,
    lastGoodBootAt: input.lastGoodBootAt ?? null,
    createdAt,
  }
}

export async function markInstanceModVersionGoodBoot(
  versionId: string,
  goodBootAt: string = nowIso(),
): Promise<void> {
  const { drizzleDb } = ensureDb()
  await drizzleDb
    .update(instanceModVersions)
    .set({ lastGoodBootAt: goodBootAt })
    .where(eq(instanceModVersions.id, versionId))
}

export async function deleteInstanceModVersionById(versionId: string): Promise<void> {
  const { drizzleDb } = ensureDb()
  await drizzleDb
    .delete(instanceModVersions)
    .where(eq(instanceModVersions.id, versionId))
}

export async function deleteInstanceModVersionsByInstanceId(instanceId: string): Promise<void> {
  const { drizzleDb } = ensureDb()
  await drizzleDb
    .delete(instanceModVersions)
    .where(eq(instanceModVersions.instanceId, instanceId))
}
