import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, it } from 'node:test'
import Fastify from 'fastify'
import { registerAuthModule } from '../auth/index'
import { registerModModule } from './index'
import { closeDatabase, initDatabase, createGameInstance, createUserRecord, replaceUserPermissions, addUserInstanceGrants, getInstanceModByWorkshopId, upsertInstanceMod } from '../../shared/db/index'
import { hashPassword } from '../../shared/db/connection'
import { withInstanceContentOperation } from '../../shared/instance-content/operation'
import { registerInstanceContentRouteGuards } from '../../shared/instance-content/routes'
import { getModAccessStatus } from './mod-access-service'
import { observeSteamAccess } from '../../infra/game-adapter/dst/steam-access-observation'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-mod-access-'))
const app = Fastify()
const originalFetch = globalThis.fetch
let networkRequests = 0
let token = ''
before(async () => {
  await initDatabase(path.join(root, 'db.sqlite'), path.resolve('server/drizzle'), { seedDevelopmentUsers: false })
  const installPath = path.join(root, 'instance')
  fs.mkdirSync(installPath)
  await createGameInstance({ id: 'access-instance', nodeId: 'local-node', name: 'Access test', gameCode: '343050', status: 'stopped', installPath })
  await createUserRecord({ id: 'access-reader', account: 'reader', passwordHash: hashPassword('123456'), status: 1, avatar: '', email: '', mustChangePassword: false })
  await replaceUserPermissions('access-reader', ['mod:read'])
  await addUserInstanceGrants('access-reader', ['access-instance'], null)
  globalThis.fetch = async () => { networkRequests += 1; throw new Error('offline fixture') }
  registerAuthModule(app)
  registerInstanceContentRouteGuards(app)
  registerModModule(app)
  const login = await app.inject({ method: 'POST', url: '/app/account/login', payload: { account: 'reader', password: '123456' } })
  token = JSON.parse(login.body).data.token
})

it('returns the subscribed Mod list during a competing content operation and calibrates it after release', async () => {
  const instanceId = 'access-instance'
  const workshopId = '1234'
  await upsertInstanceMod({ instanceId, workshopId, name: 'Existing Mod', enabled: false, loadOrder: 0 })
  let release!: () => void
  const operation = withInstanceContentOperation(instanceId, () => new Promise<void>(resolve => { release = resolve }))
  const url = `/app/instances/${instanceId}/mods`
  try {
    const beforeRequests = networkRequests
    const response = await app.inject({ url: url + '?enrich=previews,ratings', headers: { token } })
    const body = response.json()
    assert.equal(body.error, '')
    assert.deepEqual(body.data.mods.map((mod: { workshopId: string }) => mod.workshopId), [workshopId])
    assert.equal(networkRequests, beforeRequests)
    assert.equal((await getInstanceModByWorkshopId(instanceId, workshopId))?.installStatus, 'ready')
    assert.ok((await app.inject({ url })).json().error)
    const write = await app.inject({ method: 'POST', url: url + '/download-queue/start', headers: { token }, payload: { retryFailed: false } })
    assert.match(write.json().error, /正在执行文件操作/)
  } finally {
    release()
    await operation
  }
  const body = (await app.inject({ url, headers: { token } })).json()
  assert.equal(body.error, '')
  assert.equal(body.data.mods[0].installStatus, 'pending')
})
after(async () => {
  await app.close()
  globalThis.fetch = originalFetch
  closeDatabase()
  fs.rmSync(root, { recursive: true, force: true })
})
it('allows a scoped reader to observe without probing, rejects ungranted instances and writes', async () => {
  const beforeRequests = networkRequests
  const response = await app.inject({ url: '/app/instances/access-instance/mods/access-status', headers: { token } })
  const body = JSON.parse(response.body)
  assert.equal(body.error, '')
  assert.equal(body.data.files.status, 'unknown')
  assert.equal(networkRequests, beforeRequests)
  const denied = await app.inject({ url: '/app/instances/ungranted/mods/access-status', headers: { token } })
  assert.ok(JSON.parse(denied.body).error)
  const write = await app.inject({ method: 'POST', url: '/app/instances/access-instance/mods/download-queue/start', headers: { token }, payload: { retryFailed: false } })
  assert.ok(JSON.parse(write.body).error)
})
it('keeps the Mod list and passive access probe errors distinct for a missing installation', async () => {
  const instanceId = 'missing-install'
  await createGameInstance({ id: instanceId, nodeId: 'local-node', name: 'Missing', gameCode: '343050', status: 'stopped', installPath: path.join(root, instanceId) })
  await addUserInstanceGrants('access-reader', [instanceId], null)
  const url = `/app/instances/${instanceId}/mods`
  const list = (await app.inject({ url, headers: { token } })).json()
  const access = (await app.inject({ url: url + '/access-status', headers: { token } })).json()
  assert.equal(list.error, '实例安装目录不存在，请先完成安装')
  assert.equal(access.error, '实例安装目录不存在，请先在实例管理中完成安装')
  assert.equal(fs.existsSync(path.join(root, instanceId)), false)
})
it('exposes independent outcomes and safe configuration booleans without credentials', () => {
  const keys = ['BSP_STEAM_HTTP_PROXY', 'BSP_STEAMCMD_HTTP_PROXY', 'BSP_STEAM_RELAY_TOKEN', 'BSP_STEAM_WEBAPI_KEY']
  const saved = keys.map(key => process.env[key])
  try {
    process.env.BSP_STEAM_HTTP_PROXY = 'http://name:secret-password@proxy.invalid:7890'
    process.env.BSP_STEAMCMD_HTTP_PROXY = 'http://name:secret-password@proxy.invalid:7890'
    process.env.BSP_STEAM_RELAY_TOKEN = 'secret-token'
    process.env.BSP_STEAM_WEBAPI_KEY = 'secret-key'
    observeSteamAccess('market', { status: 'success', message: '市场列表请求成功' })
    observeSteamAccess('files', { status: 'failed', message: '本次文件下载失败' }, 'access-instance')
    const data = getModAccessStatus('access-instance')
    assert.equal(data.market.status, 'success')
    assert.equal(data.files.status, 'failed')
    assert.equal(data.configuration.httpProxyConfigured, true)
    assert.equal(data.configuration.steamcmdProxyConfigured, true)
    assert.doesNotMatch(JSON.stringify(data), /secret-password|secret-token|secret-key|proxy\.invalid/)
  }
  finally { keys.forEach((key, index) => { if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index] }) }
})
