import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { triggerDatabaseRestoreProcessExit } from './db-backup-routes'

describe('triggerDatabaseRestoreProcessExit', () => {
  it('embedded 模式下先取消自启并等待优雅停服完成再退出', async () => {
    const events: string[] = []
    let resolveShutdown!: () => void
    const shutdownPromise = new Promise<void>((resolve) => {
      resolveShutdown = resolve
    })

    const exitTask = triggerDatabaseRestoreProcessExit({
      getRuntimeMode: () => 'embedded',
      cancelAutoStart: () => {
        events.push('cancelAutoStart')
      },
      shutdownEmbedded: async (timeoutMs) => {
        events.push(`shutdownEmbedded:${timeoutMs}`)
        await shutdownPromise
      },
      exit: (code) => {
        events.push(`exit:${code}`)
      },
      scheduleExit: () => {
        events.push('scheduleExit')
      },
    })

    await Promise.resolve()
    assert.deepEqual(events, ['cancelAutoStart', 'shutdownEmbedded:25000'])

    resolveShutdown()
    await exitTask
    assert.deepEqual(events, ['cancelAutoStart', 'shutdownEmbedded:25000', 'exit:1'])
  })

  it('embedded 模式下停服异常时记录日志后仍触发非零退出', async () => {
    const events: string[] = []
    const capturedErrors: unknown[] = []
    const boom = new Error('shutdown failed')

    await triggerDatabaseRestoreProcessExit({
      getRuntimeMode: () => 'embedded',
      cancelAutoStart: () => {
        events.push('cancelAutoStart')
      },
      shutdownEmbedded: async () => {
        events.push('shutdownEmbedded')
        throw boom
      },
      onShutdownError: (error) => {
        capturedErrors.push(error)
      },
      exit: (code) => {
        events.push(`exit:${code}`)
      },
    })

    assert.deepEqual(capturedErrors, [boom])
    assert.deepEqual(events, ['cancelAutoStart', 'shutdownEmbedded', 'exit:1'])
  })

  it('desktop 模式下同样先取消自启并等待优雅停服完成再退出', async () => {
    const events: string[] = []
    await triggerDatabaseRestoreProcessExit({
      getRuntimeMode: () => 'desktop',
      cancelAutoStart: () => {
        events.push('cancelAutoStart')
      },
      shutdownEmbedded: async (timeoutMs) => {
        events.push(`shutdownEmbedded:${timeoutMs}`)
      },
      exit: (code) => {
        events.push(`exit:${code}`)
      },
      scheduleExit: () => {
        events.push('scheduleExit')
      },
    })
    assert.deepEqual(events, ['cancelAutoStart', 'shutdownEmbedded:25000', 'exit:1'])
  })

  it('docker 与 native 模式下不调用嵌入式停服并按 200ms 延迟退出', async () => {
    for (const mode of ['docker', 'native'] as const) {
      const events: string[] = []
      await triggerDatabaseRestoreProcessExit({
        getRuntimeMode: () => mode,
        cancelAutoStart: () => {
          events.push('cancelAutoStart')
        },
        shutdownEmbedded: async () => {
          events.push('shutdownEmbedded')
        },
        exit: (code) => {
          events.push(`exit:${code}`)
        },
        scheduleExit: (callback, delayMs) => {
          events.push(`scheduleExit:${delayMs}`)
          callback()
        },
      })
      assert.deepEqual(events, ['scheduleExit:200', 'exit:1'])
    }
  })
})
