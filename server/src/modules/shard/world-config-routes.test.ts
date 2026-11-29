import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { before, after, it, type TestContext } from 'node:test'
import Fastify from 'fastify'
import { eq } from 'drizzle-orm'
import { ErrorCode } from '../../../../shared/constants/error-code'
import { instanceWorldOverviewSchema, worldConfigListSchema } from '../../../../shared/contracts/world-config'
import { initDatabase, closeDatabase, createGameInstance, deleteGameInstanceById, findUserByAccount, addUserInstanceGrants, getGameInstanceById, updateGameInstanceRuntime } from '../../shared/db'
import { ensureDb, nowIso } from '../../shared/db/connection'
import { userPermissions } from '../../shared/db/schema'
import { getContainerRuntime, type ContainerRef } from '../../infra/container'
import { buildShardContainerName } from '../../infra/container/naming'
import { ensureDstClusterConfig, ensureDstCavesShardConfig } from '../../infra/game-adapter/dst/cluster-config'
import { buildServerIni, defaultMasterServerIniFields, defaultCavesServerIniFields } from '../../infra/game-adapter/dst/server-ini'
import { buildWorldgenOverride } from '../../infra/game-adapter/dst/worldgen-override'
import { readWorldSeeds, readObservedWorldSeed, writeObservedWorldSeed } from '../../infra/game-adapter/dst/panel-config-meta'
import { scheduleWorldSeedProbes } from '../console/world-seed-probe'
import { resolveClusterRoot } from '../../infra/game-adapter/dst/shard-layout'
import { WORLD_MANIFEST_FILE, readInstanceWorldRegistry } from '../../infra/game-adapter/dst/world-registry'
import { instanceConsoleLogStore as logs } from '../../shared/instance-runtime/console-log-store'
import { withInstanceContentOperation } from '../../shared/instance-content/operation'
import { registerAuthModule } from '../auth'
import { registerWorldStateRoutes } from '../console/world-state-routes'
import { registerWorldConfigRoutes } from './world-config-routes'
import { registerMapModule } from '../map'
import { writeMapImage, writeMapArtifacts } from '../map/map-store'
import { MapService } from '../map/map-service'
import { createStartupTask, initializeStartupWorlds, persistStartupTask, releaseStartupTask } from '../instance/startup-state'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-world-config-'))
let userId = ''
before(async () => {
  process.env.BSP_UNIT_TEST = '1'; process.env.DB_PATH = path.join(dir, 'test.sqlite')
  await initDatabase(process.env.DB_PATH, path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle'), { adminUsername: 'world-editor', adminPassword: '123456', seedDevelopmentUsers: false })
  userId = (await findUserByAccount('world-editor'))!.id
})
after(() => { closeDatabase(); fs.rmSync(dir, { recursive: true, force: true }) })
async function permissions(keys: string[]) {
  const { drizzleDb } = ensureDb()
  await drizzleDb.delete(userPermissions).where(eq(userPermissions.userId, userId))
  if (keys.length) await drizzleDb.insert(userPermissions).values(keys.map(permission => ({ userId, permission, createdAt: nowIso() })))
}
async function fixture(t: TestContext) {
  const installPath = fs.mkdtempSync(path.join(dir, 'game-'))
  ensureDstClusterConfig(installPath, { gamePort: 23001 }); ensureDstCavesShardConfig(installPath, 23001)
  const root = resolveClusterRoot(installPath)
  const worlds = [
    { id: 'master', directory: 'Master', displayName: '主世界', kind: 'surface', role: 'master', enabled: true },
    { id: 'caves', directory: 'Caves', displayName: '洞穴', kind: 'caves', role: 'secondary', enabled: true },
    { id: 'forest-two', directory: 'ForestTwo', displayName: '第二地上', kind: 'surface', role: 'secondary', enabled: true },
  ]
  for (const [index, world] of worlds.entries()) {
    const target = path.join(root, world.directory); fs.mkdirSync(target, { recursive: true })
    const fields = defaultMasterServerIniFields(23001 + index * 5)
    fs.writeFileSync(path.join(target, 'server.ini'), buildServerIni(index === 0 ? fields : defaultCavesServerIniFields(fields), `[SHARD]\nid = ${100 + index}\n[EXTRA]\nkeep_me = yes\n`))
    fs.writeFileSync(path.join(target, 'worldgenoverride.lua'), buildWorldgenOverride(world.kind === 'surface' ? 'SURVIVAL_TOGETHER' : 'DST_CAVE', { special_mod_option: 'keep' }).replace('return {', 'return {\n  custom_flag = true,'))
  }
  fs.writeFileSync(path.join(root, WORLD_MANIFEST_FILE), JSON.stringify({ version: 1, worlds }))
  const instance = await createGameInstance({ nodeId: 'local-node', name: '配置测试', gameCode: '343050', status: 'stopped', installPath })
  await addUserInstanceGrants(userId, [instance.id], null)
  await permissions(['world:read', 'world:write', 'world.map:read', 'instance.console:read'])
  const app = Fastify()
  registerAuthModule(app); registerWorldConfigRoutes(app); registerWorldStateRoutes(app)
  registerMapModule(app, { createService: () => new MapService({ dbPath: process.env.DB_PATH!, isShardRunning: async () => false, sendCommand: async () => ({ ok: false }), readLogLines: () => [], currentLogId: () => 0 }) })
  const token = (await app.inject({ method: 'POST', url: '/app/account/login', payload: { account: 'world-editor', password: '123456' } })).json().data.token
  const runtime = getContainerRuntime()
  let running = false
  t.mock.method(runtime, 'findByName', async (name: string) => worlds.some(world => name === buildShardContainerName(instance.id, world.id)) ? { id: name, name } : undefined)
  t.mock.method(runtime, 'inspect', async (ref: ContainerRef) => ({ ...ref, running }))
  t.mock.method(runtime, 'execStdin', async (_ref: ContainerRef, command: string) => {
    const seedToken = /GSHSEED:([a-f0-9-]{36})\|/.exec(command)?.[1]
    const stateToken = /GSHWS:([a-f0-9-]{36}):/.exec(command)?.[1]
    if (seedToken) {
      logs.appendWorldLine(instance.id, `GSHSEED:${seedToken}|999|old-session`, 'caves')
      logs.appendWorldLine(instance.id, `GSHSEED:${seedToken}|12345|forest-session`, 'forest-two')
    }
    if (stateToken) {
      logs.appendWorldLine(instance.id, `GSHWS:${stateToken}:99:winter:4`, 'caves')
      logs.appendWorldLine(instance.id, `GSHWS:${stateToken}:7:autumn:2`, 'forest-two')
    }
    return { exitCode: 0, output: '' }
  })
  t.after(async () => { await app.close(); await deleteGameInstanceById(instance.id) })
  return { app, instance, root, token, running: () => { running = true },
    get: async () => (await app.inject({ url: `/app/instance/worlds/config?instanceId=${instance.id}`, headers: { token } })).json(),
    save: async (fields: object = {}) => (await app.inject({ method: 'PUT', url: '/app/instance/worlds/config', headers: { token }, payload: { instanceId: instance.id, worldId: 'forest-two', worldgenPreset: 'SURVIVAL_TOGETHER', ...fields } })).json(),
  }
}

it('reads and edits an additional surface world without changing its secondary role, game ID or siblings', async t => {
  const f = await fixture(t)
  const ini = path.join(f.root, 'ForestTwo', 'server.ini')
  const caves = fs.readFileSync(path.join(f.root, 'Caves', 'worldgenoverride.lua'), 'utf8')
  const first = await f.get()
  assert.equal(worldConfigListSchema.safeParse(first.data).success, true)
  assert.equal(first.data.worlds[2].role, 'secondary')
  const saved = await f.save({ worldRuleOverrides: { autumn: 'long' }, worldgenOverrides: { world_size: 'huge' }, worldSeed: '123456' })
  assert.equal(saved.error, '')
  assert.match(fs.readFileSync(ini, 'utf8'), /id = 102/)
  assert.match(fs.readFileSync(ini, 'utf8'), /is_master = false/)
  assert.match(fs.readFileSync(ini, 'utf8'), /keep_me = yes/)
  const worldgen = fs.readFileSync(path.join(f.root, 'ForestTwo', 'worldgenoverride.lua'), 'utf8')
  assert.match(worldgen, /custom_flag = true/)
  assert.match(worldgen, /special_mod_option="keep"/)
  assert.equal(readWorldSeeds(f.instance.installPath!)['forest-two'], '123456')
  assert.equal(fs.readFileSync(path.join(f.root, 'Caves', 'worldgenoverride.lua'), 'utf8'), caves)
})

it('reads and saves the Klei plain-text format while keeping preset fields and reporting unsupported scripts', async t => {
  const f = await fixture(t)
  const lua = path.join(f.root, 'ForestTwo', 'worldgenoverride.lua')
  const content = 'KLEI     1 return {\n  override_enabled = true,\n  worldgen_preset = "SURVIVAL_TOGETHER",\n  settings_preset = "SURVIVAL_TOGETHER",\n  overrides = {},\n}\n'
  fs.writeFileSync(lua, content)
  const first = await f.get()
  assert.equal(first.error, '')
  assert.equal(first.data.worlds[2].worldgenPreset, 'SURVIVAL_TOGETHER')
  assert.equal((await f.save({ worldRuleOverrides: { autumn: 'long' } })).error, '')
  const saved = fs.readFileSync(lua, 'utf8')
  assert.match(saved, /^KLEI     1 return \{/)
  assert.match(saved, /worldgen_preset = "SURVIVAL_TOGETHER"/)
  assert.match(saved, /settings_preset = "SURVIVAL_TOGETHER"/)
  assert.equal((await f.get()).data?.worlds[2].overrides.autumn, 'long')

  for (const unsafe of [content.replace('KLEI     1', 'KLEI     2'), content.replace('overrides = {}', 'overrides = buildOptions()')]) {
    fs.writeFileSync(lua, unsafe)
    const read = await f.get()
    assert.equal(read.error, '')
    const world = read.data.worlds.find((item: { id: string }) => item.id === 'forest-two')
    assert.ok(world)
    assert.equal(world.configurationEditable, false)
    assert.ok(world.configurationIssues.some((issue: { file: string }) => issue.file === 'worldgenoverride.lua'))
    assert.match((await f.save({ worldRuleOverrides: { autumn: 'long' } })).error, /包含面板无法安全修改的配置/)
    assert.equal(fs.readFileSync(lua, 'utf8'), unsafe)
  }
})

it('reads managed world status without requiring editable Lua or sending game commands', async t => {
  const f = await fixture(t)
  const lua = path.join(f.root, 'Master', 'worldgenoverride.lua')
  const content = 'local options = {}\nreturn {preset="SURVIVAL_TOGETHER", overrides=options}'
  fs.writeFileSync(lua, content)
  const save = path.join(f.root, 'ForestTwo', 'save')
  fs.mkdirSync(save)
  fs.writeFileSync(path.join(save, 'shardindex'), 'fixture')
  t.mock.method(getContainerRuntime(), 'execStdin', () => { assert.fail('世界概览不得下发游戏指令') })
  await permissions(['world:read'])
  const overview = async (instanceId = f.instance.id) => (await f.app.inject({
    url: `/app/instance/worlds/overview?instanceId=${instanceId}`, headers: { token: f.token },
  })).json()
  const config = await f.get()
  assert.equal(config.error, '')
  const masterConfig = config.data.worlds.find((world: { id: string }) => world.id === 'master')
  assert.ok(masterConfig)
  assert.equal(masterConfig.configurationEditable, false)
  assert.ok(masterConfig.configurationIssues.some((issue: { file: string }) => issue.file === 'worldgenoverride.lua'))
  const result = await overview()
  assert.equal(result.error, '')
  const data = instanceWorldOverviewSchema.parse(result.data)
  assert.equal(data.source, 'manifest')
  if (data.source !== 'manifest') return
  assert.deepEqual(data.data.worlds.map(world => world.id), ['master', 'caves', 'forest-two'])
  assert.equal(data.data.worlds[2]?.worldGenerated, true)
  assert.equal(data.data.worlds[2]?.containerStatus, 'stopped')
  assert.equal(fs.readFileSync(lua, 'utf8'), content)
  await permissions(['instance:read'])
  assert.equal((await overview()).code, ErrorCode.FORBIDDEN)
  await permissions(['world:read'])
  fs.unlinkSync(path.join(f.root, WORLD_MANIFEST_FILE))
  assert.equal(instanceWorldOverviewSchema.parse((await overview()).data).source, 'legacy')
})

it('locks generated topology and prevents generation keys bypassing the rules group', async t => {
  const f = await fixture(t)
  const saveDir = path.join(f.root, 'ForestTwo', 'save'); fs.mkdirSync(saveDir); fs.writeFileSync(path.join(saveDir, 'session'), 'save')
  for (const fields of [{ worldgenOverrides: { world_size: 'huge' } }, { worldRuleOverrides: { world_size: 'huge' } }, { worldgenPreset: 'DST_CAVE' }]) assert.notEqual((await f.save(fields)).error, '')
  assert.equal((await f.save({ worldRuleOverrides: { autumn: 'long' } })).error, '')
  assert.equal((await f.save({ worldSeed: '222' })).error, '')
  assert.equal(fs.readFileSync(path.join(saveDir, 'session'), 'utf8'), 'save')
})

it('rolls back all target configuration files when the second atomic write fails', async t => {
  const f = await fixture(t)
  const ini = path.join(f.root, 'ForestTwo', 'server.ini'); const lua = path.join(f.root, 'ForestTwo', 'worldgenoverride.lua')
  const before = [fs.readFileSync(ini, 'utf8'), fs.readFileSync(lua, 'utf8')]
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === lua && String(from).includes('.tmp.')) throw new Error('injected write failure')
    return rename(from, to)
  })
  assert.notEqual((await f.save({ worldRuleOverrides: { autumn: 'long' }, worldSeed: '222' })).error, '')
  assert.deepEqual([fs.readFileSync(ini, 'utf8'), fs.readFileSync(lua, 'utf8')], before)
  assert.equal(fs.existsSync(path.join(f.instance.installPath!, '.bsp-content-transaction')), false)
})

