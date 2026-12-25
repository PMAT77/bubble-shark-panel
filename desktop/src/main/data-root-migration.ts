import fs from 'node:fs'
import path from 'node:path'
import type { DesktopDataRootInspectResult } from '@shared/contracts/desktop-ipc'
import {
  isSameOrNestedWindowsPath,
  normalizeWindowsDirectoryPath,
  validateDesktopAsciiDirectoryPath,
  validateDesktopDataPathAgainstInstallDir,
} from '@shared/desktop-path'

export const MANAGED_DATA_SUBDIRS = ['panel', 'backups', 'logs', 'runtime', 'steamcmd'] as const
export const DESKTOP_DATA_ROOT_MIGRATION_FILE = '.data-root-migration.json'
const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii')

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

function countRegularFiles(dirPath: string, depth = 0): number {
  if (depth > 8 || !fs.existsSync(dirPath)) {
    return 0
  }
  let count = 0
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isFile()) {
        count += 1
      }
      else if (entry.isDirectory()) {
        count += countRegularFiles(path.join(dirPath, entry.name), depth + 1)
      }
    }
  }
  catch {
    return count
  }
  return count
}

function isValidSqliteHeaderFile(filePath: string): { valid: boolean, updatedAt: string | null } {
  try {
    const stat = fs.lstatSync(filePath)
    if (!stat.isFile() || stat.size < 100) {
      return { valid: false, updatedAt: null }
    }
    const fd = fs.openSync(filePath, 'r')
    try {
      const header = Buffer.alloc(16)
      const bytesRead = fs.readSync(fd, header, 0, 16, 0)
      if (bytesRead < 16 || !header.equals(SQLITE_HEADER_MAGIC)) {
        return { valid: false, updatedAt: null }
      }
    }
    finally {
      fs.closeSync(fd)
    }
    return { valid: true, updatedAt: stat.mtime.toISOString() }
  }
  catch {
    return { valid: false, updatedAt: null }
  }
}

/**
 * 只读探测指定目录是否包含有效的面板数据库与既有世界目录。
 * 仅校验 SQLite 魔数头与目录结构，绝不打开数据库连接或改动 WAL。
 */
export function inspectExistingDataRoot(
  rawPath: string,
  options: {
    appInstallDir?: string | null
    isPortable?: boolean
    validatePath?: (rawPath: string) => string | undefined
  } = {},
): DesktopDataRootInspectResult {
  const emptyResult = (error?: string): DesktopDataRootInspectResult => ({
    ok: false,
    exists: false,
    isEmpty: false,
    hasDatabase: false,
    instanceCount: 0,
    instanceNames: [],
    backupCount: 0,
    updatedAt: null,
    error,
  })

  const validatePath = options.validatePath ?? validateDesktopAsciiDirectoryPath
  const pathError = validatePath(rawPath)
  if (pathError) {
    return emptyResult(pathError)
  }
  const normalizedPath = normalizeComparablePath(rawPath)
  const installDirError = validateDesktopDataPathAgainstInstallDir(normalizedPath, options.appInstallDir, {
    isPortable: options.isPortable,
  })
  if (installDirError) {
    return emptyResult(installDirError)
  }

  if (!fs.existsSync(normalizedPath)) {
    return {
      ok: true,
      normalizedPath,
      exists: false,
      isEmpty: true,
      hasDatabase: false,
      instanceCount: 0,
      instanceNames: [],
      backupCount: 0,
      updatedAt: null,
    }
  }

  let stat: fs.Stats
  try {
    stat = fs.lstatSync(normalizedPath)
  }
  catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return emptyResult(`无法访问目标目录: ${msg}`)
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    return emptyResult('目标路径不是有效的普通文件夹')
  }

  let entries: string[] = []
  try {
    entries = fs.readdirSync(normalizedPath)
  }
  catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return emptyResult(`无法读取目标目录: ${msg}`)
  }

  const dbPath = path.join(normalizedPath, 'panel', 'bubblesharkpanel.sqlite')
  const dbCheck = isValidSqliteHeaderFile(dbPath)

  const instanceNames: string[] = []
  const instancesDir = path.join(normalizedPath, 'instances')
  if (fs.existsSync(instancesDir)) {
    try {
      for (const entry of fs.readdirSync(instancesDir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          instanceNames.push(entry.name)
        }
      }
      instanceNames.sort((a, b) => a.localeCompare(b))
    }
    catch {
      // 忽略实例目录遍历失败，仍以数据库探测结果为准
    }
  }

  const backupCount = countRegularFiles(path.join(normalizedPath, 'backups'))

  return {
    ok: true,
    normalizedPath,
    exists: true,
    isEmpty: entries.length === 0,
    hasDatabase: dbCheck.valid,
    instanceCount: instanceNames.length,
    instanceNames,
    backupCount,
    updatedAt: dbCheck.updatedAt,
  }
}

export function validateDataRootChangeTarget(
  currentDataRoot: string,
  rawNextDataRoot: string,
  options: {
    mode?: 'migrate' | 'attach'
    appInstallDir?: string | null
    isPortable?: boolean
    validatePath?: (rawPath: string) => string | undefined
  } = {},
): { ok: true, normalizedTarget: string } | { ok: false, error: string } {
  const mode = options.mode === 'attach' ? 'attach' : 'migrate'
  const validatePath = options.validatePath ?? validateDesktopAsciiDirectoryPath
  const pathError = validatePath(rawNextDataRoot)
  if (pathError) {
    return { ok: false, error: pathError }
  }
  const currentNorm = normalizeComparablePath(currentDataRoot)
  const targetNorm = normalizeComparablePath(rawNextDataRoot)

  const installDirError = validateDesktopDataPathAgainstInstallDir(targetNorm, options.appInstallDir, {
    isPortable: options.isPortable,
  })
  if (installDirError) {
    return { ok: false, error: installDirError }
  }

  if (currentNorm.toLowerCase() === targetNorm.toLowerCase()) {
    return { ok: false, error: '新数据目录与当前数据目录相同' }
  }
  if (isSameOrNestedDirectory(currentNorm, targetNorm)) {
    return { ok: false, error: '新数据目录不能位于当前数据目录内部或作为其上级目录' }
  }

  if (mode === 'attach') {
    const inspect = inspectExistingDataRoot(targetNorm, options)
    if (!inspect.ok) {
      return { ok: false, error: inspect.error || '无法读取所选数据目录' }
    }
    if (!inspect.exists || !inspect.hasDatabase) {
      return { ok: false, error: '所选目录未找到有效的面板数据库（panel\\bubblesharkpanel.sqlite）' }
    }
    return { ok: true, normalizedTarget: targetNorm }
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
      const inspect = inspectExistingDataRoot(targetNorm, options)
      if (inspect.ok && inspect.hasDatabase) {
        return { ok: false, error: '目标目录非空且检测到已有面板数据，请改用「关联已有数据目录」或选择一个空目录' }
      }
      return { ok: false, error: '目标目录非空，请选择一个空目录或新建纯英文目录' }
    }
  }

  return { ok: true, normalizedTarget: targetNorm }
}

/** 仅当原目录下无任何世界实例、无备份文件且无已安装插件/插件数据时，才允许在迁出后自动清理原空壳目录。 */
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
  const pluginsDir = path.join(sourceDataRoot, 'panel', 'plugins')
  if (hasAnyRegularFile(pluginsDir)) {
    return false
  }
  const pluginDataDir = path.join(sourceDataRoot, 'panel', 'plugin-data')
  if (hasAnyRegularFile(pluginDataDir)) {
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
