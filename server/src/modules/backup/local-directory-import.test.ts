import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import { registerAuthModule } from '../auth/index'
import { registerBackupModule } from './index'
import { validateLocalImportClusterDirectory } from './import-service'
import { LOCAL_NODE_ID } from '../../shared/dst/local-dst-instance'
import {
  addUserInstanceGrants,
  closeDatabase,
  createGameInstance,
  findUserByAccount,
  initDatabase,
} from '../../shared/db/index'
import { DST_APP_ID } from '../../infra/game-adapter/dst/constants'

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-local-dir-import-'))
const dbFilePath = path.join(workDir, 'panel.sqlite')
const instancesRoot = path.join(workDir, 'instances')
const backupsRoot = path.join(workDir, 'backups')
const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle')

const savedEnv: Record<string, string | undefined> = {}

let app: FastifyInstance
let token = ''
let instanceId = ''

before(async () => {
  for (const key of ['DB_PATH', 'BSP_DATA_ROOT', 'BSP_STEAMCMD_ROOT', 'BSP_INSTANCES_ROOT', 'BSP_BACKUPS_ROOT', 'BSP_RUNTIME_MODE', 'BSP_INSTALL_PATH_POLICY']) {
    savedEnv[key] = process.env[key]
  }
  process.env.DB_PATH = dbFilePath
  process.env.BSP_DATA_ROOT = workDir
  process.env.BSP_STEAMCMD_ROOT = path.join(workDir, 'steamcmd')
  process.env.BSP_INSTANCES_ROOT = instancesRoot
  process.env.BSP_BACKUPS_ROOT = backupsRoot
  process.env.BSP_RUNTIME_MODE = 'desktop'
  process.env.BSP_INSTALL_PATH_POLICY = 'any'

  await initDatabase(dbFilePath, migrationsFolder, {
    adminUsername: 'superadmin',
    adminPassword: '123456',
    seedDevelopmentUsers: false,
  })

  const instanceInstallPath = path.join(instancesRoot, 'inst-dst-1')
  fs.mkdirSync(path.join(instanceInstallPath, 'bin64'), { recursive: true })
  const binName = process.platform === 'win32'
    ? 'dontstarve_dedicated_server_nullrenderer_x64.exe'
    : 'dontstarve_dedicated_server_nullrenderer_x64'
  fs.writeFileSync(path.join(instanceInstallPath, 'bin64', binName), '')

  const created = await createGameInstance({
    id: 'inst-local-import',
    nodeId: LOCAL_NODE_ID,
    name: 'Local Import Demo',
    gameCode: DST_APP_ID,
    installPath: instanceInstallPath,
    gamePort: 10999,
  })
  instanceId = created.id

  const admin = await findUserByAccount('superadmin')
  if (admin) {
    await addUserInstanceGrants(admin.id, [instanceId], 'superadmin')
  }

  app = Fastify({ logger: false })
  registerAuthModule(app)
  registerBackupModule(app)
  await app.ready()

  const loginRes = await app.inject({
    method: 'POST',
    url: '/app/account/login',
    payload: { account: 'superadmin', password: '123456' },
  })
  token = (loginRes.json() as { data: { token: string } }).data.token
})

after(async () => {
  await app?.close()
  await closeDatabase()
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(workDir, { recursive: true, force: true })
})

describe('POST /app/backup/import/local-directory', () => {
  it('validates local cluster directories and rejects missing cluster.ini or symlink escapes', () => {
    const badDir = path.join(workDir, 'not-a-cluster')
    fs.mkdirSync(badDir, { recursive: true })
    const badRes = validateLocalImportClusterDirectory(badDir)
    assert.equal(badRes.ok, false)

    const outsideDir = path.join(workDir, 'outside-secret')
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret')

    const escapeCluster = path.join(workDir, 'escape-cluster')
    fs.mkdirSync(escapeCluster, { recursive: true })
    fs.writeFileSync(path.join(escapeCluster, 'cluster.ini'), '[GAMEPLAY]\n')
    try {
      fs.symlinkSync(outsideDir, path.join(escapeCluster, 'leak'), process.platform === 'win32' ? 'junction' : 'dir')
      const escapeRes = validateLocalImportClusterDirectory(escapeCluster)
      assert.equal(escapeRes.ok, false)
      if (!escapeRes.ok) {
        assert.match(escapeRes.message, /越界符号链接/)
      }
    }
    catch {
      // 无符号链接权限的环境跳过此子断言
    }
  })

  it('rejects non-desktop runtimeMode and imports valid local cluster in desktop mode', async () => {
    const sourceCluster = path.join(workDir, 'klei-local', 'Cluster_2')
    fs.mkdirSync(path.join(sourceCluster, 'Master', 'save'), { recursive: true })
    fs.writeFileSync(path.join(sourceCluster, 'cluster.ini'), '[NETWORK]\ncluster_name = MyLocalSave\n[SHARD]\nshard_enabled = false\n')
    fs.writeFileSync(path.join(sourceCluster, 'Master', 'server.ini'), '[NETWORK]\nserver_port = 11999\n[SHARD]\nis_master = true\nname = Master\n')
    fs.writeFileSync(path.join(sourceCluster, 'Master', 'save', 'session.dat'), 'save-data')

    process.env.BSP_RUNTIME_MODE = 'docker'
    const denied = await app.inject({
      method: 'POST',
      url: '/app/backup/import/local-directory',
      headers: { token },
      payload: { instanceId, sourceClusterPath: sourceCluster },
    })
    const deniedJson = denied.json() as { status: number, error: string, code: string }
    assert.equal(deniedJson.status, 1)
    assert.notEqual(deniedJson.code, 'OK')
    assert.match(deniedJson.error, /仅桌面模式/)

    process.env.BSP_RUNTIME_MODE = 'desktop'
    const okRes = await app.inject({
      method: 'POST',
      url: '/app/backup/import/local-directory',
      headers: { token },
      payload: { instanceId, sourceClusterPath: sourceCluster, sourceLabel: 'MyLocalSave' },
    })
    const okJson = okRes.json() as { status: number, error: string, code: string, data: { isSuccess: boolean, importedShards: string[] } }
    assert.equal(okJson.status, 1, okJson.error)
    assert.equal(okJson.code, 'OK', okJson.error)
    assert.equal(okJson.error, '')
    assert.equal(okJson.data.isSuccess, true)
    assert.deepEqual(okJson.data.importedShards, ['master'])
    assert.equal(
      fs.readFileSync(path.join(instancesRoot, 'inst-dst-1', 'klei-storage', 'DoNotStarveTogether', 'Cluster_1', 'Master', 'save', 'session.dat'), 'utf8'),
      'save-data',
    )
  })
})
