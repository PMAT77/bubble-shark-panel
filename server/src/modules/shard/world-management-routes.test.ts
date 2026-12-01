import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, it, type TestContext } from 'node:test'
import Fastify from 'fastify'
import { eq } from 'drizzle-orm'
import { getContainerRuntime } from '../../infra/container'
import { ensureDstCavesShardConfig, ensureDstClusterConfig } from '../../infra/game-adapter/dst/cluster-config'
import { resolveClusterRoot } from '../../infra/game-adapter/dst/shard-layout'
import { readServerIni } from '../../infra/game-adapter/dst/server-ini'
import { extractArchive } from '../../infra/backup/archive'
import { readInstanceWorldRegistry, WORLD_MANIFEST_FILE } from '../../infra/game-adapter/dst/world-registry'
import { ErrorCode } from '../../../../shared/constants/error-code'
import { addUserInstanceGrants, closeDatabase, createGameInstance, deleteGameInstanceById, findUserByAccount, initDatabase } from '../../shared/db'
import { ensureDb, nowIso } from '../../shared/db/connection'
import { userPermissions } from '../../shared/db/schema'
import { beginInstanceContentActivity } from '../../shared/instance-content/operation'
import { registerAuthModule } from '../auth'
import { registerWorldManagementRoutes } from './world-management-routes'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-world-add-'))
const app = Fastify()
const session = '26433BABC3729EE1'
const originalId = '3443016459'
let token: string
let userId: string

before(async () => {
  process.env.DB_PATH = path.join(temp, 'db.sqlite')
  process.env.BSP_BACKUPS_ROOT = path.join(temp, 'backups')
  await initDatabase(process.env.DB_PATH, path.resolve('server/drizzle'), { adminUsername: 'world-admin', adminPassword: '123456', seedDevelopmentUsers: false })
  userId = (await findUserByAccount('world-admin'))!.id
  registerAuthModule(app)
  registerWorldManagementRoutes(app)
  token = (await app.inject({ method: 'POST', url: '/app/account/login', payload: { account: 'world-admin', password: '123456' } })).json().data.token
})
after(async () => {
  await app.close()
  closeDatabase()
  fs.rmSync(temp, { recursive: true, force: true })
})

async function setPermissions(keys: string[]) {
  const { drizzleDb } = ensureDb()
  await drizzleDb.delete(userPermissions).where(eq(userPermissions.userId, userId))
  if (keys.length) await drizzleDb.insert(userPermissions).values(keys.map(permission => ({ userId, permission, createdAt: nowIso() })))
}

function gameLog(gameId: string, sessionId = session, name = 'Caves') {
  return [
    `[00:00:04]: Loading world: session/${sessionId}/0000000001\t`,
    '[00:00:19]: About to start a shard with these settings:',
    `[00:00:19]:   ShardName: ${name}`,
    `[00:00:19]:   ShardID: ${gameId}`,
    '[00:00:19]:   ShardRole: SECONDARY',
  ].join('\n')
}

async function legacyRoom(t: TestContext) {
  const install = fs.mkdtempSync(path.join(temp, 'game-'))
  ensureDstClusterConfig(install, { gamePort: 11006 })
  ensureDstCavesShardConfig(install, 11006)
  const root = resolveClusterRoot(install)
  const clusterIni = path.join(root, 'cluster.ini')
  fs.writeFileSync(clusterIni, fs.readFileSync(clusterIni, 'utf8').replace('shard_enabled = false', 'shard_enabled = true'))
  const caves = path.join(root, 'Caves')
  const ini = path.join(caves, 'server.ini')
  const player = path.join(caves, 'save', 'session', session, 'test-player', '0000000001')
  fs.mkdirSync(path.dirname(player), { recursive: true })
  fs.writeFileSync(player, 'existing player inventory')
  fs.writeFileSync(path.join(caves, 'save', 'shardindex'), `KLEI     1 return {session_id="${session}"}`)
  const instance = await createGameInstance({ nodeId: 'local-node', name: '双世界', gameCode: '343050', installPath: install, status: 'stopped' })
  await addUserInstanceGrants(userId, [instance.id], null)
  t.mock.method(getContainerRuntime(), 'findByName', async () => undefined)
  t.after(() => deleteGameInstanceById(instance.id))
  const requestId = randomUUID()
  const add = async () => (await app.inject({ method: 'POST', url: '/app/instance/worlds/add', headers: { token },
    payload: { instanceId: instance.id, requestId, kind: 'surface', displayName: '地上2', preset: 'SURVIVAL_TOGETHER' } })).json()
  return { add, root, caves, ini, player, install, instanceId: instance.id, requestId }
}

