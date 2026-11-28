import assert from 'node:assert/strict'
import { it } from 'node:test'
import Fastify from 'fastify'
import { registerInstanceContentRouteGuards } from './routes'
import { InstanceContentBusyError, withInstanceContentActivity, withInstanceContentOperation, beginInstanceContentActivity, markContentRecoveryFailed } from './operation'

it('allows an internal activity to take a backup lock but rejects a competing request', async () => {
  const app = Fastify()
  registerInstanceContentRouteGuards(app)
  app.post('/app/instance/update', async request => withInstanceContentOperation((request.body as { id: string }).id, async () => ({ updated: true })))
  const response = await app.inject({ method: 'POST', url: '/app/instance/update', payload: { id: 'coordinator' } })
  assert.deepEqual(JSON.parse(response.body), { updated: true })
  let release!: () => void
  const operation = withInstanceContentOperation('coordinator', () => new Promise<void>(resolve => release = resolve))
  try {
    const blocked = await app.inject({ method: 'POST', url: '/app/instance/update', payload: { id: 'coordinator' } })
    assert.match(JSON.parse(blocked.body).error, /正在执行/)
  }
  finally { release(); await operation; await app.close() }
})

it('keeps activity locks until asynchronous work completes and rejects nested content transactions', async () => {
  let release!: () => void
  const activity = withInstanceContentActivity('coordinator-async', () => new Promise<void>(resolve => release = resolve))
  try { await assert.rejects(withInstanceContentOperation('coordinator-async', async () => {}), /正在执行/) }
  finally { release(); await activity }
  await withInstanceContentOperation('coordinator-async', async () => {
    const end = beginInstanceContentActivity('coordinator-async')
    end()
    await assert.rejects(withInstanceContentOperation('coordinator-async', async () => {}), /正在执行/)
  })
})

it('waits for a competing activity before starting an opted-in transaction', async () => {
  const id = 'coordinator-wait'
  const activity = beginInstanceContentActivity(id)
  let calls = 0
  const transaction = withInstanceContentOperation(id, async () => ++calls, { waitMs: 1000 })
  assert.equal(calls, 0)
  activity()
  assert.equal(await transaction, 1)
})

it('bounds the wait and honors content recovery protection', async () => {
  const id = 'coordinator-wait-timeout'
  const release = beginInstanceContentActivity(id)
  const unexpected = async () => assert.fail('must not start the transaction')
  try {
    await assert.rejects(withInstanceContentOperation(id, unexpected, { waitMs: 20 }), InstanceContentBusyError)
    const waiting = withInstanceContentOperation(id, unexpected, { waitMs: 1000 })
    markContentRecoveryFailed(id, true)
    release()
    await assert.rejects(waiting, /未完成的内容恢复/)
  } finally {
    release()
    markContentRecoveryFailed(id, false)
  }
})
