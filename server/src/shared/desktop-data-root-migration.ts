import fs from 'node:fs'
import path from 'node:path'
import { rebaseBackupFilePaths } from './db/index'

export const DESKTOP_DATA_ROOT_MIGRATION_FILE = '.data-root-migration.json'

interface DesktopDataRootMigrationMarker {
  previousDataRoot?: string
  previousBackupsRoot?: string
  migratedAt?: string
}

/**
 * 桌面端数据目录迁移后首次启动后端时消费迁移标记：
 * 修正 backups 表中的备份文件路径前缀，然后清除标记文件（幂等安全）。
 */
export async function consumeDesktopDataRootMigration(
  dataRoot: string,
  currentBackupsRoot: string,
): Promise<{ migrated: boolean, updatedBackups: number }> {
  const normalizedDataRoot = dataRoot.trim()
  if (!normalizedDataRoot) {
    return { migrated: false, updatedBackups: 0 }
  }
  const markerPath = path.join(normalizedDataRoot, 'panel', DESKTOP_DATA_ROOT_MIGRATION_FILE)
  if (!fs.existsSync(markerPath)) {
    return { migrated: false, updatedBackups: 0 }
  }

  let marker: DesktopDataRootMigrationMarker = {}
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as DesktopDataRootMigrationMarker
  }
  catch {
    marker = {}
  }

  let updatedBackups = 0
  const previousBackupsRoot = marker.previousBackupsRoot?.trim()
    || (marker.previousDataRoot?.trim() ? path.join(marker.previousDataRoot.trim(), 'backups') : '')

  if (previousBackupsRoot) {
    updatedBackups = await rebaseBackupFilePaths(previousBackupsRoot, currentBackupsRoot)
  }

  fs.rmSync(markerPath, { force: true })
  return { migrated: true, updatedBackups }
}
