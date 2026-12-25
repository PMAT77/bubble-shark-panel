import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify, { type FastifyInstance } from 'fastify'
import { closeDatabase, initDatabase } from '../../shared/db/index'
import { registerAuthModule } from '../auth/index'
import { registerBackupModule } from './index'

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-backup-auth-guard-'))
const dbFilePath = path.join(workDir, 'bubblesharkpanel.sqlite')
const uploadRoot = path.join(workDir, 'uploads')
const backupsRoot = path.join(workDir, 'backups')
const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle')

process.env.DB_PATH = dbFilePath
process.env.BSP_SAVE_IMPORT_ROOT = uploadRoot
process.env.BSP_BACKUPS_ROOT = backupsRoot

let app: FastifyInstance

before(async () => {
  fs.mkdirSync(uploadRoot, { recursive: true })
  fs.mkdirSync(backupsRoot, { recursive: true })
  await initDatabase(dbFilePath, migrationsFolder, {
    adminUsername: 'superadmin',
    adminPassword: '123456',
    seedDevelopmentUsers: false,
  })
  app = Fastify({ logger: false })
  registerAuthModule(app)
  registerBackupModule(app)
  await app.ready()
})

after(async () => {
  await app.close()
  closeDatabase()
  fs.rmSync(workDir, { recursive: true, force: true })
})

describe('backup auth guard hardening', () => {
  it('未登录上传 application/octet-stream 必须直接 401 且不在临时目录留下任何文件', async () => {
    const res1 = await app.inject({
      method: 'POST',
      url: '/app/instance/backup/import/upload?fileName=evil.zip',
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.alloc(1024, 0x41),
    })
    assert.equal(res1.statusCode, 401)
    assert.deepEqual(fs.readdirSync(uploadRoot), [])

    const res2 = await app.inject({
      method: 'POST',
      url: '/app/system/db/backup/import?fileName=evil.sqlite',
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.alloc(1024, 0x42),
    })
    assert.equal(res2.statusCode, 401)
    assert.deepEqual(fs.readdirSync(uploadRoot), [])
  })

  it('未登录调用 download/delete/restore 不得泄露备份记录是否存在', async () => {
    const download = await app.inject({
      method: 'POST',
      url: '/app/instance/backup/download',
      payload: { backupId: 'not-exist' },
    })
    assert.equal(download.statusCode, 401)

    const del = await app.inject({
      method: 'POST',
      url: '/app/instance/backup/delete',
      payload: { backupId: 'not-exist' },
    })
    const delBody = JSON.parse(del.body) as { status: number, code: string }
    assert.equal(delBody.status, 0)
    assert.equal(delBody.code, 'AUTH_UNAUTHORIZED')

    const restore = await app.inject({
      method: 'POST',
      url: '/app/instance/backup/restore',
      payload: { backupId: 'not-exist' },
    })
    const restoreBody = JSON.parse(restore.body) as { status: number, code: string }
    assert.equal(restoreBody.status, 0)
    assert.equal(restoreBody.code, 'AUTH_UNAUTHORIZED')
  })
})
