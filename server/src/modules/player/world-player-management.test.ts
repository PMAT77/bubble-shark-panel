import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { before, after, it, type TestContext } from 'node:test'
import Fastify from 'fastify'
import { eq } from 'drizzle-orm'
import { ErrorCode } from '../../../../shared/constants/error-code'
import { playerOnlineRosterSchema } from '../../../../shared/contracts/player'
import type { WorldDefinition } from '../../../../shared/contracts/world'
import { getContainerRuntime, type ContainerRef } from '../../infra/container'
import { buildShardContainerName } from '../../infra/container/naming'
import { buildServerIni, defaultMasterServerIniFields, defaultCavesServerIniFields } from '../../infra/game-adapter/dst/server-ini'
import { ensureDstClusterConfig, ensureDstCavesShardConfig } from '../../infra/game-adapter/dst/cluster-config'
import { resolveClusterRoot } from '../../infra/game-adapter/dst/shard-layout'
import { WORLD_MANIFEST_FILE } from '../../infra/game-adapter/dst/world-registry'
import { buildDstConnectInfo } from '../../infra/game-adapter/dst/direct-connect'
import { collectPlayerNameHintsFromGameLogs } from '../../infra/game-adapter/dst/player-name-hints'
import { registerDstContainerCommandPort } from '../../shared/instance/dst-container-command-port'
import { instanceConsoleLogStore as logs } from '../../shared/instance-runtime/console-log-store'
import { initDatabase, closeDatabase, createGameInstance, deleteGameInstanceById, findUserByAccount, addUserInstanceGrants } from '../../shared/db'
import { ensureDb, nowIso } from '../../shared/db/connection'
import { userPermissions } from '../../shared/db/schema'
import { registerAuthModule } from '../auth'
import { registerConsoleModule } from '../console'
import { registerPlayerModule } from './index'
import { isInstanceContainerRunning, readRecentInstanceContainerLogLines, sendInstanceContainerCommand } from '../instance/container-lifecycle'
import { getPlayerSummaries } from '../instance/dst-summary'

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-world-players-'))
let userId = ''
before(async () => {
  process.env.BSP_UNIT_TEST = '1'
  process.env.BSP_DST_CONNECT_HOST = '127.0.0.1'
  await initDatabase(path.join(directory, 'test.sqlite'), path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle'), { adminUsername: 'world-admin', adminPassword: '123456', seedDevelopmentUsers: false })
  userId = (await findUserByAccount('world-admin'))!.id
  registerDstContainerCommandPort({ isInstanceContainerRunning, readRecentInstanceContainerLogLines, sendInstanceContainerCommand })
})
after(() => { closeDatabase(); fs.rmSync(directory, { recursive: true, force: true }) })

async function permissions(keys: string[]) {
  const { drizzleDb } = ensureDb()
  await drizzleDb.delete(userPermissions).where(eq(userPermissions.userId, userId))
  if (keys.length) await drizzleDb.insert(userPermissions).values(keys.map(permission => ({ userId, permission, createdAt: nowIso() })))
}

async function fixture(t: TestContext, customPrimary = false) {
  const app = Fastify()
  const install = fs.mkdtempSync(path.join(directory, 'game-'))
  ensureDstClusterConfig(install, { gamePort: 21001 }); ensureDstCavesShardConfig(install, 21001)
  const root = resolveClusterRoot(install)
  const primaryId = customPrimary ? 'origin' : 'master'
  if (customPrimary) fs.renameSync(path.join(root, 'Master'), path.join(root, 'Origin'))
  const worlds: WorldDefinition[] = [
    { id: primaryId, directory: customPrimary ? 'Origin' : 'Master', displayName: '主世界', kind: 'surface', role: 'master', enabled: true },
    { id: 'caves', directory: 'Caves', displayName: '洞穴', kind: 'caves', role: 'secondary', enabled: true },
    { id: 'forest', directory: 'Forest', displayName: '第二地上', kind: 'surface', role: 'secondary', enabled: true },
    { id: 'asleep', directory: 'Asleep', displayName: '停用世界', kind: 'caves', role: 'secondary', enabled: false },
  ]
  for (const [index, world] of worlds.entries()) {
    const dir = path.join(root, world.directory); fs.mkdirSync(dir, { recursive: true })
    const fields = defaultMasterServerIniFields(21001 + index * 5)
    fs.writeFileSync(path.join(dir, 'server.ini'), buildServerIni(world.role === 'master' ? fields : defaultCavesServerIniFields(fields), `[SHARD]\nid = ${index + 1}\n`))
    fs.writeFileSync(path.join(dir, 'worldgenoverride.lua'), `return { preset = "${world.kind === 'surface' ? 'SURVIVAL_TOGETHER' : 'DST_CAVE'}" }`)
  }
  fs.writeFileSync(path.join(root, WORLD_MANIFEST_FILE), JSON.stringify({ version: 1, worlds }))
  const instance = await createGameInstance({ nodeId: 'local-node', name: '多世界玩家', gameCode: '343050', status: 'running', installPath: install })
  await addUserInstanceGrants(userId, [instance.id], null)
  await permissions(['player:read', 'player:kick', 'player:ban', 'instance.console:read'])
  registerAuthModule(app); registerPlayerModule(app); registerConsoleModule(app)
  const token = (await app.inject({ method: 'POST', url: '/app/account/login', payload: { account: 'world-admin', password: '123456' } })).json().data.token
  const states = new Map(worlds.map(world => [world.id, world.enabled ? 'running' : 'stopped']))
  const players = new Map(worlds.map(world => [world.id, world.id === 'forest' ? ['KU_target1'] : []]))
  const commands: Array<{ id: string, command: string }> = []
  const runtime = getContainerRuntime()
  t.mock.method(runtime, 'findByName', async (name: string) => worlds.some(world => buildShardContainerName(instance.id, world.id) === name) ? { id: name, name } : undefined)
  const idOf = (ref: ContainerRef) => worlds.find(world => buildShardContainerName(instance.id, world.id) === ref.name)!.id
  t.mock.method(runtime, 'inspect', async (ref: ContainerRef) => ({ ...ref, running: states.get(idOf(ref)) === 'running', probeFailed: states.get(idOf(ref)) === 'unknown' }))
  t.mock.method(runtime, 'logs', async function* () {})
  let migrateOnKick = false
  t.mock.method(runtime, 'execStdin', async (ref: ContainerRef, command: string) => {
    const id = idOf(ref); commands.push({ id, command })
    const list = /BSP_PLAYER_LIST_BEGIN:([a-f0-9]+):/.exec(command)?.[1]
    const count = /BSP_PLAYER_COUNT:([a-f0-9]+):/.exec(command)?.[1]
    const ping = /BSP_PING:([a-f0-9]+)/.exec(command)?.[1]
    if (list) {
      const entries = players.get(id)!
      logs.appendWorldLine(instance.id, `BSP_PLAYER_LIST_BEGIN:${list}:${entries.length}`, id)
      for (const kuId of entries) logs.appendWorldLine(instance.id, `BSP_PLAYER_LIST_ITEM:${list}:${kuId}\t玩家甲`, id)
      logs.appendWorldLine(instance.id, `BSP_PLAYER_LIST_END:${list}`, id)
    }
    else if (count) logs.appendWorldLine(instance.id, `BSP_PLAYER_COUNT:${count}:${players.get(id)!.length}`, id)
    else if (ping) {
      logs.appendWorldLine(instance.id, `BSP_PING:${ping}`, id)
      logs.appendWorldLine(instance.id, `BSP_HOST:${ping}:KU_owner12`, id)
    }
    else if (/TheNet:Kick|c_despawn/.test(command)) {
      if (migrateOnKick && id === 'forest') { players.set('forest', []); players.set('caves', ['KU_target1']); migrateOnKick = false }
      else players.set(id, [])
    }
    return { exitCode: 0, output: '' }
  })
  t.after(async () => { await app.close(); await deleteGameInstanceById(instance.id) })
  return { app, instance, root, install, worlds, states, players, commands, token, primaryId,
    migrate: () => { migrateOnKick = true },
    online: async () => (await app.inject({ url: `/app/instance/players/online?instanceId=${instance.id}`, headers: { token } })).json(),
    action: async (action: 'kick' | 'ban', extra: object = {}) => (await app.inject({ method: 'POST', url: `/app/instance/players/${action}`, headers: { token }, payload: { instanceId: instance.id, kuId: 'KU_target1', ...extra } })).json(),
  }
}

it('aggregates third-world players and preserves unknown runtime states without declaring players offline', async t => {
  const f = await fixture(t)
  const known = await f.online()
  assert.equal(known.error, '')
  assert.equal(playerOnlineRosterSchema.safeParse(known.data).success, true)
  assert.equal(known.data.onlinePlayerCount, 1)
  assert.equal(known.data.players[0].worldId, 'forest')
  assert.equal(known.data.players[0].shard, null)
  f.states.set('forest', 'unknown')
  const unknown = await f.online()
  assert.equal(unknown.data.partial, true)
  assert.equal(unknown.data.worlds.forest.players, null)
  assert.equal(unknown.data.worlds.forest.runtimeUnknown, true)
  const summary = await getPlayerSummaries([f.instance])
  assert.equal(summary.items[0]!.player.onlinePlayerCount, null, '摘要不能把未知世界的人数算作零')
  assert.equal(Object.hasOwn(known.data.worlds.forest.world, 'directory'), false)
  assert.equal(Object.hasOwn(known.data.worlds.forest.world, 'resources'), false)
  const action = await f.action('kick')
  assert.notEqual(action.error, '')
  assert.equal(f.commands.some(item => /TheNet:Kick/.test(item.command)), false)
})

it('rechecks every world and retargets a kick after the player migrates from the third world', async t => {
  const f = await fixture(t); f.migrate()
  const response = await f.action('kick', { worldId: 'forest' })
  assert.equal(response.error, '')
  assert.equal(response.data.verified, true)
  assert.deepEqual(f.commands.filter(item => /TheNet:Kick/.test(item.command)).map(item => item.id), ['forest', 'caves'])
})

it('bans through the actual primary world and removes the player from its current secondary', async t => {
  const f = await fixture(t, true)
  const response = await f.action('ban', { worldId: 'forest' })
  assert.equal(response.error, '')
  assert.equal(response.data.verified, true)
  assert.equal(f.commands.find(item => /TheNet:Ban/.test(item.command))?.id, 'origin')
  assert.equal(f.commands.find(item => /TheNet:Kick/.test(item.command))?.id, 'forest')
  assert.match(fs.readFileSync(path.join(f.root, 'blocklist.txt'), 'utf8'), /KU_target1/)
})

it('rejects unknown, disabled and conflicting command targets instead of falling back to caves or primary', async t => {
  const f = await fixture(t)
  for (const id of ['other-world', '../Forest', 'asleep']) assert.equal((await sendInstanceContainerCommand(f.instance.id, 'print(1)', id)).ok, false)
  assert.equal(f.commands.length, 0)
  const invalid = await f.action('kick', { worldId: 'other-world' })
  assert.notEqual(invalid.error, '')
  const conflict = await f.action('kick', { worldId: 'forest', shard: 'caves' })
  assert.notEqual(conflict.error, '')
  assert.equal((await sendInstanceContainerCommand(f.instance.id, 'print(42)', 'forest')).ok, true)
  const echo = logs.listLogs(f.instance.id).find(line => line.text === '> print(42)')!
  assert.equal(echo.worldId, 'forest')
  assert.equal(echo.shard, null)
})

it('keeps player and console permissions and instance grants around dynamic world operations', async t => {
  const f = await fixture(t)
  await permissions(['instance.console:read'])
  assert.equal((await f.online()).code, ErrorCode.FORBIDDEN)
  assert.equal((await f.action('kick', { worldId: 'forest' })).code, ErrorCode.FORBIDDEN)
  const consoleDenied = await f.app.inject({ method: 'POST', url: '/app/instance/console/command', headers: { token: f.token }, payload: { instanceId: f.instance.id, command: 'print(1)', worldId: 'forest' } })
  assert.equal(consoleDenied.json().code, ErrorCode.FORBIDDEN)
  const hidden = await createGameInstance({ nodeId: 'local-node', name: '不可见', gameCode: '343050', status: 'running', installPath: f.install })
  t.after(() => deleteGameInstanceById(hidden.id))
  await permissions(['player:read'])
  const denied = await f.app.inject({ url: `/app/instance/players/online?instanceId=${hidden.id}`, headers: { token: f.token } })
  assert.equal(denied.json().code, ErrorCode.FORBIDDEN)
  assert.equal(f.commands.length, 0)
})

it('lists all enabled UDP ports, uses a custom primary port and reads player names from the third-world log', async t => {
  const f = await fixture(t, true)
  const info = await buildDstConnectInfo(f.install)
  assert.equal(info.port, 21001)
  assert.ok(info.udpPorts.includes(21012))
  assert.equal(info.udpPorts.includes(21017), false)
  const response = (await f.app.inject({ url: `/app/instance/connect-info?instanceId=${f.instance.id}`, headers: { token: f.token } })).json()
  assert.equal(response.error, '')
  assert.equal(response.data.consoleShards.masterRunning, true)
  assert.equal(response.data.consoleWorlds.find((world: { id: string }) => world.id === 'forest').displayName, '第二地上')
  assert.equal(response.data.consoleWorlds.find((world: { id: string }) => world.id === 'asleep').enabled, false)
  fs.writeFileSync(path.join(f.root, 'Forest', 'server_log.txt'), 'BSP_PLAYER_LIST_ITEM:abcd:KU_target1\t第三世界玩家\n')
  assert.ok(collectPlayerNameHintsFromGameLogs(f.install).some(item => item.name === '第三世界玩家'))
})
