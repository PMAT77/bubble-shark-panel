import type { ModIdentityResolveResult } from '../../../../shared/contracts/mod'
import { fetchWorkshopModMetadata } from '../../infra/game-adapter/dst/steam-workshop'
import {
  getInstanceModByWorkshopId,
  listInstanceMods,
  updateInstanceModByWorkshopId,
  type DbInstanceMod,
} from '../../shared/db/index'
import { isPlaceholderModName } from './mod-name'

/** 和批量订阅/检查更新保持同一个单次上限 */
const MAX_RESOLVE_IDS = 512

type UpdateModPatch = Parameters<typeof updateInstanceModByWorkshopId>[2]
type ModIdentityRecord = Pick<DbInstanceMod, 'workshopId' | 'name' | 'previewImage'>

export interface ModIdentityDeps {
  listMods: (instanceId: string) => Promise<ModIdentityRecord[]>
  getMod: (instanceId: string, workshopId: string) => Promise<ModIdentityRecord | undefined>
  updateMod: (instanceId: string, workshopId: string, patch: UpdateModPatch) => Promise<ModIdentityRecord | undefined>
  fetchMetadata: typeof fetchWorkshopModMetadata
}

export interface ModIdentityResolveInput {
  instanceId: string
  workshopIds: string[]
}

const defaultDeps: ModIdentityDeps = {
  listMods: listInstanceMods,
  getMod: getInstanceModByWorkshopId,
  updateMod: updateInstanceModByWorkshopId,
  fetchMetadata: fetchWorkshopModMetadata,
}

function isBlank(value: string | null | undefined): boolean {
  return !value?.trim()
}

function needsName(mod: ModIdentityRecord): boolean {
  return isBlank(mod.name) || isPlaceholderModName(mod.name)
}

function needsPreview(mod: ModIdentityRecord): boolean {
  return isBlank(mod.previewImage)
}

function uniqueWorkshopIds(values: string[]): string[] {
  return [...new Set(values.map(value => value.trim()).filter(Boolean))].slice(0, MAX_RESOLVE_IDS)
}

/**
 * 订阅后补齐工坊名称与封面：只写 name/previewImage，不碰版本、下载状态与检查时间。
 *
 * 元数据取不到时静默返回，订阅流程不受影响；下一次「检查更新」仍会补齐。
 * 写入前重读记录，避免覆盖抓取期间下载完成写入的真实名称或封面。
 */
export async function resolveInstanceModIdentity(
  input: ModIdentityResolveInput,
  deps: Partial<ModIdentityDeps> = {},
): Promise<ModIdentityResolveResult> {
  const { listMods, getMod, updateMod, fetchMetadata } = { ...defaultDeps, ...deps }
  const instanceId = input.instanceId.trim()
  const workshopIds = uniqueWorkshopIds(input.workshopIds)
  const result: ModIdentityResolveResult = {
    instanceId,
    resolvedIds: [],
    unresolvedIds: [],
    upstreamOk: true,
    message: null,
  }
  if (!instanceId || workshopIds.length === 0) {
    return result
  }

  const mods = await listMods(instanceId)
  const byWorkshopId = new Map(mods.map(mod => [mod.workshopId, mod]))
  const candidates: ModIdentityRecord[] = []
  for (const workshopId of workshopIds) {
    const mod = byWorkshopId.get(workshopId)
    if (!mod) {
      result.unresolvedIds.push(workshopId)
      continue
    }
    if (needsName(mod) || needsPreview(mod)) {
      candidates.push(mod)
    }
  }
  if (candidates.length === 0) {
    return result
  }

  let metadata: Awaited<ReturnType<typeof fetchWorkshopModMetadata>>
  try {
    metadata = await fetchMetadata(candidates.map(mod => mod.workshopId))
  }
  catch {
    result.upstreamOk = false
    result.unresolvedIds.push(...candidates.map(mod => mod.workshopId))
    return result
  }
  if (!metadata.ok) {
    result.upstreamOk = false
    result.message = metadata.message ?? null
    result.unresolvedIds.push(...candidates.map(mod => mod.workshopId))
    return result
  }

  for (const candidate of candidates) {
    const workshopId = candidate.workshopId
    const item = metadata.items.get(workshopId)
    if (!item) {
      result.unresolvedIds.push(workshopId)
      continue
    }
    // 抓取可能耗时数秒：重读后再决定写哪些字段，下载完成或用户编辑可能已经补过
    let current: ModIdentityRecord | undefined
    try {
      current = await getMod(instanceId, workshopId)
    }
    catch {
      current = undefined
    }
    if (!current) {
      result.unresolvedIds.push(workshopId)
      continue
    }
    const patch: UpdateModPatch = {}
    const title = item.title?.trim()
    if (title && needsName(current)) {
      patch.name = title
    }
    const previewImage = item.previewImage?.trim()
    if (previewImage && needsPreview(current)) {
      patch.previewImage = previewImage
    }
    if (patch.name === undefined && patch.previewImage === undefined) {
      result.unresolvedIds.push(workshopId)
      continue
    }
    try {
      const updated = await updateMod(instanceId, workshopId, patch)
      if (updated) {
        result.resolvedIds.push(workshopId)
      }
      else {
        result.unresolvedIds.push(workshopId)
      }
    }
    catch {
      result.unresolvedIds.push(workshopId)
    }
  }
  return result
}
