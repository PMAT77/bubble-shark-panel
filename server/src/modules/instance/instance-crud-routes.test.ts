import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify, { type FastifyInstance } from 'fastify'
import { registerAuthModule } from '../auth/index'
import {
  addUserInstanceGrants,
  closeDatabase,
  createGameInstance,
  findUserByAccount,
  initDatabase,
  listGameInstances,
  saveServerNode,
} from '../../shared/db/index'
import { registerInstanceCrudRoutes, clearCreateInstanceIdempotencyCacheForTest } from './instance-crud-routes'
import { cancelInstallJob } from './install-service'

function resolveSafeTestRoot(): string {
  const tmp = os.tmpdir()
  if (process.platform === 'win32' && /[\\/]users[\\/]/i.test(tmp)) {
    return fs.mkdtempSync(path.join(process.cwd(), `.bsp-crud-test-${randomUUID().slice(0, 8)}-`))
  }
  return fs.mkdtempSync(path.join(tmp, 'bsp-instance-crud-'))
}

const workDir = resolveSafeTestRoot()
const dbFilePath = path.join(workDir, 'panel.sqlite')
const instancesRoot = path.join(workDir, 'instances')
const backupsRoot = path.join(workDir, 'backups')
const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle')
const savedEnv: Record<string, string | undefined> = {}

let app: FastifyInstance
let token = ''
let adminUserId = ''

before(async () => {
  for (const key of ['DB_PATH', 'BSP_DATA_ROOT', 'BSP_STEAMCMD_ROOT', 'BSP_NATIVE_STEAMCMD_PATH', 'BSP_INSTANCES_ROOT', 'BSP_BACKUPS_ROOT', 'BSP_RUNTIME_MODE', 'BSP_INSTALL_PATH_POLICY', 'BSP_UNIT_TEST']) {
    savedEnv[key] = process.env[key]
  }
  process.env.DB_PATH = dbFilePath
  process.env.BSP_DATA_ROOT = workDir
  process.env.BSP_STEAMCMD_ROOT = path.join(workDir, 'steamcmd')
  process.env.BSP_NATIVE_STEAMCMD_PATH = path.join(workDir, 'steamcmd', 'runtime', process.platform === 'win32' ? 'steamcmd.exe' : 'steamcmd.sh')
  process.env.BSP_INSTANCES_ROOT = instancesRoot
  process.env.BSP_BACKUPS_ROOT = backupsRoot
  process.env.BSP_RUNTIME_MODE = 'desktop'
  process.env.BSP_INSTALL_PATH_POLICY = 'instances-root'
  process.env.BSP_UNIT_TEST = '1'
  fs.mkdirSync(instancesRoot, { recursive: true })
  fs.mkdirSync(backupsRoot, { recursive: true })

  await initDatabase(dbFilePath, migrationsFolder, {
    adminUsername: 'crudadmin',
    adminPassword: 'Password123!',
    seedDevelopmentUsers: false,
  })
  await saveServerNode({
    id: 'local-node',
    name: 'Local Node',
    host: '127.0.0.1',
    sshPort: 22,
    status: 'online',
  })

  const admin = await findUserByAccount('crudadmin')
  assert.ok(admin)
  adminUserId = admin.id

  clearCreateInstanceIdempotencyCacheForTest()
  app = Fastify({ logger: false })
  registerAuthModule(app)
  registerInstanceCrudRoutes(app)
  await app.ready()

  const loginRes = await app.inject({
    method: 'POST',
    url: '/app/account/login',
    payload: { account: 'crudadmin', password: 'Password123!' },
  })
  token = (loginRes.json() as { data: { token: string } }).data.token
})

