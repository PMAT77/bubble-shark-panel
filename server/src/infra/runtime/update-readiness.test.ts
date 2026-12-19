import assert from 'node:assert/strict'
import process from 'node:process'
import { describe, it } from 'node:test'
import { resolveUpdateQueryReadiness } from './index'

describe('更新查询运行环境', () => {
  it('直接进程模式不依赖 systemd user 或 Docker 探测', async () => {
    const previousMode = process.env.BSP_RUNTIME_MODE
    try {
      for (const mode of ['native', 'embedded', 'desktop']) {
        process.env.BSP_RUNTIME_MODE = mode
        assert.deepEqual(await resolveUpdateQueryReadiness(), { ready: true })
      }
    }
    finally {
      if (previousMode === undefined) delete process.env.BSP_RUNTIME_MODE
      else process.env.BSP_RUNTIME_MODE = previousMode
    }
  })
})
