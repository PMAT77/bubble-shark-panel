import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { buildNodeChildEnv } from './node-child-env'

describe('buildNodeChildEnv', () => {
  it('injects ELECTRON_RUN_AS_NODE=1 when running under Electron', () => {
    const sandboxEnv = buildNodeChildEnv({}, { electron: '35.2.0' })
    assert.deepEqual(sandboxEnv, { ELECTRON_RUN_AS_NODE: '1' })

    const inheritedEnv = buildNodeChildEnv(
      { FOO: 'bar' },
      { electron: '35.2.0' },
    )
    assert.equal(inheritedEnv.FOO, 'bar')
    assert.equal(inheritedEnv.ELECTRON_RUN_AS_NODE, '1')
  })

  it('keeps base env unchanged outside Electron', () => {
    const sandboxEnv = buildNodeChildEnv({}, {})
    assert.deepEqual(sandboxEnv, {})
  })

  it('wires buildNodeChildEnv into all three process.execPath spawn/fork call sites', () => {
    const serverSrc = path.resolve(import.meta.dirname, '..')
    for (const rel of [
      'infra/game-adapter/dst/modinfo-reader.ts',
      'infra/game-adapter/dst/workshop-worker.ts',
      'plugins/host.ts',
    ]) {
      const text = fs.readFileSync(path.join(serverSrc, rel), 'utf8')
      assert.match(text, /\bbuildNodeChildEnv\(/, `${rel} must wrap child env with buildNodeChildEnv`)
    }
  })
})
