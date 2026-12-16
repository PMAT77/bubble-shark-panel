import fs from 'node:fs'
import path from 'node:path'
import {
  isSameOrNestedWindowsPath,
  normalizeWindowsDirectoryPath,
  validateDesktopAsciiDirectoryPath,
} from '@shared/desktop-path'

export const MANAGED_DATA_SUBDIRS = ['panel', 'backups', 'logs', 'runtime', 'steamcmd'] as const
export const DESKTOP_DATA_ROOT_MIGRATION_FILE = '.data-root-migration.json'

function normalizeComparablePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return normalizeWindowsDirectoryPath(trimmed)
  }
  return path.resolve(trimmed)
}

function isSameOrNestedDirectory(a: string, b: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(a.trim()) && /^[A-Za-z]:[\\/]/.test(b.trim())) {
    return isSameOrNestedWindowsPath(a, b)
  }
  const normA = path.resolve(a)
  const normB = path.resolve(b)
  if (normA === normB) {
    return true
  }
  const relAB = path.relative(normA, normB)
  const relBA = path.relative(normB, normA)
  return (Boolean(relAB) && !relAB.startsWith('..') && !path.isAbsolute(relAB))
    || (Boolean(relBA) && !relBA.startsWith('..') && !path.isAbsolute(relBA))
}

function hasAnyRegularFile(dirPath: string, depth = 0): boolean {
  if (depth > 8 || !fs.existsSync(dirPath)) {
    return false
  }
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isFile() || entry.isSymbolicLink()) {
        return true
      }
      if (entry.isDirectory() && hasAnyRegularFile(path.join(dirPath, entry.name), depth + 1)) {
        return true
      }
    }
  }
  catch {
    return true
  }
  return false
}

export function validateDataRootChangeTarget(
  currentDataRoot: string,
  rawNextDataRoot: string,
  options: { validatePath?: (rawPath: string) => string | undefined } = {},
): { ok: true, normalizedTarget: string } | { ok: false, error: string } {
  const validatePath = options.validatePath ?? validateDesktopAsciiDirectoryPath
  const pathError = validatePath(rawNextDataRoot)
  if (pathError) {
    return { ok: false, error: pathError }
  }
  const currentNorm = normalizeComparablePath(currentDataRoot)
  const targetNorm = normalizeComparablePath(rawNextDataRoot)

  if (currentNorm.toLowerCase() === targetNorm.toLowerCase()) {
    return { ok: false, error: '新数据目录与当前数据目录相同' }
  }
  if (isSameOrNestedDirectory(currentNorm, targetNorm)) {
    return { ok: false, error: '新数据目录不能位于当前数据目录内部或作为其上级目录' }
  }

  if (fs.existsSync(targetNorm)) {
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(targetNorm)
    }
    catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return { ok: false, error: `无法访问目标目录: ${msg}` }
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return { ok: false, error: '目标路径不是有效的普通文件夹' }
    }
    const existingEntries = fs.readdirSync(targetNorm)
    if (existingEntries.length > 0) {
      return { ok: false, error: '目标目录非空，请选择一个空目录或新建纯英文目录' }
    }
  }

  return { ok: true, normalizedTarget: targetNorm }
}

/** 仅当原目录下无任何世界实例且无任何备份文件时，才允许在迁出后自动清理原空壳目录。 */
export function isOriginDataRootEmptyForCleanup(sourceDataRoot: string): boolean {
  const instancesDir = path.join(sourceDataRoot, 'instances')
  if (fs.existsSync(instancesDir)) {
    try {
      if (fs.readdirSync(instancesDir).length > 0) {
        return false
      }
    }
    catch {
      return false
    }
  }
  const backupsDir = path.join(sourceDataRoot, 'backups')
  if (hasAnyRegularFile(backupsDir)) {
    return false
  }
  return true
}

export function copyDataRootContents(sourceDataRoot: string, targetDataRoot: string): void {
  const targetExistedBefore = fs.existsSync(targetDataRoot)
  const createdSubdirs: string[] = []
  fs.mkdirSync(targetDataRoot, { recursive: true })

  try {
    for (const subdir of MANAGED_DATA_SUBDIRS) {
      const src = path.join(sourceDataRoot, subdir)
      if (!fs.existsSync(src)) {
        continue
      }
      const dst = path.join(targetDataRoot, subdir)
      fs.cpSync(src, dst, { recursive: true, force: true })
      createdSubdirs.push(dst)
    }

    const srcDbPath = path.join(sourceDataRoot, 'panel', 'bubblesharkpanel.sqlite')
    if (fs.existsSync(srcDbPath)) {
      const dstDbPath = path.join(targetDataRoot, 'panel', 'bubblesharkpanel.sqlite')
      if (!fs.existsSync(dstDbPath) || !fs.statSync(dstDbPath).isFile()) {
        throw new Error('数据库文件复制校验失败')
      }
    }

    const targetPanelDir = path.join(targetDataRoot, 'panel')
    fs.mkdirSync(targetPanelDir, { recursive: true })
    if (!createdSubdirs.includes(targetPanelDir)) {
      createdSubdirs.push(targetPanelDir)
    }
    const markerPath = path.join(targetPanelDir, DESKTOP_DATA_ROOT_MIGRATION_FILE)
    fs.writeFileSync(
      markerPath,
      `${JSON.stringify({
        previousDataRoot: sourceDataRoot,
        previousBackupsRoot: path.join(sourceDataRoot, 'backups'),
        migratedAt: new Date().toISOString(),
      }, null, 2)}\n`,
      'utf8',
    )
  }
  catch (error) {
    for (const dir of createdSubdirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      }
      catch {
        // best-effort rollback
      }
    }
    if (!targetExistedBefore) {
      try {
        if (fs.existsSync(targetDataRoot) && fs.readdirSync(targetDataRoot).length === 0) {
          fs.rmdirSync(targetDataRoot)
        }
      }
      catch {
        // ignore cleanup failure
      }
    }
    throw error
  }
}

export function cleanupEmptyOriginDataRoot(sourceDataRoot: string): boolean {
  if (!isOriginDataRootEmptyForCleanup(sourceDataRoot)) {
    return false
  }
  try {
    for (const subdir of [...MANAGED_DATA_SUBDIRS, 'instances']) {
      const target = path.join(sourceDataRoot, subdir)
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true })
      }
    }
    if (fs.existsSync(sourceDataRoot) && fs.readdirSync(sourceDataRoot).length === 0) {
      fs.rmdirSync(sourceDataRoot)
    }
    return true
  }
  catch {
    return false
  }
}