after(async () => {
  const remaining = await listGameInstances().catch(() => [])
  for (const inst of remaining) {
    await cancelInstallJob(inst.id).catch(() => {})
  }
  clearCreateInstanceIdempotencyCacheForTest()
  await app?.close()
  closeDatabase()
  fs.rmSync(workDir, { recursive: true, force: true })
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('instance CRUD duplicate guards and shared directory delete protection', () => {
  it('deduplicates concurrent create requests with the same requestId', async () => {
    const installPath = path.join(instancesRoot, 'idempotent-world')
    const payload = {
      nodeId: 'local-node',
      name: 'IdempotentWorld',
      gameCode: '343050',
      requestId: 'req-same-1',
      installPath,
    }
    const [resA, resB] = await Promise.all([
      app.inject({ method: 'POST', url: '/app/instance/create', headers: { token }, payload }),
      app.inject({ method: 'POST', url: '/app/instance/create', headers: { token }, payload }),
    ])
    const bodyA = resA.json() as { error: string, data?: { id: string } }
    const bodyB = resB.json() as { error: string, data?: { id: string } }
    assert.equal(bodyA.error, '')
    assert.equal(bodyB.error, '')
    assert.ok(bodyA.data?.id)
    assert.equal(bodyA.data?.id, bodyB.data?.id)

    const all = await listGameInstances({ nodeId: 'local-node' })
    assert.equal(all.filter(item => item.name === 'IdempotentWorld').length, 1)
    await cancelInstallJob(bodyA.data!.id).catch(() => {})
  })

  it('rejects duplicate names (case-insensitive) and same/nested install paths on the same node', async () => {
    const dupNameRes = await app.inject({
      method: 'POST',
      url: '/app/instance/create',
      headers: { token },
      payload: {
        nodeId: 'local-node',
        name: 'idempotentworld',
        gameCode: '343050',
        requestId: 'req-dup-name',
        installPath: path.join(instancesRoot, 'other-dir'),
      },
    })
    assert.match((dupNameRes.json() as { error: string }).error, /已存在/)

    const samePathRes = await app.inject({
      method: 'POST',
      url: '/app/instance/create',
      headers: { token },
      payload: {
        nodeId: 'local-node',
        name: 'DifferentNameSameDir',
        gameCode: '343050',
        requestId: 'req-same-path',
        installPath: path.join(instancesRoot, 'idempotent-world'),
      },
    })
    assert.match((samePathRes.json() as { error: string }).error, /已被实例/)

    const nestedPathRes = await app.inject({
      method: 'POST',
      url: '/app/instance/create',
      headers: { token },
      payload: {
        nodeId: 'local-node',
        name: 'NestedChildWorld',
        gameCode: '343050',
        requestId: 'req-nested-path',
        installPath: path.join(instancesRoot, 'idempotent-world', 'child'),
      },
    })
    assert.match((nestedPathRes.json() as { error: string }).error, /包含关系/)
  })

  it('preserves physical directory when deleting one of two legacy instances sharing the same installPath', async () => {
    const sharedDir = path.join(instancesRoot, 'legacy-shared')
    const sentinelFile = path.join(sharedDir, 'save-sentinel.txt')
    fs.mkdirSync(sharedDir, { recursive: true })
    fs.writeFileSync(sentinelFile, 'keep-me', 'utf8')

    const instA = await createGameInstance({
      nodeId: 'local-node',
      name: 'LegacySharedA',
      gameCode: '343050',
      status: 'stopped',
      installPath: sharedDir,
    })
    const instB = await createGameInstance({
      nodeId: 'local-node',
      name: 'LegacySharedB',
      gameCode: '343050',
      status: 'stopped',
      installPath: sharedDir,
    })
    await addUserInstanceGrants(adminUserId, [instA.id, instB.id], adminUserId)

    const delARes = await app.inject({
      method: 'POST',
      url: '/app/instance/delete',
      headers: { token },
      payload: { id: instA.id },
    })
    assert.equal((delARes.json() as { error: string }).error, '')
    assert.equal(fs.existsSync(sentinelFile), true, '删除重复记录时不得误删共享物理目录')

    const delBRes = await app.inject({
      method: 'POST',
      url: '/app/instance/delete',
      headers: { token },
      payload: { id: instB.id },
    })
    assert.equal((delBRes.json() as { error: string }).error, '')
    assert.equal(fs.existsSync(sharedDir), false, '删除最后一个引用后应正常清理物理目录')
  })
})