it('requires independent port permission and rejects internal conflicts and live-world port changes', async t => {
  const f = await fixture(t)
  const ports = { serverPort: 24001, steamAuthPort: 24002, steamMasterPort: 24003 }
  assert.equal((await f.save(ports)).code, ErrorCode.FORBIDDEN)
  await permissions(['world:read', 'world:write', 'instance:ports'])
  assert.notEqual((await f.save({ serverPort: 23001, steamAuthPort: 24002, steamMasterPort: 24003 })).error, '')
  f.running()
  assert.notEqual((await f.save(ports)).error, '')
})

it('binds seed and state responses to the requested extra world, excluding same-token sibling output', async t => {
  const f = await fixture(t); f.running()
  const seed = (await f.app.inject({ method: 'POST', url: '/app/instance/worlds/read-seed', headers: { token: f.token }, payload: { instanceId: f.instance.id, worldId: 'forest-two' } })).json()
  assert.equal(seed.error, ''); assert.equal(seed.data.seed, '12345')
  assert.equal(readObservedWorldSeed(f.instance.installPath!, 'forest-two')?.sessionId, 'forest-session')
  assert.equal(readObservedWorldSeed(f.instance.installPath!, 'caves'), null)
  await updateGameInstanceRuntime(f.instance.id, { status: 'running' })
  const state = (await f.app.inject({ url: `/app/instance/world-state?instanceId=${f.instance.id}&worldId=forest-two`, headers: { token: f.token } })).json()
  assert.equal(state.error, ''); assert.equal(state.data.cycles, 7); assert.equal(state.data.season, 'autumn')
  assert.notEqual((await f.save({ worldId: '../outside' })).error, '')
})

