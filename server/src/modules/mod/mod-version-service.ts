import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  ModVersionHistoryDto,
  ModVersionItemDto,
  ModVersionRollbackResultDto,
} from '../../../../shared/contracts/mod-version'
import {
  computeModDirectoryDigest,
  copyModDirectoryToArchive,
  resolveLiveModContentDir,
  resolveModArchiveDir,
  restoreModContentFromArchive,
} from '../../infra/game-adapter/dst/mod-version-store'
import {
  createInstanceModVersion,
  deleteInstanceModVersionById,
  findInstanceModVersionBySha256,
  getGameInstanceById,
  getInstanceModByWorkshopId,
  getInstanceModVersionById,
  listInstanceModVersions,
  listInstanceMods,
  markInstanceModVersionGoodBoot,
  updateInstanceModByWorkshopId,
  type DbInstanceModVersion,
} from '../../shared/db/index'
import { withInstanceContentOperation } from '../../shared/instance-content/operation'
import { getRuntimeRiskTip } from './mod-view-helpers'

export const DEFAULT_MAX_VERSIONS_PER_MOD = 3
export const DEFAULT_MAX_INSTANCE_MOD_ARCHIVE_BYTES = 512 * 1024 * 1024

export const MOD_ROLLBACK_CLIENT_MISMATCH_TIP = '回退仅替换服务器上的模组文件，不会修改存档与模组配置；请注意回退到旧版后，玩家客户端若已从 Steam 创意工坊自动更新为新版，可能会提示版本不一致。'

export interface ModVersionQuota {
  maxVersionsPerMod: number
  maxTotalBytes: number
}

let testQuotaOverride: Partial<ModVersionQuota> | null = null

export function setModVersionQuotaForTest(override: Partial<ModVersionQuota> | null): void {
  testQuotaOverride = override
}

export function resolveModVersionQuota(): ModVersionQuota {
  return {
    maxVersionsPerMod: testQuotaOverride?.maxVersionsPerMod ?? DEFAULT_MAX_VERSIONS_PER_MOD,
    maxTotalBytes: testQuotaOverride?.maxTotalBytes ?? DEFAULT_MAX_INSTANCE_MOD_ARCHIVE_BYTES,
  }
}

function isArchivePresent(installPath: string, relativeArchivePath: string): boolean {
  try {
    const dir = resolveModArchiveDir(installPath, relativeArchivePath)
    return fs.existsSync(dir) && fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length > 0
  }
  catch {
    return false
  }
}