it('returns a retryable busy response for pairing before reading or changing worlds', async t => {
  const room = await legacyRoom(t)
  const endpoint = { id: '1', session, destination: null, receives: null, automatic: false }
  const pair = () => app.inject({
    method: 'PUT',
    url: '/app/instance/worlds/portals/pair',
    headers: { token },
    payload: { instanceId: room.instanceId, from: { ...endpoint, worldId: 'master' }, to: { ...endpoint, worldId: 'caves' } },
  })

  const release = beginInstanceContentActivity(room.instanceId)
  try {
    assert.equal((await pair()).json().code, ErrorCode.INSTANCE_CONTENT_BUSY)
  } finally {
    release()
  }
  assert.match((await pair()).json().error, /先将实例纳入世界管理/)
})

it('requires world:write for the unpair endpoint', async t => {
  const room = await legacyRoom(t)
  const endpoint = { id: '1', session, destination: '7', receives: '1', automatic: false }
  const payload = { instanceId: room.instanceId,
    from: { ...endpoint, worldId: 'master' },
    to: { ...endpoint, id: '7', worldId: 'caves', destination: '1', receives: '7' },
  }

  await setPermissions(['world:read'])
  const denied = await app.inject({ method: 'PUT', url: '/app/instance/worlds/portals/unpair', headers: { token }, payload })
  assert.equal(denied.json().code, ErrorCode.FORBIDDEN)
  await setPermissions(['world:read', 'world:write'])
})

it('adds a second surface to a saved legacy room using the original cave identity', async t => {
  const room = await legacyRoom(t)
  // DST can log its own startup settings more than once in the same session.
  fs.writeFileSync(path.join(room.caves, 'server_log.txt'), [gameLog(originalId), gameLog(originalId)].join('\n'))
  assert.equal(readServerIni(fs.readFileSync(room.ini, 'utf8')).shardId, null)
  const result = await room.add()
  assert.equal(result.error, '')
  assert.equal(readServerIni(fs.readFileSync(room.ini, 'utf8')).shardId, originalId)
  assert.equal(fs.readFileSync(room.player, 'utf8'), 'existing player inventory')
  assert.equal(readInstanceWorldRegistry(room.instanceId, room.install).worlds.length, 3)
  assert.ok(fs.existsSync(path.join(room.root, WORLD_MANIFEST_FILE)))
  assert.equal((await room.add()).data.changed, false)
  const backups = path.join(temp, 'backups', room.instanceId)
  const archives = fs.readdirSync(backups)
  assert.equal(archives.length, 1)
  const unpacked = fs.mkdtempSync(path.join(temp, 'backup-'))
  await extractArchive(path.join(backups, archives[0]!), unpacked)
  const archivedCaves = path.join(resolveClusterRoot(unpacked), 'Caves')
  assert.equal(readServerIni(fs.readFileSync(path.join(archivedCaves, 'server.ini'), 'utf8')).shardId, null)
  assert.equal(fs.readFileSync(path.join(archivedCaves, path.relative(room.caves, room.player)), 'utf8'), 'existing player inventory')
})

it('previews an imported secondary without writes and restores its ID from a rotated log when adopted', async t => {
  const room = await legacyRoom(t)
  const folder = 'OldCaves'
  const imported = path.join(room.root, folder)
  fs.renameSync(room.caves, imported)
  const logDir = path.join(imported, 'backup', 'server_log')
  fs.mkdirSync(logDir, { recursive: true })
  fs.writeFileSync(path.join(logDir, 'server_log_2026-11-26-17-00-02.txt'), gameLog(originalId))
  fs.writeFileSync(path.join(imported, 'server_log.txt'), gameLog('899', 'BAAAAAAAAAAAAAAD'))
  const ini = path.join(imported, 'server.ini')
  const before = fs.readFileSync(ini, 'utf8')
  const adopt = async (suffix: string) => (await app.inject({ method: 'POST', url: '/app/instance/worlds/adopt' + suffix, headers: { token },
    payload: { instanceId: room.instanceId, directory: folder } })).json()
  assert.equal((await adopt('/preview')).error, '')
  assert.equal(fs.readFileSync(ini, 'utf8'), before)
  assert.equal(fs.existsSync(path.join(room.root, WORLD_MANIFEST_FILE)), false)
  assert.equal((await adopt('')).error, '')
  assert.equal(readServerIni(fs.readFileSync(ini, 'utf8')).shardId, originalId)
  assert.equal(fs.readFileSync(path.join(imported, path.relative(room.caves, room.player)), 'utf8'), 'existing player inventory')
})