it('returns the live seed while another operation holds the instance lock without writing metadata', async t => {
  const f = await fixture(t)
  f.running()
  const read = async () => (await f.app.inject({
    method: 'POST', url: '/app/instance/worlds/read-seed', headers: { token: f.token },
    payload: { instanceId: f.instance.id, worldId: 'forest-two' },
  })).json()
  let release!: () => void
  const operation = withInstanceContentOperation(f.instance.id, () => new Promise<void>(resolve => { release = resolve }))
  try {
    const body = await read()
    assert.equal(body.error, '')
    assert.equal(body.data.seed, '12345')
    assert.equal(body.data.recordedAt, null)
    assert.equal(readObservedWorldSeed(f.instance.installPath!, 'forest-two'), null)
  } finally {
    release()
    await operation
  }
  assert.ok((await read()).data.recordedAt)
  assert.equal(readObservedWorldSeed(f.instance.installPath!, 'forest-two')?.seed, '12345')
})

it('automatically fills enabled running world seeds once and shares a concurrent manual probe', async t => {
  const f = await fixture(t)
  const installPath = f.instance.installPath!
  const file = path.join(f.root, WORLD_MANIFEST_FILE)
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
  manifest.worlds[1].enabled = false
  fs.writeFileSync(file, JSON.stringify(manifest))
  f.running()
  const current = (await updateGameInstanceRuntime(f.instance.id, { status: 'running', runtimeStartedAt: new Date(Date.now() - 1000).toISOString() }))!
  writeObservedWorldSeed(installPath, 'master', { seed: '101', at: new Date().toISOString(), sessionId: 'before' })
  const sent: string[] = []
  t.mock.method(getContainerRuntime(), 'execStdin', async (ref: ContainerRef, command: string) => {
    const token = /GSHSEED:([a-f0-9-]{36})\|/.exec(command)?.[1]
    if (token) {
      sent.push(ref.name)
      logs.appendWorldLine(f.instance.id, `GSHSEED:${token}|34567|forest-session`, 'forest-two')
    }
    return { exitCode: 0, output: '' }
  })
  assert.equal((await f.get()).error, '')
  const background = scheduleWorldSeedProbes(current, ['master', 'forest-two'])
  const user = f.app.inject({
    method: 'POST', url: '/app/instance/worlds/read-seed', headers: { token: f.token },
    payload: { instanceId: f.instance.id, worldId: 'forest-two' },
  })
  assert.equal((await user).json().data.seed, '34567')
  await background
  await scheduleWorldSeedProbes(current, ['master', 'forest-two'])
  assert.deepEqual(sent, [buildShardContainerName(f.instance.id, 'forest-two')])
  assert.equal((await f.get()).data.worlds.find((world: { id: string }) => world.id === 'forest-two').currentWorldSeed, '34567')
  assert.equal(readObservedWorldSeed(installPath, 'caves'), null)
})

