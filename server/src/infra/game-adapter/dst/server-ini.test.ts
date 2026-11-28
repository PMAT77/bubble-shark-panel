import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildServerIni,
  defaultCavesServerIniFields,
  defaultMasterServerIniFields,
  findPortConflictsBetweenShards,
  parseServerIni,
  readServerIni,
  validateServerIniFields,
} from './server-ini'

describe('server-ini', () => {
  it('reads actual identity without inferring a role or inventing ports', () => {
    assert.deepEqual(readServerIni('[SHARD]\nname = Forest Two\nid = 9234567890123456789\nis_master = false\n[NETWORK]\nserver_port = invalid\n'), {
      isMaster: false, shardName: 'Forest Two', shardId: '9234567890123456789',
      serverPort: null, steamAuthPort: null, steamMasterPort: null,
    })
    assert.equal(readServerIni('').isMaster, null)
  })

  it('preserves game identity and unmanaged values when editing managed fields', () => {
    const original = '[SHARD]\nID = 9234567890123456789\nis_master = false\nmaster_ip = internal-host\n'
      + '[NETWORK]\nSERVER_PORT = 11000\ntick_rate = 30\n[Custom]\nCaseSensitiveKey = keep-me\n'
    const fields = defaultCavesServerIniFields(defaultMasterServerIniFields())
    fields.serverPort = 12000
    const updated = buildServerIni(fields, original)
    assert.equal(readServerIni(updated).shardId, '9234567890123456789')
    assert.equal(readServerIni(updated).serverPort, 12000)
    assert.match(updated, /master_ip = internal-host/)
    assert.match(updated, /tick_rate = 30/)
    assert.match(updated, /CaseSensitiveKey = keep-me/)
    assert.equal((updated.match(/server_port\s*=/gi) ?? []).length, 2) // NETWORK 与 STEAM 各一项
    assert.equal(buildServerIni(fields, updated), updated)
  })

  it('parses and rebuilds master server.ini', () => {
    const fields = defaultMasterServerIniFields(10999)
    const content = buildServerIni(fields)
    const parsed = parseServerIni(content, 'master')
    assert.equal(parsed.fields.serverPort, 10999)
    assert.equal(parsed.fields.isMaster, true)
    assert.equal(parsed.fields.steamAuthPort, 8766)
  })

  it('offsets steam ports with game port block', () => {
    const master = defaultMasterServerIniFields(11004)
    assert.equal(master.steamAuthPort, 8771)
    assert.equal(master.steamMasterPort, 12351)
  })

  it('defaults caves ports offset from master', () => {
    const master = defaultMasterServerIniFields(10999)
    const caves = defaultCavesServerIniFields(master)
    assert.equal(caves.serverPort, 11000)
    assert.equal(caves.steamAuthPort, 8768)
    assert.equal(caves.isMaster, false)
  })

  it('detects port conflicts between shards', () => {
    const master = defaultMasterServerIniFields(10999)
    const caves = { ...defaultCavesServerIniFields(master), serverPort: 10999 }
    const errors = findPortConflictsBetweenShards(master, caves)
    assert.ok(errors.length > 0)
    assert.match(errors.join(' '), /10999/)
  })

  it('rejects caves with is_master true', () => {
    const fields = defaultCavesServerIniFields(defaultMasterServerIniFields())
    fields.isMaster = true
    const errors = validateServerIniFields(fields, 'caves')
    assert.ok(errors.some(e => e.includes('is_master')))
  })
})
