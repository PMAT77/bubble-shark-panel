import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, it, type TestContext } from 'node:test'
import type { WorldDefinition } from '../../../../shared/contracts/world'
import type { PortalEndpoint, PortalSnapshot } from '../../../../shared/contracts/world-management'
import { getContainerRuntime, type ContainerRef } from '../../infra/container'
import { buildShardContainerName } from '../../infra/container/naming'
import { resolveClusterRoot } from '../../infra/game-adapter/dst/shard-layout'
import { WORLD_MANIFEST_FILE } from '../../infra/game-adapter/dst/world-registry'
import { registerDstContainerCommandPort } from '../../shared/instance/dst-container-command-port'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { closeDatabase, createGameInstance, deleteGameInstanceById, initDatabase } from '../../shared/db'
import { unpairWorldPortals, PortalPersistenceError } from './world-portal-service'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-world-portals-'))
const worldDefs: WorldDefinition[] = [
  { id: 'master', directory: 'Master', displayName: '主世界', kind: 'surface', role: 'master', enabled: true },
  { id: 'caves', directory: 'Caves', displayName: '洞穴', kind: 'caves', role: 'secondary', enabled: true },
]

interface FixtureState {
  instanceId: string
  installPath: string
  portals: Record<string, PortalSnapshot>
  portalLogs: Record<string, string[]>
  failPortalMutationWorld: string | null
  failSaveArming: boolean
}

let active: FixtureState | null = null

before(async () => {
  process.env.DB_PATH = path.join(temp, 'test.sqlite')
  await initDatabase(process.env.DB_PATH, path.resolve('server/drizzle'), { adminUsername: 'portal-test', adminPassword: '123456', seedDevelopmentUsers: false })
  registerDstContainerCommandPort({
    isInstanceContainerRunning: async () => true,
    readRecentInstanceContainerLogLines: async (instanceId, _limit, worldId) => active?.instanceId === instanceId ? [...active.portalLogs[worldId ?? 'master'] ?? []] : [],
    sendInstanceContainerCommand: async (instanceId, command, worldId) => {
      const state = active
      if (!state || state.instanceId !== instanceId) return { ok: false, message: 'fixture unavailable' }
      const mutation = command.includes('m:SetDestinationWorld(nil,true)')
      if (mutation && state.failPortalMutationWorld === worldId) return { ok: false, message: 'fixture portal mutation failure' }
      if (mutation) {
        const id = /tostring\(m\.id\)=="([^"]+)"/.exec(command)?.[1]
        const portal = state.portals[worldId]?.portals.find(item => item.id === id)
        if (!portal) return { ok: false, message: 'fixture portal missing' }
        Object.assign(portal, { destination: null, receives: null, automatic: false, available: false })
      }
      const token = /BSPPORTALS:([a-f0-9-]{36})\|/.exec(command)?.[1]
      const snapshot = state.portals[worldId]
      if (!token || !snapshot) return { ok: false, message: 'fixture request invalid' }
      state.portalLogs[worldId] = [`BSPPORTALS:${token}|${JSON.stringify(snapshot)}`]
      return { ok: true }
    },
  })
})

after(() => {
  active = null
  closeDatabase()
  fs.rmSync(temp, { recursive: true, force: true })
})

function writeSnapshot(installPath: string, world: WorldDefinition, session: string, id: number) {
  const directory = path.join(resolveClusterRoot(installPath), world.directory, 'save', 'session', session)
  fs.mkdirSync(directory, { recursive: true })
  const file = path.join(directory, String(id).padStart(10, '0'))
  fs.writeFileSync(file, 'world snapshot')
  fs.writeFileSync(`${file}.meta`, 'KLEI     1 return {}')
}