it('updates the primary port cache only after a successful file commit', async t => {
  const f = await fixture(t)
  await permissions(['world:write', 'instance:ports'])
  const rejected = await f.save({ worldId: 'master', serverPort: 25001, steamAuthPort: 25002, steamMasterPort: 25003 })
  assert.match(rejected.error, /10998–11018/)
  const response = await f.save({ worldId: 'master', serverPort: 11016, steamAuthPort: 25002, steamMasterPort: 25003 })
  assert.equal(response.error, '')
  assert.equal((await getGameInstanceById(f.instance.id))!.gamePort, 11016)
})

it('preserves a queued startup checkpoint instead of changing generation inputs underneath it', async t => {
  const f = await fixture(t)
  const task = createStartupTask(f.instance.id)
  t.after(() => releaseStartupTask(task))
  await persistStartupTask(task)
  const file = path.join(f.root, 'ForestTwo', 'worldgenoverride.lua'); const before = fs.readFileSync(file, 'utf8')
  assert.notEqual((await f.save({ worldgenOverrides: { world_size: 'huge' } })).error, '')
  assert.equal(fs.readFileSync(file, 'utf8'), before)
})

it('rejects unauthorized instances and custom Lua without modifying their configuration', async t => {
  const f = await fixture(t)
  const lua = path.join(f.root, 'ForestTwo', 'worldgenoverride.lua')
  const custom = 'return { preset="SURVIVAL_TOGETHER", overrides={custom={nested=true}} }'
  fs.writeFileSync(lua, custom)
  assert.notEqual((await f.save({ worldRuleOverrides: { autumn: 'long' } })).error, '')
  assert.equal(fs.readFileSync(lua, 'utf8'), custom)
  const hidden = await createGameInstance({ nodeId: 'local-node', gameCode: '343050', name: 'hidden', installPath: f.instance.installPath! })
  t.after(() => deleteGameInstanceById(hidden.id))
  const denied = (await f.app.inject({ method: 'PUT', url: '/app/instance/worlds/config', headers: { token: f.token }, payload: { instanceId: hidden.id, worldId: 'forest-two', worldgenPreset: 'SURVIVAL_TOGETHER' } })).json()
  assert.equal(denied.code, ErrorCode.FORBIDDEN)
})

