import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  consoleCommandBodySchema,
  consoleExecuteBodySchema,
  consoleLogsQuerySchema,
  consoleStreamQuerySchema,
  consoleStreamTicketSchema,
} from '../../../../shared/contracts/console'

describe('console API contracts', () => {
  it('accepts explicit world targets while keeping the legacy selector narrow and rejecting ambiguous input', () => {
    const common = { instanceId: 'demo-instance', command: 'print(1)' }
    assert.equal(consoleCommandBodySchema.parse(common).shard, 'master')
    assert.equal(consoleCommandBodySchema.parse({ ...common, worldId: 'forest-two' }).worldId, 'forest-two')
    for (const target of [{ worldId: '../Forest' }, { shard: 'forest-two' }, { shard: 'caves', worldId: 'forest-two' }]) {
      assert.equal(consoleCommandBodySchema.safeParse({ ...common, ...target }).success, false)
    }
  })
  it('normalizes console log query defaults', () => {
    const result = consoleLogsQuerySchema.parse({
      instanceId: ' demo-instance ',
      afterId: '12',
    })

    assert.deepEqual(result, {
      instanceId: 'demo-instance',
      afterId: 12,
      stream: 'all',
    })
  })

  it('rejects invalid commands and stream tickets', () => {
    assert.equal(consoleCommandBodySchema.safeParse({
      instanceId: 'demo-instance',
      command: '   ',
      shard: 'unknown',
    }).success, false)
    assert.equal(consoleStreamQuerySchema.safeParse({
      instanceId: 'demo-instance',
      streamTicket: ' ',
    }).success, false)
  })

  it('accepts a valid stream ticket response', () => {
    assert.equal(consoleStreamTicketSchema.safeParse({
      ticket: 'opaque-ticket',
      expiresAt: '2026-07-22T10:00:00.000Z',
    }).success, true)
  })

  it('validates consoleExecuteBodySchema single, multi, all-running and mutual exclusion', () => {
    const common = { instanceId: 'demo-instance', command: 'c_save()' }
    assert.equal(consoleExecuteBodySchema.parse(common).shard, 'master')
    assert.equal(consoleExecuteBodySchema.parse(common).timeoutMs, 2500)
    assert.equal(consoleExecuteBodySchema.parse({ ...common, worldId: 'caves' }).worldId, 'caves')
    assert.equal(consoleExecuteBodySchema.parse({ ...common, worldId: 'caves' }).shard, undefined)
    assert.deepEqual(consoleExecuteBodySchema.parse({ ...common, worldIds: ['master', 'caves'] }).worldIds, ['master', 'caves'])
    assert.equal(consoleExecuteBodySchema.parse({ ...common, targetAllRunning: true }).targetAllRunning, true)
    assert.equal(consoleExecuteBodySchema.parse({ ...common, targetAllRunning: true }).shard, undefined)
    assert.equal(consoleExecuteBodySchema.safeParse({ ...common, shard: 'master', worldId: 'caves' }).success, false)
    assert.equal(consoleExecuteBodySchema.safeParse({ ...common, worldId: 'master', targetAllRunning: true }).success, false)
    assert.equal(consoleExecuteBodySchema.safeParse({ ...common, worldIds: ['master'], shard: 'master' }).success, false)
    assert.equal(consoleExecuteBodySchema.safeParse({ ...common, timeoutMs: 100 }).success, false)
    assert.equal(consoleExecuteBodySchema.safeParse({ ...common, timeoutMs: 9000 }).success, false)
  })
})
