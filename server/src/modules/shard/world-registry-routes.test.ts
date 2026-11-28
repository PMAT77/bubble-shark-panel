import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { before, after, it } from 'node:test'
import Fastify from 'fastify'
import { eq } from 'drizzle-orm'
import { worldRegistrySchema } from '../../../../shared/contracts/world'
import { ErrorCode } from '../../../../shared/constants/error-code'
import { initDatabase, closeDatabase, createGameInstance, findUserByAccount, addUserInstanceGrants } from '../../shared/db'
import { ensureDb, nowIso } from '../../shared/db/connection'
import { userPermissions } from '../../shared/db/schema'
import { resolveClusterRoot } from '../../infra/game-adapter/dst/shard-layout'
import { WORLD_MANIFEST_FILE } from '../../infra/game-adapter/dst/world-registry'
import { registerAuthModule } from '../auth'
import { registerWorldRegistryRoutes } from './world-registry-routes'
import { createStartupTask, initializeStartupWorlds, persistStartupTask, releaseStartupTask } from '../instance/startup-state'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-world-registry-routes-'))
const app = Fastify()
let instanceId = ''; let userId = ''; let token = ''; let installPath = ''; let hiddenId = ''
async function permissions(keys: string[]) {
  const { drizzleDb } = ensureDb()
  await drizzleDb.delete(userPermissions).where(eq(userPermissions.userId, userId))
  if (keys.length) await drizzleDb.insert(userPermissions).values(keys.map(permission => ({ userId, permission, createdAt: nowIso() })))
}
before(async () => {
  await initDatabase(path.join(dir, 'test.sqlite'), path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle'), { adminUsername: 'world-reader', adminPassword: '123456', seedDevelopmentUsers: false })
  installPath = path.join(dir, 'game'); fs.mkdirSync(installPath)
  instanceId = (await createGameInstance({ nodeId: 'local-node', name: '清单测试', gameCode: '343050', status: 'stopped', installPath })).id
  hiddenId = (await createGameInstance({ nodeId: 'local-node', name: '未授权实例', gameCode: '343050', status: 'stopped', installPath })).id
  userId = (await findUserByAccount('world-reader'))!.id
  await addUserInstanceGrants(userId, [instanceId], null)
  registerAuthModule(app); registerWorldRegistryRoutes(app); await app.ready()
  token = JSON.parse((await app.inject({ method: 'POST', url: '/app/account/login', payload: { account: 'world-reader', password: '123456' } })).body).data.token
})
after(async () => { await app.close(); closeDatabase(); fs.rmSync(dir, { recursive: true, force: true }) })

it('requires authentication and world read permission independently of instance read', async () => {
  const url = `/app/instance/worlds?instanceId=${instanceId}`
  assert.notEqual(JSON.parse((await app.inject({ method: 'GET', url })).body).error, '')
  await permissions(['instance:read'])
  assert.equal(JSON.parse((await app.inject({ method: 'GET', url, headers: { token } })).body).code, ErrorCode.FORBIDDEN)
  await permissions(['world:read'])
  const result = JSON.parse((await app.inject({ method: 'GET', url, headers: { token } })).body)
  assert.equal(result.error, '')
  assert.equal(worldRegistrySchema.safeParse(result.data).success, true)
  assert.equal(result.data.source, 'legacy')
  assert.deepEqual(fs.readdirSync(installPath), [])
  assert.equal(JSON.stringify(result).includes(installPath), false)
})

it('keeps instance authorization and validates the instance selector', async () => {
  await permissions(['world:read'])
  const denied = JSON.parse((await app.inject({ method: 'GET', url: `/app/instance/worlds?instanceId=${hiddenId}`, headers: { token } })).body)
  assert.equal(denied.code, ErrorCode.FORBIDDEN)
  const invalid = JSON.parse((await app.inject({ method: 'GET', url: '/app/instance/worlds', headers: { token } })).body)
  assert.notEqual(invalid.error, '')
})

it('reports malformed metadata without rewriting it or exposing its contents', async () => {
  await permissions(['world:read'])
  const root = resolveClusterRoot(installPath); fs.mkdirSync(root, { recursive: true })
  const file = path.join(root, WORLD_MANIFEST_FILE)
  fs.writeFileSync(file, 'private-broken-metadata')
  const response = JSON.parse((await app.inject({ method: 'GET', url: `/app/instance/worlds?instanceId=${instanceId}`, headers: { token } })).body)
  assert.match(response.error, /世界清单无效/)
  assert.equal(JSON.stringify(response).includes('private-broken-metadata'), false)
  assert.equal(fs.readFileSync(file, 'utf8'), 'private-broken-metadata')
})

it('refuses legacy fallback after a managed startup when its manifest is missing', async t => {
  const file = path.join(resolveClusterRoot(installPath), WORLD_MANIFEST_FILE)
  fs.unlinkSync(file)
  const task = createStartupTask(instanceId)
  t.after(() => releaseStartupTask(task))
  initializeStartupWorlds(task, [{ id: 'master', directory: 'Master', displayName: '主世界', kind: 'surface', role: 'master', enabled: true }])
  await persistStartupTask(task)
  const response = (await app.inject({ url: `/app/instance/worlds?instanceId=${instanceId}`, headers: { token } })).json()
  assert.match(response.error, /世界清单缺失/)
  assert.equal(fs.existsSync(file), false)
})