it('edits only actual top-level fields, preserving comments and nested literal configuration', async t => {
  const f = await fixture(t)
  const lua = path.join(f.root, 'ForestTwo', 'worldgenoverride.lua')
  const custom = `-- preset="DST_CAVE", overrides={fake="comment"}
return {
  extension = { preset="DST_CAVE", overrides={ note="nested" } },
  preset = "SURVIVAL_TOGETHER",
  overrides = { autumn="default", special_mod_option="keep" },
}`
  fs.writeFileSync(lua, custom)
  assert.equal((await f.get()).data.worlds[2].worldgenPreset, 'SURVIVAL_TOGETHER')
  assert.equal((await f.save({ worldRuleOverrides: { autumn: 'long' } })).error, '')
  const saved = fs.readFileSync(lua, 'utf8')
  assert.match(saved, /-- preset="DST_CAVE", overrides=\{fake="comment"\}/)
  assert.match(saved, /extension = \{ preset="DST_CAVE", overrides=\{ note="nested" \} \}/)
  assert.match(saved, /autumn="long"/)
  for (const invalid of [custom + '\nrun_custom_code()', custom.replace('  preset = ', '  preset="DST_CAVE", preset = ')]) {
    fs.writeFileSync(lua, invalid)
    assert.notEqual((await f.save()).error, '')
    assert.equal(fs.readFileSync(lua, 'utf8'), invalid)
  }
})