function removeArchiveSafely(installPath: string, relativeArchivePath: string): void {
  try {
    const dir = resolveModArchiveDir(installPath, relativeArchivePath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
  catch {
    // 忽略单个陈旧归档目录删除异常
  }
}

/**
 * 清理超出保留上限或总容量上限的最旧历史版本：
 * 1) 绝不删除当前正在使用的内容摘要版本；
 * 2) 优先保留带 lastGoodBootAt 标记的稳定版本；
 * 3) 按最旧优先淘汰直至满足单 Mod 数量上限与实例总容量上限。
 */
export async function pruneModVersions(
  instanceId: string,
  installPath: string,
  workshopId: string,
  protectedSha256?: string | null,
): Promise<number> {
  const quota = resolveModVersionQuota()
  let removedCount = 0

  // 1) 单 Mod 数量上限淘汰
  const modVersions = await listInstanceModVersions(instanceId, workshopId)
  if (modVersions.length > quota.maxVersionsPerMod) {
    const latestGoodId = modVersions.find(v => Boolean(v.lastGoodBootAt))?.id ?? null
    // 先淘汰非当前且非最新稳定版的最旧条目；若仍超上限再淘汰更老条目（仍保护当前版本）
    const oldestFirst = [...modVersions].reverse()
    const victims: DbInstanceModVersion[] = []
    const needToRemove = modVersions.length - quota.maxVersionsPerMod

    for (const candidate of oldestFirst) {
      if (victims.length >= needToRemove) break
      if (protectedSha256 && candidate.contentSha256 === protectedSha256) continue
      if (latestGoodId && candidate.id === latestGoodId) continue
      victims.push(candidate)
    }
    for (const candidate of oldestFirst) {
      if (victims.length >= needToRemove) break
      if (protectedSha256 && candidate.contentSha256 === protectedSha256) continue
      if (victims.some(v => v.id === candidate.id)) continue
      victims.push(candidate)
    }

    for (const victim of victims) {
      removeArchiveSafely(installPath, victim.archivePath)
      await deleteInstanceModVersionById(victim.id)
      removedCount += 1
    }
  }

  // 2) 实例总容量上限淘汰
  const allVersions = await listInstanceModVersions(instanceId)
  let totalBytes = allVersions.reduce((sum, item) => sum + item.sizeBytes, 0)
  if (totalBytes > quota.maxTotalBytes) {
    const currentByWorkshop = new Map<string, string>()
    if (protectedSha256) currentByWorkshop.set(workshopId, protectedSha256)
    const oldestAll = [...allVersions].reverse()
    for (const candidate of oldestAll) {
      if (totalBytes <= quota.maxTotalBytes) break
      const liveSha = currentByWorkshop.get(candidate.workshopId)
        ?? computeModDirectoryDigest(resolveLiveModContentDir(installPath, candidate.workshopId) ?? '')?.sha256
      if (liveSha) currentByWorkshop.set(candidate.workshopId, liveSha)
      if (liveSha && candidate.contentSha256 === liveSha) continue
      removeArchiveSafely(installPath, candidate.archivePath)
      await deleteInstanceModVersionById(candidate.id)
      totalBytes -= candidate.sizeBytes
      removedCount += 1
    }
  }

  return removedCount
}

/**
 * 在覆盖更新 Mod 前归档当前有效内容；若摘要与已有有效归档一致则直接复用不重复拷贝。
 */
export async function snapshotModVersionBeforeReplace(input: {
  instanceId: string
  installPath: string
  workshopId: string
  workshopUpdatedAt?: string | null
  modVersion?: string | null
  markGoodBootAt?: string | null
}): Promise<DbInstanceModVersion | null> {
  const liveDir = resolveLiveModContentDir(input.installPath, input.workshopId)
  if (!liveDir) return null
  const digest = computeModDirectoryDigest(liveDir)
  if (!digest) return null

  const existing = await findInstanceModVersionBySha256(input.instanceId, input.workshopId, digest.sha256)
  if (existing && isArchivePresent(input.installPath, existing.archivePath)) {
    if (input.markGoodBootAt) {
      await markInstanceModVersionGoodBoot(existing.id, input.markGoodBootAt)
      return { ...existing, lastGoodBootAt: input.markGoodBootAt }
    }
    return existing
  }

  const versionId = `mv_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const relativeArchivePath = path.posix.join(input.workshopId, versionId)
  const archiveDir = resolveModArchiveDir(input.installPath, relativeArchivePath)
  copyModDirectoryToArchive(liveDir, archiveDir)

  const created = await createInstanceModVersion({
    id: versionId,
    instanceId: input.instanceId,
    workshopId: input.workshopId,
    contentSha256: digest.sha256,
    modVersion: digest.modVersion ?? input.modVersion ?? null,
    workshopUpdatedAt: input.workshopUpdatedAt ?? null,
    sizeBytes: digest.sizeBytes,
    archivePath: relativeArchivePath,
    lastGoodBootAt: input.markGoodBootAt ?? null,
  })

  await pruneModVersions(input.instanceId, input.installPath, input.workshopId, digest.sha256)
  return created
}

/**
 * 当实例全部启用世界启动就绪时，记录并标记当前所有已启用 Mod 的在用版本为「曾成功开服」。
 */
export async function recordGoodBootModVersions(
  instanceId: string,
  installPath: string | null | undefined,
): Promise<number> {
  if (!installPath || !fs.existsSync(installPath)) return 0
  const mods = await listInstanceMods(instanceId)
  const enabledReady = mods.filter(mod => mod.enabled && mod.installStatus === 'ready')
  if (enabledReady.length === 0) return 0

  const bootAt = new Date().toISOString()
  let marked = 0
  for (const mod of enabledReady) {
    try {
      const saved = await snapshotModVersionBeforeReplace({
        instanceId,
        installPath,
        workshopId: mod.workshopId,
        workshopUpdatedAt: mod.localUpdatedAt,
        modVersion: mod.version,
        markGoodBootAt: bootAt,
      })
      if (saved) marked += 1
    }
    catch {
      // 单个 Mod 归档失败不影响开服主流程
    }
  }
  return marked
}

/**
 * 实例启动失败时，检查是否有已启用 Mod 存在「曾成功开服」的历史版本可一键回退，返回引导提示。
 */
export async function buildModRollbackHintOnStartupFailure(
  instanceId: string,
  installPath: string | null | undefined,
): Promise<string | null> {
  if (!installPath) return null
  const mods = await listInstanceMods(instanceId)
  const enabledIds = new Set(mods.filter(m => m.enabled).map(m => m.workshopId))
  if (enabledIds.size === 0) return null

  const allVersions = await listInstanceModVersions(instanceId)
  const rollbackableNames: string[] = []
  const modNameById = new Map(mods.map(m => [m.workshopId, m.name]))

  for (const workshopId of enabledIds) {
    const versions = allVersions.filter(v => v.workshopId === workshopId && Boolean(v.lastGoodBootAt))
    if (versions.length === 0) continue
    const liveDir = resolveLiveModContentDir(installPath, workshopId)
    const liveSha = liveDir ? computeModDirectoryDigest(liveDir)?.sha256 : null
    // 只有当前内容已变化（刚更新过）且存在曾成功开服的旧归档时才提示回退
    const hasDifferentGoodVersion = versions.some(v =>
      (!liveSha || v.contentSha256 !== liveSha) && isArchivePresent(installPath, v.archivePath),
    )
    if (hasDifferentGoodVersion) {
      rollbackableNames.push(modNameById.get(workshopId) ?? workshopId)
    }
  }

  if (rollbackableNames.length === 0) return null
  const preview = rollbackableNames.slice(0, 3).join('、')
  const suffix = rollbackableNames.length > 3 ? ` 等 ${rollbackableNames.length} 个模组` : ''
  return `检测到 ${preview}${suffix} 已更新，可在「模组管理 → 历史版本」一键回退至曾成功开服版本`
}

export async function listModVersionHistory(
  instanceId: string,
  installPath: string,
  workshopId: string,
): Promise<ModVersionHistoryDto | null> {
  const mod = await getInstanceModByWorkshopId(instanceId, workshopId)
  if (!mod) return null

  const liveDir = resolveLiveModContentDir(installPath, workshopId)
  const currentSha256 = liveDir ? (computeModDirectoryDigest(liveDir)?.sha256 ?? null) : null
  const [versions, allInstanceVersions] = await Promise.all([
    listInstanceModVersions(instanceId, workshopId),
    listInstanceModVersions(instanceId),
  ])
  const quota = resolveModVersionQuota()
  const totalInstanceBytes = allInstanceVersions.reduce((sum, item) => sum + item.sizeBytes, 0)

  const items: ModVersionItemDto[] = versions.map(v => ({
    id: v.id,
    workshopId: v.workshopId,
    contentSha256: v.contentSha256,
    shortDigest: v.contentSha256.slice(0, 8),
    modVersion: v.modVersion,
    workshopUpdatedAt: v.workshopUpdatedAt,
    sizeBytes: v.sizeBytes,
    lastGoodBootAt: v.lastGoodBootAt,
    isCurrent: Boolean(currentSha256 && v.contentSha256 === currentSha256),
    archiveAvailable: isArchivePresent(installPath, v.archivePath),
    createdAt: v.createdAt,
  }))

  return {
    instanceId,
    workshopId,
    modName: mod.name,
    currentSha256,
    maxVersionsPerMod: quota.maxVersionsPerMod,
    maxTotalBytes: quota.maxTotalBytes,
    totalInstanceBytes,
    versions: items,
    clientMismatchTip: MOD_ROLLBACK_CLIENT_MISMATCH_TIP,
  }
}

/**
 * 一键回退指定 Mod 到历史版本（独占内容锁 + 原子替换 + 同步落位全部分片，不动存档与 modoverrides）。
 */
export async function rollbackModToVersion(input: {
  instanceId: string
  installPath: string
  workshopId: string
  versionId: string
}): Promise<{ ok: true, data: ModVersionRollbackResultDto } | { ok: false, message: string }> {
  return withInstanceContentOperation(input.instanceId, async () => {
    const instance = await getGameInstanceById(input.instanceId)
    if (!instance) return { ok: false, message: '实例不存在' }
    const mod = await getInstanceModByWorkshopId(input.instanceId, input.workshopId)
    if (!mod) return { ok: false, message: 'Mod 不存在' }

    const target = await getInstanceModVersionById(input.instanceId, input.workshopId, input.versionId)
    if (!target) return { ok: false, message: '指定的历史版本记录不存在' }

    const archiveDir = resolveModArchiveDir(input.installPath, target.archivePath)
    if (!isArchivePresent(input.installPath, target.archivePath)) {
      return { ok: false, message: '该历史版本的归档文件已丢失，无法回退' }
    }

    // 回退前先为当前版本留底，避免误操作后无法切回
    await snapshotModVersionBeforeReplace({
      instanceId: input.instanceId,
      installPath: input.installPath,
      workshopId: input.workshopId,
      workshopUpdatedAt: mod.localUpdatedAt,
      modVersion: mod.version,
    }).catch(() => {})

    await restoreModContentFromArchive({
      instanceId: input.instanceId,
      installPath: input.installPath,
      workshopId: input.workshopId,
      archiveDir,
    })

    await updateInstanceModByWorkshopId(input.instanceId, input.workshopId, {
      version: target.modVersion,
      localUpdatedAt: target.workshopUpdatedAt ?? target.createdAt,
      loadedCopyStale: false,
      installStatus: 'ready',
      installError: null,
    })

    return {
      ok: true,
      data: {
        rolledBack: true,
        workshopId: input.workshopId,
        versionId: target.id,
        modVersion: target.modVersion,
        contentSha256: target.contentSha256,
        restartRequired: true,
        clientMismatchTip: MOD_ROLLBACK_CLIENT_MISMATCH_TIP,
        riskTip: getRuntimeRiskTip(instance.status),
      },
    }
  })
}
