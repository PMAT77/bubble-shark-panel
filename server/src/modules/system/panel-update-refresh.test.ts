import assert from 'node:assert/strict'
import { it } from 'node:test'
import { panelUpdateStatusSchema } from '../../../../shared/contracts/system'
import { getCachedPanelUpdateStatus, refreshPanelUpdateStatus } from './panel-update'

it('shares a release check, caches the complete runtime status and allows a fresh check after failure', async (t) => {
  const original = { ...process.env }
  t.after(() => {
    for (const key of ['BSP_RUNTIME_MODE', 'BSP_RELEASE_VERSION', 'DOCKER_HOST']) {
      if (original[key] === undefined) delete process.env[key]
      else process.env[key] = original[key]
    }
  })
  process.env.BSP_RELEASE_VERSION = 'v0.23.0'
  process.env.DOCKER_HOST = 'unix:///bsp-refactor-test/missing.sock'
  const fetchStub = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }))
  for (const mode of ['native', 'docker'] as const) {
    process.env.BSP_RUNTIME_MODE = mode
    let resolveRelease!: (response: Response) => void
    let releases = 0
    fetchStub.mock.mockImplementation(async (url) => {
      if (!String(url).endsWith('/releases/latest')) return new Response(null, { status: 404 })
      releases++
      return new Promise<Response>(resolve => { resolveRelease = resolve })
    })
    const first = refreshPanelUpdateStatus()
    const second = refreshPanelUpdateStatus()
    assert.equal(releases, 1)
    resolveRelease(new Response(null, { status: 404 }))
    const status = await first
    assert.equal(await second, status)
    assert.equal(getCachedPanelUpdateStatus(), status)
    assert.equal(status.runtimeMode, mode)
    assert.equal(status.checking, false)
    assert.equal(status.release, null)
    assert.deepEqual(panelUpdateStatusSchema.parse(status), status)
    const retry = refreshPanelUpdateStatus()
    assert.equal(releases, 2)
    assert.equal(getCachedPanelUpdateStatus().checking, true)
    resolveRelease(Response.json({ tag_name: 'v0.24.0' }))
    const result = await retry
    assert.equal(result.release?.tagName, 'v0.24.0')
    if (mode === 'native') assert.equal(result.updateKind, 'newer')
  }
})