it('preserves a saved cave when the only evidence is stale, from another shard, or conflicting', async t => {
  const room = await legacyRoom(t)
  const log = path.join(room.caves, 'server_log.txt')
  const ini = fs.readFileSync(room.ini, 'utf8')
  for (const evidence of [gameLog('7', 'BAAAAAAAAAAAAAAD'), gameLog('7', session, 'Other'), '[00:00:19]:   ShardID: 7', gameLog('7').replace('SECONDARY', 'MASTER')]) {
    fs.writeFileSync(log, evidence)
    assert.match((await room.add()).error, /Caves.*原备份.*Caves\/server\.ini/)
  }
  fs.writeFileSync(log, gameLog('7') + '\n' + gameLog('8'))
  assert.match((await room.add()).error, /同一存档.*不同的分片 ID/)
  const logDir = path.join(room.caves, 'backup', 'server_log')
  fs.mkdirSync(logDir, { recursive: true })
  fs.writeFileSync(path.join(logDir, 'server_log_2026-11-26-17-00-02.txt'), gameLog('8'))
  fs.writeFileSync(log, gameLog('7'))
  assert.match((await room.add()).error, /同一存档.*不同的分片 ID/)
  fs.unlinkSync(log)
  fs.writeFileSync(path.join(logDir, 'server_log_2026-11-26-17-00-02.txt'), gameLog('1'))
  assert.match((await room.add()).error, /与其他世界重复/)
  assert.equal(fs.readFileSync(room.ini, 'utf8'), ini)
  assert.equal(fs.readFileSync(room.player, 'utf8'), 'existing player inventory')
  assert.equal(fs.existsSync(path.join(room.root, WORLD_MANIFEST_FILE)), false)
  assert.equal(fs.existsSync(path.join(room.root, 'World-' + room.requestId)), false)
  assert.equal(fs.existsSync(path.join(temp, 'backups', room.instanceId)), false)
})

it('assigns different IDs to ungenerated worlds with only mod settings and keeps those settings intact', async t => {
  const room = await legacyRoom(t)
  const save = path.join(room.caves, 'save')
  fs.rmSync(save, { recursive: true })
  fs.mkdirSync(path.join(save, 'mod_config_data'), { recursive: true })
  const config = path.join(save, 'mod_config_data', 'test-mod')
  fs.writeFileSync(config, 'keep')
  assert.equal((await room.add()).error, '')
  const registered = readInstanceWorldRegistry(room.instanceId, room.install).worlds.filter(world => world.role === 'secondary')
  assert.ok(registered.every(world => world.gameShardId && world.gameShardId !== '1'))
  assert.equal(new Set(registered.map(world => world.gameShardId)).size, 2)
  assert.equal(fs.readFileSync(config, 'utf8'), 'keep')
})

it('rolls back the recovered ID and new directory on an interrupted manifest commit, then allows retry', async t => {
  const room = await legacyRoom(t)
  fs.writeFileSync(path.join(room.caves, 'server_log.txt'), gameLog(originalId))
  const before = fs.readFileSync(room.ini, 'utf8') + '\n[EXTENSION]\n; keep this setting\ncustom = yes\n'
  fs.writeFileSync(room.ini, before)
  const manifest = path.join(room.root, WORLD_MANIFEST_FILE)
  const realRename = fs.renameSync
  const interrupted = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === manifest) throw new Error('fixture: interrupted manifest write')
    realRename(from, to)
  })
  assert.match((await room.add()).error, /interrupted manifest write/)
  assert.equal(fs.readFileSync(room.ini, 'utf8'), before)
  assert.equal(fs.existsSync(path.join(room.root, 'World-' + room.requestId)), false)
  assert.equal(fs.existsSync(manifest), false)
  interrupted.mock.restore()
  assert.equal((await room.add()).error, '')
  assert.match(fs.readFileSync(room.ini, 'utf8'), /; keep this setting\ncustom = yes/)
  assert.equal(fs.readFileSync(room.player, 'utf8'), 'existing player inventory')
})
