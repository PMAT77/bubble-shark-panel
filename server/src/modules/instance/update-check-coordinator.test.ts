import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createSerialTaskQueue } from './update-check-coordinator'

describe('更新检查串行队列', () => {
  it('前一个检查结束后才开始下一个', async () => {
    const queue = createSerialTaskQueue()
    const events: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    const first = queue.run(async () => {
      events.push('first:start')
      await gate
      events.push('first:end')
      return 1
    })
    const second = queue.run(async () => {
      events.push('second:start')
      return 2
    })

    await Promise.resolve()
    assert.deepEqual(events, ['first:start'])
    release()
    assert.equal(await first, 1)
    assert.equal(await second, 2)
    assert.deepEqual(events, ['first:start', 'first:end', 'second:start'])
  })

  it('一次检查失败不会堵住后续检查', async () => {
    const queue = createSerialTaskQueue()
    await assert.rejects(queue.run(async () => {
      throw new Error('check failed')
    }), /check failed/)
    assert.equal(await queue.run(async () => 'next'), 'next')
  })
})
