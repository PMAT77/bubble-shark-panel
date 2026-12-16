import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { consumeDesktopDataRootMigration, DESKTOP_DATA_ROOT_MIGRATION_FILE } from './desktop-data-root-migration'
import { closeDatabase, createBackupRecord, getBackupById, initDatabase } from './db/index'

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-desktop-mig-'))
const oldDataRoot = path.join(workDir, 'old-data')
const newDataRoot = path.join(workDir, 'new-data')
const dbFilePath = path.join(newDataRoot, 'panel', 'bubblesharkpanel.sqlite')
const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../drizzle')

before(async () => {
  await initDatabase(dbFilePath, migrationsFolder, {
    adminUsername: 'superadmin',
    adminPassword: '123456',
    seedDevelopmentUsers: false,
  })
})

after(async () => {
  await closeDatabase()
  fs.rmSync(workDir, { recursive: true, force: true })
})

describe('desktop-data-root-migration', () => {
  it('rebases backup file paths matching previousBackupsRoot and consumes marker idempotently', async () => {
    const oldBackupsRoot = path.join(oldDataRoot, 'backups')
    const newBackupsRoot = path.join(newDataRoot, 'backups')

    await createBackupRecord({
      id: 'bk-moved',
      instanceId: 'inst-1',
      filePath: path.join(oldBackupsRoot, 'inst-1', 'world.tar.gz'),
      sizeBytes: 1024,
      note: 'migrated backup',
      kind: 'manual',
      status: 'completed',
      createdBy: 'superadmin',
    })
    await createBackupRecord({
      id: 'bk-external',
      instanceId: 'inst-1',
      filePath: path.join(workDir, 'other-backups', 'keep.tar.gz'),
      sizeBytes: 512,
      note: 'unrelated path',
      kind: 'manual',
      status: 'completed',
      createdBy: 'superadmin',
    })

    const markerPath = path.join(newDataRoot, 'panel', DESKTOP_DATA_ROOT_MIGRATION_FILE)
    fs.mkdirSync(path.dirname(markerPath), { recursive: true })
    fs.writeFileSync(
      markerPath,
      JSON.stringify({
        previousDataRoot: oldDataRoot,
        previousBackupsRoot: oldBackupsRoot,
        migratedAt: new Date().toISOString(),
      }),
      'utf8',
    )

    const first = await consumeDesktopDataRootMigration(newDataRoot, newBackupsRoot)
    assert.deepEqual(first, { migrated: true, updatedBackups: 1 })
    assert.equal(fs.existsSync(markerPath), false)

    const moved = await getBackupById('bk-moved')
    assert.equal(moved?.filePath, path.join(newBackupsRoot, 'inst-1', 'world.tar.gz'))

    const external = await getBackupById('bk-external')
    assert.equal(external?.filePath, path.join(workDir, 'other-backups', 'keep.tar.gz'))

    const second = await consumeDesktopDataRootMigration(newDataRoot, newBackupsRoot)
    assert.deepEqual(second, { migrated: false, updatedBackups: 0 })
  })
})
