import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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
      assert.equal(opts?.tail, 1000)
      for (const text of lines) yield { text, stream: 'stdout' }
    },
  }, ref, startedAt)
  assert.equal(await read([echoed, error]), 'idle')
  assert.equal(await read([error, error]), 'retrying')
  assert.equal(await read([error, error, registered]), 'registered')
  assert.equal(await read([registered, error, error]), 'retrying')
})

it('falls back to master server_log.txt when runtime stdout was flooded past tail', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-lobby-fallback-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const logPath = path.join(dir, 'server_log.txt')
  const startedAt = new Date(Date.now() - 5_000).toISOString()
  fs.writeFileSync(logPath, [
    '[00:00:21]: [Error] Master Server Broadcast Error: E_ROWID_EXIST',
    '[00:00:26]: [Error] Master Server Broadcast Error: E_ROWID_EXIST',
    ...Array.from({ length: 120 }, (_, i) => `[00:00:30]: RemoteCommandInput: probe ${i}`),
  ].join('\n'))

  const state = await readStartupLobbyRegistration({
    async *logs() {
      yield { text: '[00:01:00]: RemoteCommandInput: probe tail', stream: 'stdout' }
    },
  }, { name: 'primary', id: 'current' }, startedAt, logPath)
  assert.equal(state, 'retrying')

  // 旧启动的日志文件不能污染本轮
  const oldTime = new Date(Date.parse(startedAt) - 10_000)
  fs.utimesSync(logPath, oldTime, oldTime)
  const stale = await readStartupLobbyRegistration({
    async *logs() {
      yield { text: '[00:01:00]: RemoteCommandInput: probe tail', stream: 'stdout' }
    },
  }, { name: 'primary', id: 'current' }, startedAt, logPath)
  assert.equal(stale, 'idle')
})
