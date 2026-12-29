import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ContentTransaction } from '../../backup/content-transaction'
import { resolveDstSteamWorkshopModDir } from './constants'
import { readLocalModInfo } from './mod-config'
import { ensureDstUgcModLayout, resolveDstUgcModDir, resolveDstUgcShardFolders } from './ugc-mod-install'

const VERSIONS_DIR_NAME = '.bsp-mod-versions'

export interface ModDirectoryDigest {
  sha256: string
  sizeBytes: number
  fileCount: number
  modVersion: string | null
}

/** 模组历史版本归档根目录：位于实例目录下并与 steamapps / ugc_mods / mods 隔离 */
export function resolveModVersionsRoot(installPath: string): string {
  return path.join(installPath, VERSIONS_DIR_NAME)
}

export function resolveModArchiveDir(installPath: string, relativeArchivePath: string): string {
  const root = path.resolve(resolveModVersionsRoot(installPath))
  const target = path.resolve(root, relativeArchivePath)
  if (!target.startsWith(root + path.sep)) {
    throw new Error('模组历史版本归档路径越界')
  }
  return target
}

function directoryHasFiles(dir: string): boolean {
  try {
    return fs.existsSync(dir) && fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length > 0
  }
  catch {
    return false
  }
}

/**
 * 查找实例当前实际存在的 Mod 内容目录：
 * 优先取 SteamCMD 下载源目录（steamapps），若不存在则回落到首个已落位的 ugc_mods 分片目录。
 */
export function resolveLiveModContentDir(installPath: string, workshopId: string): string | null {
  const steamDir = resolveDstSteamWorkshopModDir(installPath, workshopId)
  if (directoryHasFiles(steamDir)) {
    return steamDir
  }
  for (const shardFolder of resolveDstUgcShardFolders(installPath)) {
    const ugcDir = resolveDstUgcModDir(installPath, shardFolder, workshopId)
    if (directoryHasFiles(ugcDir)) {
      return ugcDir
    }
  }
  return null
}

function collectRelativeFiles(rootDir: string, currentRel = '', acc: string[] = []): string[] {
  const currentDir = currentRel ? path.join(rootDir, currentRel) : rootDir
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true })
  }
  catch {
    return acc
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (entry.name.startsWith('.bsp-')) continue
    const rel = currentRel ? `${currentRel}/${entry.name}` : entry.name
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      collectRelativeFiles(rootDir, rel, acc)
    }
    else if (entry.isFile()) {
      acc.push(rel)
    }
  }
  return acc
}

/** 计算 Mod 目录的确定性内容 SHA-256 摘要、总字节数及 modinfo.lua 版本号 */
export function computeModDirectoryDigest(dir: string): ModDirectoryDigest | null {
  if (!directoryHasFiles(dir)) return null
  const files = collectRelativeFiles(dir)
  if (files.length === 0) return null

  const hash = createHash('sha256')
  let sizeBytes = 0
  for (const rel of files) {
    const abs = path.join(dir, rel)
    const buf = fs.readFileSync(abs)
    sizeBytes += buf.length
    hash.update(rel, 'utf8')
    hash.update('\0', 'utf8')
    hash.update(buf)
    hash.update('\0', 'utf8')
  }
  const modInfo = readLocalModInfo(path.join(dir, 'modinfo.lua'))
  return {
    sha256: hash.digest('hex'),
    sizeBytes,
    fileCount: files.length,
    modVersion: modInfo.version?.trim() || null,
  }
}

/** 将源目录复制到归档目标目录（临时目录原子切换，避免留下半成品） */
export function copyModDirectoryToArchive(sourceDir: string, archiveDir: string): void {
  const parent = path.dirname(archiveDir)
  fs.mkdirSync(parent, { recursive: true })
  const staging = `${archiveDir}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  fs.rmSync(staging, { recursive: true, force: true })
  try {
    fs.cpSync(sourceDir, staging, { recursive: true, dereference: true, force: true })
    fs.rmSync(archiveDir, { recursive: true, force: true })
    fs.renameSync(staging, archiveDir)
  }
  catch (error) {
    fs.rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

/**
 * 从历史归档目录原子回退指定 Mod 的文件到 steamapps 源目录，并同步落位至全部已启用分片
 * （ugc_mods 与 mods/workshop-*）。绝不触碰存档与 modoverrides.lua 配置。
 */
export async function restoreModContentFromArchive(input: {
  instanceId: string
  installPath: string
  workshopId: string
  archiveDir: string
}): Promise<void> {
  if (!directoryHasFiles(input.archiveDir)) {
    throw new Error('该历史版本的归档文件已丢失，无法回退')
  }
  const steamTargetDir = resolveDstSteamWorkshopModDir(input.installPath, input.workshopId)
  fs.mkdirSync(path.dirname(steamTargetDir), { recursive: true })

  const tx = new ContentTransaction(input.installPath, {
    operation: 'mod-version-rollback',
    instanceId: input.instanceId,
    workshopId: input.workshopId,
  })
  try {
    await tx.prepareDirectory(input.archiveDir, steamTargetDir)
    tx.apply()
    tx.commit()
  }
  catch (error) {
    tx.rollback(() => {})
    throw error
  }

  const outcomes = await ensureDstUgcModLayout(input.installPath, [input.workshopId], { refresh: true })
  const failed = outcomes.find(item => item.status === 'failed')
  if (failed) {
    throw new Error(failed.error ?? '回退后同步落位到分片目录失败')
  }
}
