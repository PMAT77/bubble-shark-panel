import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import dgram from 'node:dgram'
import { before, after, it, type TestContext } from 'node:test'
import { closeDatabase, createGameInstance, getGameInstanceById, initDatabase } from '../../shared/db'
import { getContainerRuntime } from '../../infra/container'
import { ensureDstCavesShardConfig, ensureDstClusterConfig } from '../../infra/game-adapter/dst/cluster-config'
import { collectDstPortBlock } from '../../infra/game-adapter/dst/port-allocation'
import { resolveCavesServerIniPath, resolveMasterServerIniPath } from '../../infra/game-adapter/dst/shard-layout'
import { readServerIni } from '../../infra/game-adapter/dst/server-ini'
import { allocateDstGamePort, collectReservedDstPortsOnNode } from './dst-port-service'
import { applyDstPortAutoAllocate } from './dst-port-sync'
import { withInstanceContentActivity } from '../../shared/instance-content/operation'

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-port-commit-'))
const nodeId = 'local-node'
before(async () => initDatabase(path.join(folder, 'test.sqlite'), path.resolve('server/drizzle'), { adminUsername: 'test-admin', adminPassword: '123456', seedDevelopmentUsers: false }))
after(() => { closeDatabase(); fs.rmSync(folder, { recursive: true, force: true }) })

async function installed(t: TestContext, gamePort: number) {
  const installPath = fs.mkdtempSync(path.join(folder, 'game-'))
  ensureDstClusterConfig(installPath, { gamePort })
  ensureDstCavesShardConfig(installPath, gamePort)
  t.mock.method(getContainerRuntime(), 'findByName', async () => undefined)
  return createGameInstance({ nodeId, installPath, gamePort, status: 'stopped', name: path.basename(installPath), gameCode: '343050' })
}

it('reserves a pending instance port block before its installation path exists', async () => {
  const preferred = 23500
  await createGameInstance({ nodeId, installPath: path.join(folder, 'pending'), gamePort: preferred, status: 'pending_install', name: 'pending', gameCode: '343050' })
  const reserved = await collectReservedDstPortsOnNode(nodeId)
  assert.ok(collectDstPortBlock(preferred).every(port => reserved.has(port)))
  assert.notEqual(await allocateDstGamePort(nodeId, undefined, { preferred }), preferred)
})

it('serializes competing allocations and never commits identical blocks from the same suggestion', async t => {
  const first = await installed(t, 23600)
  const second = await installed(t, 23700)
  const allocate = (row: typeof first) => applyDstPortAutoAllocate({ instanceId: row.id, installPath: row.installPath!, nodeId, suggestedGamePort: 23800 })
  const [a, b] = await Promise.all([allocate(first), allocate(second)])
  assert.ok(a.ok && b.ok)
  assert.notEqual(a.gamePort, b.gamePort)
  assert.equal(collectDstPortBlock(a.gamePort).some(port => collectDstPortBlock(b.gamePort).includes(port)), false)
  for (const [row, value] of [[first, a.gamePort], [second, b.gamePort]] as const) {
    assert.equal((await getGameInstanceById(row.id))?.gamePort, value)
    assert.equal(readServerIni(fs.readFileSync(resolveMasterServerIniPath(row.installPath!), 'utf8')).serverPort, value)
  }
})

it('rechecks a suggested port against live UDP use and refuses a write during another content operation', async t => {
  const row = await installed(t, 23900)
  const listener = dgram.createSocket('udp4')
  await new Promise<void>((resolve, reject) => { listener.once('error', reject); listener.bind(0, '0.0.0.0', resolve) })
  t.after(() => listener.close())
  const suggestedGamePort = listener.address().port
  const input = { nodeId, instanceId: row.id, installPath: row.installPath!, suggestedGamePort }
  const result = await applyDstPortAutoAllocate(input)
  assert.ok(result.ok)
  assert.notEqual(result.gamePort, suggestedGamePort)
  let release!: () => void
  const another = withInstanceContentActivity(row.id, () => new Promise<void>(resolve => { release = resolve }))
  try { assert.equal((await applyDstPortAutoAllocate(input)).ok, false) }
  finally { release(); await another }
})

it('keeps both INIs and the DB port when writing the second world fails', async t => {
  const row = await installed(t, 24000)
  const master = resolveMasterServerIniPath(row.installPath!)
  const caves = resolveCavesServerIniPath(row.installPath!)
  const original = [fs.readFileSync(master, 'utf8'), fs.readFileSync(caves, 'utf8')]
  const write = fs.writeFileSync
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof fs.writeFileSync>) => {
    if (args[0] === caves) throw new Error('failed caves write')
    return write(...args)
  })
  const result = await applyDstPortAutoAllocate({ nodeId, instanceId: row.id, installPath: row.installPath!, suggestedGamePort: 24100 })
  assert.equal(result.ok, false)
  assert.deepEqual([fs.readFileSync(master, 'utf8'), fs.readFileSync(caves, 'utf8')], original)
  assert.equal((await getGameInstanceById(row.id))?.gamePort, 24000)
})
