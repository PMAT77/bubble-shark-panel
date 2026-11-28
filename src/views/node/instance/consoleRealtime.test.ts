import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createConsoleRealtime } from './consoleRealtime'

it('drops stale tickets and events, reconnects once and stops both polling intervals', async (t) => {
  const streams: Stream[] = []
  class Stream extends EventTarget {
    closed = false
    onerror?: () => void
    readonly url: string
    constructor(url: string) { super(); this.url = url; streams.push(this) }
    close() { this.closed = true }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'EventSource')
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: Stream })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'EventSource', original)
    else Reflect.deleteProperty(globalThis, 'EventSource')
  })
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const tickets: Array<(ticket: { data: { ticket: string, expiresAt: string } }) => void> = []
  let instanceId = 'A'
  let logs = 0
  let info = 0
  const delivered: number[] = []
  const running: boolean[] = []
  const realtime = createConsoleRealtime({
    instanceId: () => instanceId, isLoggedIn: () => true,
    api: {
      createInstanceConsoleStreamTicket: () => new Promise(resolve => tickets.push(resolve)),
      buildInstanceConsoleStreamUrl: (id, ticket) => id + '/' + ticket,
    },
    setRunning: state => running.push(state), appendLine: line => delivered.push(line.id),
    refreshLogs: async () => { logs++ }, refreshConnectInfo: async () => { info++ }, syncStartup() {},
  })
  t.after(() => realtime.stop())
  const ticket = { data: { ticket: 'test', expiresAt: '2030-01-01T00:00:00Z' } }
  realtime.start()
  realtime.stop()
  instanceId = 'B'
  realtime.start()
  realtime.start()
  assert.equal(tickets.length, 2)
  tickets[0]!(ticket)
  tickets[1]!(ticket)
  await Promise.resolve()
  assert.deepEqual(streams.map(stream => stream.url), ['B/test'])
  const first = streams[0]!
  first.dispatchEvent(new MessageEvent('ready', { data: '{"running":true}' }))
  first.dispatchEvent(new MessageEvent('log', { data: '{"id":1}' }))
  first.onerror!()
  first.onerror!()
  assert.equal(first.closed, true)
  first.dispatchEvent(new MessageEvent('log', { data: '{"id":2}' }))
  assert.deepEqual(delivered, [1])
  assert.deepEqual(running, [true])
  t.mock.timers.tick(2999)
  assert.equal(tickets.length, 2)
  t.mock.timers.tick(1)
  assert.equal(tickets.length, 3)
  tickets[2]!(ticket)
  await Promise.resolve()
  t.mock.timers.tick(2000)
  assert.equal(logs, 1)
  for (let tick = 0; tick < 5; tick++) t.mock.timers.tick(5000)
  assert.deepEqual([logs, info], [6, 1])
  realtime.stop()
  assert.equal(streams[1]!.closed, true)
  t.mock.timers.tick(30000)
  assert.deepEqual([tickets.length, logs, info], [3, 6, 1])
})

