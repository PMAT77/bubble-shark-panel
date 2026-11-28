import assert from 'node:assert/strict'
import { it } from 'node:test'
import { readStartupLobbyRegistration } from './startup-lobby'

it('uses the current primary log, ignoring command echoes and failures superseded by registration', async () => {
  const ref = { name: 'primary', id: 'current' }
  const startedAt = '2026-11-28T10:00:00.302Z'
  const error = '[00:00:21]: [Error] Master Server Broadcast Error: E_ROWID_EXIST'
  const registered = '[00:00:33]: Server registered via geo DNS in ap-east-1'
  const echoed = '[00:00:22]: RemoteCommandInput: print("[Error] Master Server Broadcast Error: E_ROWID_EXIST")'
  const read = (lines: string[]) => readStartupLobbyRegistration({
    async *logs(actual, opts) {
      assert.deepEqual(actual, ref)
      assert.equal(opts?.since, Math.floor(Date.parse(startedAt) / 1000))
      assert.equal(opts?.tail, 200)
      for (const text of lines) yield { text, stream: 'stdout' }
    },
  }, ref, startedAt)
  assert.equal(await read([echoed, error]), null)
  assert.equal(await read([error, error]), 'retrying')
  assert.equal(await read([error, error, registered]), 'registered')
  assert.equal(await read([registered, error, error]), 'retrying')
})
