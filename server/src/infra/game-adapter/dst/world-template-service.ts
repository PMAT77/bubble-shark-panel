import { WORLD_CONFIG_KEYS } from '../../../../../shared/constants/world-config-keys'
import {
  findOfficialWorldPreset,
  listOfficialWorldPresets,
  type OfficialWorldPresetDefinition,
} from '../../../../../shared/constants/world-presets'
import type { ShardWorldgenPreset } from '../../../../../shared/contracts/shard'
import type { WorldKind } from '../../../../../shared/contracts/world'
import {
  WORLD_TEMPLATE_MAX_CUSTOM,
  worldTemplateCreatePayloadSchema,
  worldTemplateImportPayloadSchema,
  worldTemplateParseLuaPayloadSchema,
  worldTemplateUpdatePayloadSchema,
  type WorldTemplateCreatePayload,
  type WorldTemplateDto,
  type WorldTemplateImportPayload,
  type WorldTemplateImportResult,
  type WorldTemplateListResponse,
  type WorldTemplateParseLuaResult,
  type WorldTemplateUpdatePayload,
} from '../../../../../shared/contracts/world-template'
import {
  countCustomWorldTemplates,
  deleteCustomWorldTemplateRecord,
  findCustomWorldTemplateByName,
  getCustomWorldTemplateById,
  insertCustomWorldTemplate,
  listCustomWorldTemplates,
  updateCustomWorldTemplateRecord,
  type DbWorldTemplate,
} from '../../../shared/db'
import { isLuaTable, KLEI_PLAINTEXT_HEADER, parseLuaValue, skipWhitespaceAndComments, type LuaTable, type LuaValue } from './lua-literal'
import { isValidOverrideKey, isValidOverrideValue } from './lua-overrides'
import { defaultWorldgenPreset, isValidWorldgenPreset, stripSurfaceOnlyCaveOverrides } from './worldgen-override'

function sortRecord(input: Readonly<Record<string, string>>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const key of Object.keys(input).sort()) {
    const value = input[key]
    if (value !== undefined) {
      result[key] = value
    }
  }
  return result
}

function parseStoredOverrides(raw: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    const result: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && isValidOverrideKey(key) && isValidOverrideValue(value)) {
        result[key] = value
      }
    }
    return sortRecord(result)
  }
  catch {
    return {}
  }
}

function toOfficialDto(preset: OfficialWorldPresetDefinition): WorldTemplateDto {
  const ruleOverrides = sortRecord(preset.ruleOverrides)
  const worldgenOverrides = sortRecord(preset.worldgenOverrides)
  return {
    id: preset.id,
    source: 'official',
    name: preset.name,
    description: preset.description,
    worldKind: preset.worldKind,
    worldgenPreset: preset.worldgenPreset,
    ruleOverrides,
    worldgenOverrides,
    recommendedGameMode: preset.recommendedGameMode,
    ruleCount: Object.keys(ruleOverrides).length,
    worldgenCount: Object.keys(worldgenOverrides).length,
    createdBy: null,
    createdAt: null,
    updatedAt: null,
  }
}

