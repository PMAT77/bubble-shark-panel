import fs from 'node:fs'
import path from 'node:path'
import type { ReadStream } from 'node:fs'
import { getBackupById, getGameInstanceById } from '../../shared/db/index'
import { DB_BACKUP_INSTANCE_ID } from '../../modules/system/db-snapshot-service'
import {
  createBackupForConsumer,
  deleteBackupForConsumer,
  isInsideBackupsRoot,
  listBackupsForConsumer,
  type BackupOverviewItem,
} from '../../modules/backup/backup-ops'

export type { BackupOverviewItem }

export async function listBackupsSummary(instanceId?: string): Promise<BackupOverviewItem[]> {
  const items = await listBackupsForConsumer(instanceId)
  return items.filter(item => isInsideBackupsRoot(item.filePath))
}

export interface BackupReadStreamResult {
  backupId: string
  instanceId: string
  fileName: string
  sizeBytes: number
  stream: ReadStream
}

/** 安全打开备份文件只读流（严格校验路径在备份根目录内，防止向外部泄露绝对路径） */
export async function openBackupReadStream(
  backupId: string,
): Promise<{ ok: true, data: BackupReadStreamResult } | { ok: false, code: 'NOT_FOUND' | 'INVALID_PATH' | 'FILE_MISSING', message: string }> {
  const record = await getBackupById(backupId)
  if (!record || record.instanceId === DB_BACKUP_INSTANCE_ID || record.kind === 'database') {
    return { ok: false, code: 'NOT_FOUND', message: '备份记录不存在' }
  }
  if (!isInsideBackupsRoot(record.filePath)) {
    return { ok: false, code: 'INVALID_PATH', message: '备份路径异常，已拒绝读取' }
  }
  if (!fs.existsSync(record.filePath)) {
    return { ok: false, code: 'FILE_MISSING', message: '备份包文件已丢失' }
  }
  const stat = fs.statSync(record.filePath)
  return {
    ok: true,
    data: {
      backupId: record.id,
      instanceId: record.instanceId,
      fileName: path.basename(record.filePath),
      sizeBytes: stat.size,
      stream: fs.createReadStream(record.filePath),
    },
  }
}

export async function createBackupSummary(input: {
  instanceId: string
  note?: string
  createdBy: string
}): Promise<{ ok: boolean, message?: string, backupId?: string, fileName?: string, sizeBytes?: number }> {
  const instance = await getGameInstanceById(input.instanceId)
  if (!instance) {
    return { ok: false, message: '实例不存在' }
  }
  return createBackupForConsumer({
    instanceId: input.instanceId,
    note: input.note?.slice(0, 200),
    createdBy: input.createdBy,
  })
}

export async function deleteBackupById(backupId: string): Promise<{ ok: boolean, message?: string, fileRemoved?: boolean }> {
  return deleteBackupForConsumer(backupId)
}
