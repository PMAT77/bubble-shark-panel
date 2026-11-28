import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { defaultMasterServerIniFields, readServerIni } from './server-ini.ts'
import { applyDstPortBlockToInstall, DST_PORT_BLOCK_STRIDE, shouldReserveInstanceDstPorts } from './port-allocation.ts'
import { ensureDstCavesShardConfig, ensureDstClusterConfig } from './cluster-config'
import { resolveShardServerIniPath } from './shard-layout'
import { DST_DEFAULT_GAME_PORT } from './constants.ts'

describe('shouldReserveInstanceDstPorts', () => {
  it('reserves all instances by default', () => {
    assert.equal(shouldReserveInstanceDstPorts('stopped'), true)
    assert.equal(shouldReserveInstanceDstPorts('running'), true)
  })

  it('only reserves running instances when onlyRunning is set', () => {
    assert.equal(shouldReserveInstanceDstPorts('stopped', { onlyRunning: true }), false)
    assert.equal(shouldReserveInstanceDstPorts('running', { onlyRunning: true }), true)
    assert.equal(shouldReserveInstanceDstPorts('error', { onlyRunning: true }), false)
  })
})

describe('DST multi-instance port blocks', () => {
  it('reallocates ports without changing world identity or extension settings', (t) => {
    const installPath = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-port-identity-'))
    t.after(() => fs.rmSync(installPath, { recursive: true, force: true }))
    ensureDstClusterConfig(installPath, { gamePort: 10999 })
    ensureDstCavesShardConfig(installPath)
    for (const shard of ['master', 'caves'] as const) {
      const ini = resolveShardServerIniPath(installPath, shard)
      const content = fs.readFileSync(ini, 'utf8').replace(/name = (Master|Caves)/, `name = Original ${shard}`)
      fs.writeFileSync(ini, content.replace('[SHARD]', `[SHARD]\nid = ${shard === 'master' ? '1' : '83292376'}\nmaster_ip = retained-host`))
    }
    applyDstPortBlockToInstall(installPath, 11004)
    for (const [shard, port] of [['master', 11004], ['caves', 11005]] as const) {
      const content = fs.readFileSync(resolveShardServerIniPath(installPath, shard), 'utf8')
      const fields = readServerIni(content)
      assert.equal(fields.shardId, shard === 'master' ? '1' : '83292376')
      assert.equal(fields.shardName, `Original ${shard}`)
      assert.equal(fields.serverPort, port)
      assert.match(content, /master_ip = retained-host/)
    }
  })

  it('offsets steam ports when gamePort differs from default', () => {
    const block1 = defaultMasterServerIniFields(DST_DEFAULT_GAME_PORT + DST_PORT_BLOCK_STRIDE)
    assert.equal(block1.serverPort, 11004)
    assert.equal(block1.steamAuthPort, 8771)
    assert.equal(block1.steamMasterPort, 12351)
  })
})