function toCustomDto(row: DbWorldTemplate): WorldTemplateDto {
  const shard = row.worldKind === 'surface' ? 'master' : 'caves'
  const preset: ShardWorldgenPreset = isValidWorldgenPreset(shard, row.worldgenPreset)
    ? row.worldgenPreset
    : defaultWorldgenPreset(shard)
  const ruleOverrides = parseStoredOverrides(row.ruleOverridesJson)
  const worldgenOverrides = parseStoredOverrides(row.worldgenOverridesJson)
  return {
    id: row.id,
    source: 'custom',
    name: row.name,
    description: row.description,
    worldKind: row.worldKind,
    worldgenPreset: preset,
    ruleOverrides,
    worldgenOverrides,
    recommendedGameMode: null,
    ruleCount: Object.keys(ruleOverrides).length,
    worldgenCount: Object.keys(worldgenOverrides).length,
    createdBy: row.createdBy || null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function sanitizeOverridesForKind(
  worldKind: WorldKind,
  preset: ShardWorldgenPreset,
  ruleOverrides: Record<string, string>,
  worldgenOverrides: Record<string, string>,
) {
  const cleanedRules = sortRecord(stripSurfaceOnlyCaveOverrides(preset, ruleOverrides, worldKind))
  const cleanedWorldgen = sortRecord(stripSurfaceOnlyCaveOverrides(preset, worldgenOverrides, worldKind))
  return {
    ruleOverrides: cleanedRules,
    worldgenOverrides: cleanedWorldgen,
  }
}

export async function listWorldTemplates(worldKind?: WorldKind): Promise<WorldTemplateListResponse> {
  const official = listOfficialWorldPresets(worldKind).map(toOfficialDto)
  const customRows = await listCustomWorldTemplates(worldKind)
  return {
    official,
    custom: customRows.map(toCustomDto),
  }
}

export async function findWorldTemplateById(templateId: string): Promise<WorldTemplateDto | undefined> {
  const official = findOfficialWorldPreset(templateId)
  if (official) {
    return toOfficialDto(official)
  }
  const row = await getCustomWorldTemplateById(templateId)
  return row ? toCustomDto(row) : undefined
}

export async function createWorldTemplate(
  rawInput: WorldTemplateCreatePayload,
  actor: string,
): Promise<WorldTemplateDto> {
  const input = worldTemplateCreatePayloadSchema.parse(rawInput)
  const total = await countCustomWorldTemplates()
  if (total >= WORLD_TEMPLATE_MAX_CUSTOM) {
    throw new Error(`自定义模板数量已达上限（${WORLD_TEMPLATE_MAX_CUSTOM} 条），请先清理不需要的模板`)
  }
  const duplicated = await findCustomWorldTemplateByName(input.worldKind, input.name)
  if (duplicated) {
    throw new Error(`同世界类型下已存在名为「${input.name}」的自定义模板`)
  }
  const cleaned = sanitizeOverridesForKind(
    input.worldKind,
    input.worldgenPreset,
    input.ruleOverrides,
    input.worldgenOverrides,
  )
  const created = await insertCustomWorldTemplate({
    name: input.name,
    description: input.description,
    worldKind: input.worldKind,
    worldgenPreset: input.worldgenPreset,
    ruleOverridesJson: JSON.stringify(cleaned.ruleOverrides),
    worldgenOverridesJson: JSON.stringify(cleaned.worldgenOverrides),
    createdBy: actor,
  })
  return toCustomDto(created)
}

export async function updateWorldTemplate(
  templateId: string,
  rawInput: WorldTemplateUpdatePayload,
): Promise<WorldTemplateDto> {
  if (findOfficialWorldPreset(templateId)) {
    throw new Error('官方内置预设不支持修改，可另存为自定义模板')
  }
  const existing = await getCustomWorldTemplateById(templateId)
  if (!existing) {
    throw new Error('未找到指定的自定义模板')
  }
  const input = worldTemplateUpdatePayloadSchema.parse(rawInput)
  const duplicated = await findCustomWorldTemplateByName(input.worldKind, input.name)
  if (duplicated && duplicated.id !== templateId) {
    throw new Error(`同世界类型下已存在名为「${input.name}」的自定义模板`)
  }
  const cleaned = sanitizeOverridesForKind(
    input.worldKind,
    input.worldgenPreset,
    input.ruleOverrides,
    input.worldgenOverrides,
  )
  const updated = await updateCustomWorldTemplateRecord(templateId, {
    name: input.name,
    description: input.description,
    worldKind: input.worldKind,
    worldgenPreset: input.worldgenPreset,
    ruleOverridesJson: JSON.stringify(cleaned.ruleOverrides),
    worldgenOverridesJson: JSON.stringify(cleaned.worldgenOverrides),
  })
  if (!updated) {
    throw new Error('更新自定义模板失败')
  }
  return toCustomDto(updated)
}

export async function deleteWorldTemplate(templateId: string): Promise<void> {
  if (findOfficialWorldPreset(templateId)) {
    throw new Error('官方内置预设不支持删除')
  }
  const deleted = await deleteCustomWorldTemplateRecord(templateId)
  if (!deleted) {
    throw new Error('未找到指定的自定义模板')
  }
}

async function resolveUniqueTemplateName(worldKind: WorldKind, baseName: string): Promise<string> {
  const trimmed = baseName.trim().slice(0, 64)
  if (!(await findCustomWorldTemplateByName(worldKind, trimmed))) {
    return trimmed
  }
  for (let suffix = 2; suffix <= 999; suffix += 1) {
    const tail = ` (${suffix})`
    const candidate = `${trimmed.slice(0, Math.max(1, 64 - tail.length))}${tail}`
    if (!(await findCustomWorldTemplateByName(worldKind, candidate))) {
      return candidate
    }
  }
  throw new Error(`无法为模板「${trimmed}」生成不冲突的名称`)
}

export async function importWorldTemplates(
  rawPayload: WorldTemplateImportPayload,
  actor: string,
): Promise<WorldTemplateImportResult> {
  const payload = worldTemplateImportPayloadSchema.parse(rawPayload)
  const imported: WorldTemplateDto[] = []
  const overwritten: WorldTemplateDto[] = []
  const skipped: WorldTemplateImportResult['skipped'] = []

  for (const item of payload.templates) {
    const existing = await findCustomWorldTemplateByName(item.worldKind, item.name)
    if (existing) {
      if (payload.conflictStrategy === 'skip') {
        skipped.push({ name: item.name, worldKind: item.worldKind, reason: '已存在同名自定义模板' })
        continue
      }
      if (payload.conflictStrategy === 'overwrite') {
        const updated = await updateWorldTemplate(existing.id, item)
        overwritten.push(updated)
        continue
      }
      const nextName = await resolveUniqueTemplateName(item.worldKind, item.name)
      const created = await createWorldTemplate({ ...item, name: nextName }, actor)
      imported.push(created)
      continue
    }
    const created = await createWorldTemplate(item, actor)
    imported.push(created)
  }

  return { imported, overwritten, skipped }
}

/**
 * 解析包含 return { ... } 或裸 { ... } 的纯字面量 Lua 表。
 * 绝不执行代码：仅接受字符串/数字/布尔/nil/嵌套表。
 */
function parseTopLevelLuaTable(rawContent: string): LuaTable {
  const normalized = rawContent.replace(/^\uFEFF/, '')
  const offset = normalized.startsWith(KLEI_PLAINTEXT_HEADER) ? KLEI_PLAINTEXT_HEADER.length : 0
  let cursor = skipWhitespaceAndComments(normalized, offset)
  if (/^return\b/.test(normalized.slice(cursor))) {
    cursor = skipWhitespaceAndComments(normalized, cursor + 6)
  }
  if (normalized[cursor] !== '{') {
    throw new Error('Lua 文件必须返回配置表（例如 return { ... }）')
  }
  const parsed = parseLuaValue(normalized, cursor)
  if (!isLuaTable(parsed.value)) {
    throw new Error('Lua 顶层内容不是有效的配置表')
  }
  let tail = skipWhitespaceAndComments(normalized, parsed.next)
  if (normalized[tail] === ';') {
    tail = skipWhitespaceAndComments(normalized, tail + 1)
  }
  if (tail !== normalized.length) {
    throw new Error('Lua 文件包含不支持的语句或表达式，为安全起见已拒绝解析')
  }
  return parsed.value
}

function getTableString(table: LuaTable, key: string): string | null {
  const value: LuaValue | undefined = table.entries.get(key)
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function detectWorldKindFromLua(
  topTable: LuaTable,
  rawOverrides: Record<string, string>,
): { detected: WorldKind | null, rawPreset: string | null } {
  const location = getTableString(topTable, 'location')?.toLowerCase() ?? null
  const presetCandidates = [
    getTableString(topTable, 'worldgen_preset'),
    getTableString(topTable, 'preset'),
    getTableString(topTable, 'worldgen_id'),
    getTableString(topTable, 'id'),
    getTableString(topTable, 'settings_preset'),
    getTableString(topTable, 'settings_id'),
  ].filter((value): value is string => Boolean(value))

  const rawPreset = presetCandidates[0] ?? null

  if (location === 'cave') {
    return { detected: 'caves', rawPreset }
  }
  if (location === 'forest') {
    return { detected: 'surface', rawPreset }
  }

  for (const candidate of presetCandidates) {
    if (candidate === 'DST_CAVE' || candidate === 'DST_CAVE_PLUS' || candidate === 'TERRARIA_CAVE') {
      return { detected: 'caves', rawPreset: candidate }
    }
    if (
      candidate === 'SURVIVAL_TOGETHER'
      || candidate === 'SURVIVAL_TOGETHER_CLASSIC'
      || candidate === 'SURVIVAL_DEFAULT_PLUS'
      || candidate === 'TERRARIA'
      || candidate === 'RELAXED'
      || candidate === 'ENDLESS'
      || candidate === 'WILDERNESS'
      || candidate === 'LIGHTS_OUT'
    ) {
      return { detected: 'surface', rawPreset: candidate }
    }
  }

  // 若未标明 location 与专属预设，按覆盖键交集得分辅助推断
  const surfaceKeys = new Set<string>([...WORLD_CONFIG_KEYS.surface.rules, ...WORLD_CONFIG_KEYS.surface.worldgen])
  const cavesKeys = new Set<string>([...WORLD_CONFIG_KEYS.caves.rules, ...WORLD_CONFIG_KEYS.caves.worldgen])
  let surfaceOnlyHits = 0
  let cavesOnlyHits = 0
  for (const key of Object.keys(rawOverrides)) {
    const inSurface = surfaceKeys.has(key)
    const inCaves = cavesKeys.has(key)
    if (inSurface && !inCaves) surfaceOnlyHits += 1
    else if (inCaves && !inSurface) cavesOnlyHits += 1
  }
  if (cavesOnlyHits > surfaceOnlyHits) {
    return { detected: 'caves', rawPreset }
  }
  if (surfaceOnlyHits > cavesOnlyHits) {
    return { detected: 'surface', rawPreset }
  }
  return { detected: null, rawPreset }
}

/** 把 DST 原生世界规则/生成预设名映射到面板支持的底层 worldgenPreset */
function mapDeclaredPresetToWorldgenPreset(
  worldKind: WorldKind,
  rawPreset: string | null,
  warnings: string[],
): ShardWorldgenPreset {
  const shard = worldKind === 'surface' ? 'master' : 'caves'
  if (!rawPreset) {
    warnings.push('文件中未识别到 preset，已回退为默认地图预设')
    return defaultWorldgenPreset(shard)
  }
  if (isValidWorldgenPreset(shard, rawPreset)) {
    return rawPreset
  }
  if (worldKind === 'surface') {
    if (rawPreset === 'RELAXED' || rawPreset === 'ENDLESS' || rawPreset === 'WILDERNESS') {
      return 'SURVIVAL_TOGETHER'
    }
    if (rawPreset === 'LIGHTS_OUT') {
      return 'COMPLETE_DARKNESS'
    }
  }
  warnings.push(`未识别预设「${rawPreset}」，已回退为默认地图预设`)
  return defaultWorldgenPreset(shard)
}

export function parseWorldTemplateLua(rawPayload: { content: string, worldKind?: WorldKind }): WorldTemplateParseLuaResult {
  const payload = worldTemplateParseLuaPayloadSchema.parse(rawPayload)
  let topTable: LuaTable
  try {
    topTable = parseTopLevelLuaTable(payload.content)
  }
  catch (error) {
    throw new Error(error instanceof Error ? error.message : 'Lua 文件格式无效，无法解析')
  }

  const warnings: string[] = []
  const ignoredKeys: string[] = []
  const rawOverrides: Record<string, string> = {}

  const overridesValue = topTable.entries.get('overrides')
  if (overridesValue !== undefined) {
    if (!isLuaTable(overridesValue)) {
      throw new Error('Lua 文件中的 overrides 字段不是有效的配置表')
    }
    for (const [key, value] of overridesValue.entries) {
      if (typeof key !== 'string') {
        continue
      }
      if (!isValidOverrideKey(key)) {
        ignoredKeys.push(key)
        continue
      }
      if (typeof value !== 'string' || !isValidOverrideValue(value)) {
        ignoredKeys.push(key)
        continue
      }
      rawOverrides[key] = value
    }
  }
  else {
    warnings.push('未找到 overrides 配置表，将仅导入预设标识')
  }

  const { detected, rawPreset } = detectWorldKindFromLua(topTable, rawOverrides)
  const resolvedWorldKind: WorldKind = payload.worldKind ?? detected ?? 'surface'
  if (!payload.worldKind && detected === null) {
    warnings.push('未能自动识别地上或洞穴类型，已默认按地上处理，请在保存前核对世界类型')
  }

  const worldgenPreset = mapDeclaredPresetToWorldgenPreset(resolvedWorldKind, rawPreset, warnings)
  const stripped = stripSurfaceOnlyCaveOverrides(worldgenPreset, rawOverrides, resolvedWorldKind)
  if (Object.keys(stripped).length < Object.keys(rawOverrides).length) {
    warnings.push('检测到洞穴配置中包含地上专属位置参数（task_set / start_location），已自动忽略以防崩溃')
  }

  const allowedRules = new Set<string>(WORLD_CONFIG_KEYS[resolvedWorldKind].rules)
  const allowedWorldgen = new Set<string>(WORLD_CONFIG_KEYS[resolvedWorldKind].worldgen)
  const ruleOverrides: Record<string, string> = {}
  const worldgenOverrides: Record<string, string> = {}

  for (const [key, value] of Object.entries(stripped)) {
    if (allowedRules.has(key)) {
      ruleOverrides[key] = value
    }
    else if (allowedWorldgen.has(key)) {
      worldgenOverrides[key] = value
    }
    else {
      ignoredKeys.push(key)
    }
  }

  // 若原文件声明了 RELAXED/ENDLESS/WILDERNESS/LIGHTS_OUT 等玩法预设且未显式覆盖对应规则，补充官方差异项
  if (resolvedWorldKind === 'surface' && rawPreset) {
    const presetMap: Record<string, string> = {
      RELAXED: 'official:surface:relaxed',
      ENDLESS: 'official:surface:endless',
      WILDERNESS: 'official:surface:wilderness',
      LIGHTS_OUT: 'official:surface:lights_out',
    }
    const matchedOfficial = presetMap[rawPreset] ? findOfficialWorldPreset(presetMap[rawPreset]) : undefined
    if (matchedOfficial) {
      for (const [k, v] of Object.entries(matchedOfficial.ruleOverrides)) {
        if (ruleOverrides[k] === undefined) {
          ruleOverrides[k] = v
        }
      }
      for (const [k, v] of Object.entries(matchedOfficial.worldgenOverrides)) {
        if (worldgenOverrides[k] === undefined) {
          worldgenOverrides[k] = v
        }
      }
    }
  }

  return {
    detectedWorldKind: detected,
    resolvedWorldKind,
    worldgenPreset,
    ruleOverrides: sortRecord(ruleOverrides),
    worldgenOverrides: sortRecord(worldgenOverrides),
    ignoredKeys: [...new Set(ignoredKeys)].sort(),
    warnings,
  }
}