async function fixture(t: TestContext) {
  const installPath = fs.mkdtempSync(path.join(temp, 'game-'))
  const root = resolveClusterRoot(installPath)
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(root, WORLD_MANIFEST_FILE), JSON.stringify({ version: 1, worlds: worldDefs }))

  const sessions = { master: 'AAAABBBBCCCCDDDD', caves: '1111222233334444' }
  for (const world of worldDefs) {
    const save = path.join(root, world.directory, 'save')
    fs.mkdirSync(save, { recursive: true })
    fs.writeFileSync(path.join(save, 'shardindex'), `KLEI     1 return {session_id="${sessions[world.id as keyof typeof sessions]}"}`)
    writeSnapshot(installPath, world, sessions[world.id as keyof typeof sessions], 1)
  }

  const instance = await createGameInstance({ nodeId: 'local-node', name: '入口服务测试', gameCode: '343050', status: 'running', installPath })
  t.after(() => deleteGameInstanceById(instance.id))
  const state: FixtureState = {
    instanceId: instance.id,
    installPath,
    portals: {
      master: { gameId: '1', session: sessions.master, portals: [{ id: '1', prefab: 'cave_exit', destination: '2', receives: '7', automatic: false, available: true, active: true }] },
      caves: { gameId: '2', session: sessions.caves, portals: [{ id: '7', prefab: 'cave_exit', destination: '1', receives: '1', automatic: false, available: true, active: true }] },
    },
    portalLogs: { master: [], caves: [] },
    failPortalMutationWorld: null,
    failSaveArming: false,
  }
  active = state

  const runtime = getContainerRuntime()
  t.mock.method(runtime, 'findByName', async (name: string) => worldDefs.some(world => name === buildShardContainerName(instance.id, world.id)) ? { id: name, name } : undefined)
  t.mock.method(runtime, 'inspect', async (ref: ContainerRef) => ({ ...ref, running: true, probeFailed: false }))
  t.mock.method(runtime, 'execStdin', async (ref: ContainerRef, command: string) => {
    const world = worldDefs.find(item => ref.name.endsWith(`-${item.id}`))!
    const session = sessions[world.id as keyof typeof sessions]
    const probeToken = /BSPWORLD:([a-f0-9-]{36})\|/.exec(command)?.[1]
    if (probeToken) {
      instanceConsoleLogStore.appendWorldLine(instance.id, `BSPWORLD:${probeToken}|true|${session}|1|123|${world.id === 'master' ? '1' : '2'}|true|${probeToken}`, world.id)
      return { exitCode: 0, output: '' }
    }

    const armToken = /BSPSAVEARM:([a-f0-9-]{36})/.exec(command)?.[1]
    if (armToken) {
      if (state.failSaveArming) return { exitCode: 1, output: 'fixture save observer failure' }
      instanceConsoleLogStore.appendWorldLine(instance.id, `BSPSAVEARM:${armToken}`, world.id)
      return { exitCode: 0, output: '' }
    }

    const startToken = /BSPSAVESTART:([a-f0-9-]{36})\|/.exec(command)?.[1]
    if (startToken) {
      instanceConsoleLogStore.appendWorldLine(instance.id, `BSPSAVESTART:${startToken}|2`, world.id)
      return { exitCode: 0, output: '' }
    }

    const saveToken = /o\.token=='([a-f0-9-]{36})'/.exec(command)?.[1]
    const snapshotId = /o\.advance\((\d+)\)/.exec(command)?.[1]
    if (saveToken && snapshotId) {
      instanceConsoleLogStore.appendWorldLine(instance.id, `BSPSAVED:${saveToken}|${session}|${snapshotId}`, world.id)
      writeSnapshot(installPath, world, session, Number(snapshotId))
    }
    return { exitCode: 0, output: '' }
  })

  const endpoints: [PortalEndpoint, PortalEndpoint] = [
    { worldId: 'master', id: '1', session: sessions.master, automatic: false, destination: '2', receives: '7' },
    { worldId: 'caves', id: '7', session: sessions.caves, automatic: false, destination: '1', receives: '1' },
  ]
  return { instance: { ...instance, installPath }, state, endpoints }
}

it('rejects an old page request after either endpoint route has changed', async t => {
  const { instance, state, endpoints } = await fixture(t)
  const stale = { instanceId: instance.id, from: { ...endpoints[0], destination: 'old-world' }, to: endpoints[1] }

  await assert.rejects(unpairWorldPortals(instance, stale), /不是当前的双向配对/)
  assert.equal(state.portals.master?.portals[0]?.destination, '2')
  assert.equal(state.portals.caves?.portals[0]?.destination, '1')
})

it('leaves partial clears retryable and reports save failure until a retry is saved', async t => {
  const { instance, state, endpoints } = await fixture(t)
  const body = { instanceId: instance.id, from: endpoints[0], to: endpoints[1] }
  state.failPortalMutationWorld = 'caves'

  await assert.rejects(unpairWorldPortals(instance, body), /已确认取消 主世界 #1，请重试取消配对/)
  assert.equal(state.portals.master?.portals[0]?.destination, null)
  assert.equal(state.portals.caves?.portals[0]?.destination, '1')

  state.failPortalMutationWorld = null
  state.failSaveArming = true
  await assert.rejects(unpairWorldPortals(instance, body), error => {
    assert.ok(error instanceof PortalPersistenceError)
    assert.match(error.message, /存档尚未确认/)
    return true
  })
  assert.equal(state.portals.master?.portals[0]?.destination, null)
  assert.equal(state.portals.caves?.portals[0]?.destination, null)

  state.failSaveArming = false
  const result = await unpairWorldPortals(instance, body)
  assert.equal(result.worlds.every(world => world.live && world.snapshot?.portals.every(portal => portal.destination === null && portal.receives === null && !portal.automatic)), true)
  assert.equal(fs.existsSync(path.join(resolveClusterRoot(instance.installPath), '.bsp-world-portals.json')), true)
})
