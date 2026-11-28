import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  consoleCommandBodySchema,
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
})
