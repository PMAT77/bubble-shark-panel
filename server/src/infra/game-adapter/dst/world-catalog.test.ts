import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it, type TestContext } from 'node:test'
import { buildMigrationReportText, inspectClusterForMigration } from './cluster-migration'
import { inspectClusterWorlds } from './world-catalog'

function fixture(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-world-catalog-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function world(root: string, directory: string, preset: string, isMaster: boolean, id?: string): void {
  const target = path.join(root, directory)
  fs.mkdirSync(target, { recursive: true })
  fs.writeFileSync(path.join(target, 'server.ini'), `[SHARD]\nis_master = ${isMaster}\nname = ${directory}\n${id ? `id = ${id}\n` : ''}[NETWORK]\nserver_port = 12002\n`)
  fs.writeFileSync(path.join(target, 'worldgenoverride.lua'), `return { preset = "${preset}" }`)
}

it('inspects several worlds without conflating terrain, role, directory and game identity', (t) => {
  const root = fixture(t)
  world(root, 'ForestTwo', 'SURVIVAL_TOGETHER', false, '83292376')
  world(root, 'Caves', 'DST_CAVE', false, '82392377')
  world(root, 'Master', 'SURVIVAL_TOGETHER', true)
  const before = fs.readdirSync(root)
  const worlds = inspectClusterWorlds(root)
  assert.deepEqual(worlds.map(item => item.directory), ['Master', 'Caves', 'ForestTwo'])
  const forest = worlds[2]!
  assert.equal(forest.kind, 'surface')
  assert.equal(forest.settings.isMaster, false)
  assert.equal(forest.settings.shardId, '83292376')
  assert.equal(forest.settings.steamAuthPort, null)
  assert.equal(forest.warnings.length, 0)
  assert.deepEqual(fs.readdirSync(root), before)
})

it('keeps incomplete traditional directories and leaves unknown map types unclassified', (t) => {
  const root = fixture(t)
  fs.mkdirSync(path.join(root, 'Master'))
  fs.mkdirSync(path.join(root, 'screenshots'))
  world(root, 'CustomMap', 'CUSTOM_PRESET', false)
  const worlds = inspectClusterWorlds(root)
  assert.deepEqual(worlds.map(item => item.directory), ['Master', 'CustomMap'])
  assert.equal(worlds[0]!.settings.isMaster, null)
  assert.equal(worlds[1]!.kind, null)
  assert.match(worlds[1]!.warnings.join(' '), /无法确认地图类型/)
  assert.deepEqual(inspectClusterWorlds(path.join(root, 'missing')), [])
})

it('does not follow linked world directories or read oversized configuration', (t) => {
  const root = fixture(t)
  const outside = fixture(t)
  world(outside, 'OtherWorld', 'DST_CAVE', false)
  fs.symlinkSync(path.join(outside, 'OtherWorld'), path.join(root, 'LinkedWorld'), 'junction')
  world(root, 'ForestTwo', 'SURVIVAL_TOGETHER', false)
  fs.writeFileSync(path.join(root, 'ForestTwo', 'worldgenoverride.lua'), 'x'.repeat(1024 * 1024 + 1))
  const worlds = inspectClusterWorlds(root)
  assert.deepEqual(worlds.map(item => item.directory), ['ForestTwo'])
  assert.equal(worlds[0]!.kind, null)
  assert.match(worlds[0]!.warnings.join(' '), /超过 1 MiB/)
})

it('reports additional worlds and preserves the warning that they cannot yet be started', (t) => {
  const root = fixture(t)
  fs.writeFileSync(path.join(root, 'cluster.ini'), '[NETWORK]\ncluster_name = Test\ncluster_password = do-not-print\n')
  fs.writeFileSync(path.join(root, 'cluster_token.txt'), 'secret-token')
  world(root, 'Master', 'SURVIVAL_TOGETHER', true)
  world(root, 'ForestTwo', 'SURVIVAL_TOGETHER', false, '83292376')
  fs.mkdirSync(path.join(root, 'ForestTwo', 'save'))
  fs.writeFileSync(path.join(root, 'ForestTwo', 'save', 'world.txt'), 'world data')
  const report = inspectClusterForMigration(root)
  assert.deepEqual(report.shards.map(item => item.name), ['Master', 'ForestTwo'])
  assert.equal(report.shards[1]!.serverPort, 12002)
  assert.equal(report.shards[1]!.steamAuthPort, null)
  assert.equal(report.shards[1]!.hasSave, true)
  assert.equal(report.shards[1]!.saveBytes, 10)
  assert.match(report.warnings.join(' '), /ForestTwo.*不会运行/)
  const text = buildMigrationReportText(report)
  assert.match(text, /ForestTwo/)
  assert.doesNotMatch(text, /do-not-print|secret-token/)
})
