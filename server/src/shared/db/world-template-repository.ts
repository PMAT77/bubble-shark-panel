import { randomUUID } from 'node:crypto'
import { and, desc, eq, sql } from 'drizzle-orm'
import type { WorldKind } from '../../../../shared/contracts/world'
import { ensureDb, nowIso } from './connection'
import { worldTemplates } from './schema/index'

export interface DbWorldTemplate {
  id: string
  name: string
  description: string
  worldKind: WorldKind
  worldgenPreset: string
  ruleOverridesJson: string
  worldgenOverridesJson: string
  createdBy: string
  createdAt: string
  updatedAt: string
}

export interface SaveDbWorldTemplateInput {
  name: string
  description: string
  worldKind: WorldKind
  worldgenPreset: string
  ruleOverridesJson: string
  worldgenOverridesJson: string
  createdBy: string
}

function normalizeRow(row: typeof worldTemplates.$inferSelect): DbWorldTemplate {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    worldKind: row.worldKind === 'caves' ? 'caves' : 'surface',
    worldgenPreset: row.worldgenPreset,
    ruleOverridesJson: row.ruleOverridesJson,
    worldgenOverridesJson: row.worldgenOverridesJson,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export async function listCustomWorldTemplates(worldKind?: WorldKind): Promise<DbWorldTemplate[]> {
  const { drizzleDb } = ensureDb()
  const baseQuery = drizzleDb.select().from(worldTemplates)
  const rows = worldKind
    ? await baseQuery.where(eq(worldTemplates.worldKind, worldKind)).orderBy(desc(worldTemplates.updatedAt))
    : await baseQuery.orderBy(desc(worldTemplates.updatedAt))
  return rows.map(normalizeRow)
}

export async function getCustomWorldTemplateById(id: string): Promise<DbWorldTemplate | undefined> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select()
    .from(worldTemplates)
    .where(eq(worldTemplates.id, id))
    .limit(1)
  return rows[0] ? normalizeRow(rows[0]) : undefined
}

export async function findCustomWorldTemplateByName(
  worldKind: WorldKind,
  name: string,
): Promise<DbWorldTemplate | undefined> {
  const { drizzleDb } = ensureDb()
  const normalized = name.trim().toLowerCase()
  const rows = await drizzleDb
    .select()
    .from(worldTemplates)
    .where(and(
      eq(worldTemplates.worldKind, worldKind),
      sql`lower(trim(${worldTemplates.name})) = ${normalized}`,
    ))
    .limit(1)
  return rows[0] ? normalizeRow(rows[0]) : undefined
}

export async function countCustomWorldTemplates(): Promise<number> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select({ count: sql<number>`count(*)` })
    .from(worldTemplates)
  return Number(rows[0]?.count ?? 0)
}

export async function insertCustomWorldTemplate(input: SaveDbWorldTemplateInput): Promise<DbWorldTemplate> {
  const { drizzleDb } = ensureDb()
  const id = randomUUID()
  const now = nowIso()
  await drizzleDb.insert(worldTemplates).values({
    id,
    name: input.name.trim(),
    description: input.description.trim(),
    worldKind: input.worldKind,
    worldgenPreset: input.worldgenPreset,
    ruleOverridesJson: input.ruleOverridesJson,
    worldgenOverridesJson: input.worldgenOverridesJson,
    createdBy: input.createdBy,
    createdAt: now,
    updatedAt: now,
  })
  const created = await getCustomWorldTemplateById(id)
  if (!created) {
    throw new Error('创建世界预设模板失败')
  }
  return created
}

export async function updateCustomWorldTemplateRecord(
  id: string,
  input: Omit<SaveDbWorldTemplateInput, 'createdBy'>,
): Promise<DbWorldTemplate | undefined> {
  const { drizzleDb } = ensureDb()
  const now = nowIso()
  await drizzleDb
    .update(worldTemplates)
    .set({
      name: input.name.trim(),
      description: input.description.trim(),
      worldKind: input.worldKind,
      worldgenPreset: input.worldgenPreset,
      ruleOverridesJson: input.ruleOverridesJson,
      worldgenOverridesJson: input.worldgenOverridesJson,
      updatedAt: now,
    })
    .where(eq(worldTemplates.id, id))
  return getCustomWorldTemplateById(id)
}

export async function deleteCustomWorldTemplateRecord(id: string): Promise<boolean> {
  const { drizzleDb } = ensureDb()
  const existing = await getCustomWorldTemplateById(id)
  if (!existing) {
    return false
  }
  await drizzleDb.delete(worldTemplates).where(eq(worldTemplates.id, id))
  return true
}
