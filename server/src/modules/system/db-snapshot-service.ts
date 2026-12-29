import type { FastifyInstance } from 'fastify'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  createBackupRecord,
  deleteBackupRecord,
  getSystemBackupSettings,
  listBackupsByKindAsc,
  newBackupId,
} from '../../shared/db/index'
import { ensureDb } from '../../shared/db/connection'
import { loadServerConfig } from '../../shared/config'

/**
 * 面板数据库快照的创建与保留策略。
 *
 * 从 `db-backup-routes.ts` 拆出来：恢复流程（`db-restore-service.ts`）在替换数据库之前
 * 也要先给当前库留一份快照，两处必须用同一个实现——各自写一份的话，某一处的快照
 * 迟早会漏掉保留策略或落到别的目录。
 */

/** 数据库快照记录在 backups 表中的 instanceId 哨兵值 */
export const DB_BACKUP_INSTANCE_ID = 'panel-db'

/** 快照文件名时间戳（YYYYMMDD-HHMMSS），与实例备份保持同一种可读格式 */
export function formatTimestampForFile(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** 淘汰超出保留上限的最旧数据库快照 */
export async function enforceDbSnapshotRetention(app: FastifyInstance, retention: number): Promise<void> {
  if (retention <= 0) {
    return
  }
  const rows = await listBackupsByKindAsc(DB_BACKUP_INSTANCE_ID, ['database'])
  if (rows.length <= retention) {
    return
  }
  for (const item of rows.slice(0, rows.length - retention)) {
    try {
      if (fs.existsSync(item.filePath)) {
        fs.rmSync(item.filePath, { force: true })
      }
      await deleteBackupRecord(item.id)
      app.log.info({ backupId: item.id }, '保留策略淘汰旧数据库快照')
    }
    catch (error) {
      app.log.warn({ backupId: item.id, error }, '淘汰旧数据库快照失败')
    }
  }
}

export interface DatabaseSnapshotResult {
  ok: boolean
  backupId?: string
  message?: string
}

export interface CreateDatabaseSnapshotOptions {
  /** 备注；缺省为「面板数据库一致性快照」 */
  note?: string
}

/**
 * 创建面板数据库一致性快照（VACUUM INTO）。
 * 手动路由、计划任务 db_snapshot 与「恢复面板数据前的自动快照」共用；retention 沿用备份设置。
 */
export async function createDatabaseSnapshot(
  app: FastifyInstance,
  createdBy: string,
  options: CreateDatabaseSnapshotOptions = {},
): Promise<DatabaseSnapshotResult> {
  const { sqliteDb } = ensureDb()
  const settings = await getSystemBackupSettings()
  const dbDir = path.join(loadServerConfig().backupsRoot, 'db')
  fs.mkdirSync(dbDir, { recursive: true })
  // 同秒重复创建时加随机后缀防撞名；VACUUM INTO 要求目标文件不存在
  const fileName = `db-${formatTimestampForFile(new Date())}-${Math.random().toString(36).slice(2, 8)}.sqlite`
  const targetPath = path.join(dbDir, fileName)

  try {
    sqliteDb.exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}'`)
  }
  catch (error) {
    const message = error instanceof Error ? error.message : 'VACUUM INTO 失败'
    app.log.error({ error: message }, '数据库快照创建失败')
    return { ok: false, message: `数据库快照创建失败: ${message}` }
  }

  // 纵深防线：离线快照仅操作独立副本文件（绝不触碰运行库），清空会话与登录限流表，
  // 恢复快照后面板本身会重启并使登录失效，备份文件里无需保留任何会话记录。
  let snapshotDb: DatabaseSync | undefined
  try {
    snapshotDb = new DatabaseSync(targetPath)
    snapshotDb.exec('DELETE FROM auth_sessions')
    snapshotDb.exec('DELETE FROM auth_rate_limits')
    snapshotDb.exec('VACUUM')
  }
  catch (error) {
    const message = error instanceof Error ? error.message : '快照脱敏清理失败'
    try {
      snapshotDb?.close()
    }
    catch {
      // ignore
    }
    try {
      fs.rmSync(targetPath, { force: true })
    }
    catch {
      // ignore
    }
    app.log.error({ error: message }, '数据库快照脱敏失败，已中止并清理临时文件')
    return { ok: false, message: `数据库快照脱敏失败: ${message}` }
  }
  finally {
    try {
      snapshotDb?.close()
    }
    catch {
      // ignore
    }
  }

  let sizeBytes = 0
  try {
    sizeBytes = fs.statSync(targetPath).size
  }
  catch {
    sizeBytes = 0
  }

  const record = await createBackupRecord({
    id: newBackupId(),
    instanceId: DB_BACKUP_INSTANCE_ID,
    filePath: targetPath,
    sizeBytes,
    note: options.note?.trim() || '面板数据库一致性快照',
    kind: 'database',
    status: 'completed',
    createdBy,
  })

  await enforceDbSnapshotRetention(app, settings.dbSnapshotRetention)
  return { ok: true, backupId: record.id }
}