it('serves separate third-world map caches and rejects unknown world image selectors', async t => {
  const f = await fixture(t)
  writeMapImage(process.env.DB_PATH!, f.instance.id, 'forest-two', Buffer.from('fixture-image'))
  writeMapArtifacts(process.env.DB_PATH!, { instanceId: f.instance.id, shard: 'forest-two', exportedAt: new Date().toISOString(), width: 4, height: 3, seed: '123', renderScale: 3, landmarkCount: 0, filledRatio: 1, legend: [] })
  const result = (await f.app.inject({ url: `/app/instance/map?instanceId=${f.instance.id}&worldId=forest-two`, headers: { token: f.token } })).json()
  assert.equal(result.data.worldId, 'forest-two'); assert.equal(result.data.shard, null)
  assert.match(result.data.imagePath, /worldId=forest-two/)
  const invalid = (await f.app.inject({ url: `/app/instance/map/image?instanceId=${f.instance.id}&worldId=unknown`, headers: { token: f.token } })).json()
  assert.notEqual(invalid.error, '')
})

it('refuses configuration and legacy map fallback when a managed startup loses its manifest', async t => {
  const f = await fixture(t)
  const task = createStartupTask(f.instance.id)
  t.after(() => releaseStartupTask(task))
  initializeStartupWorlds(task, readInstanceWorldRegistry(f.instance.id, f.instance.installPath!).worlds)
  await persistStartupTask(task)
  fs.unlinkSync(path.join(f.root, WORLD_MANIFEST_FILE))
  assert.match((await f.get()).error, /世界清单缺失/)
  for (const endpoint of ['map', 'map/image']) {
    const response = (await f.app.inject({ url: `/app/instance/${endpoint}?instanceId=${f.instance.id}&shard=master`, headers: { token: f.token } })).json()
    assert.match(response.error, /世界清单缺失/)
  }
})
