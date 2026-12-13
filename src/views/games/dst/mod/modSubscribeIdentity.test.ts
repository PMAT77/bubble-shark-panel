import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ModIdentityResolveResult } from '@/api/modules/mod'
import { enrichSubscribedModIdentity } from './modSubscribeIdentity'

const INSTANCE_ID = 'inst-1'
const WORKSHOP_ID = '3832897419'

function resolveResult(overrides: Partial<ModIdentityResolveResult> = {}): ModIdentityResolveResult {
  return {
    instanceId: INSTANCE_ID,
    resolvedIds: [WORKSHOP_ID],
    unresolvedIds: [],
    upstreamOk: true,
    message: null,
    ...overrides,
  }
}

describe('enrichSubscribedModIdentity', () => {
  it('reloads once after the server resolved the current mod', async () => {
    const resolved: Array<[string, string[]]> = []
    let reloads = 0
    const refreshed = await enrichSubscribedModIdentity({
      instanceId: INSTANCE_ID,
      workshopId: WORKSHOP_ID,
      isCurrent: () => true,
      reload: async () => { reloads += 1 },
      resolve: async (instanceId, workshopIds) => {
        resolved.push([instanceId, workshopIds])
        return { data: resolveResult() }
      },
    })

    assert.equal(refreshed, true)
    assert.equal(reloads, 1)
    assert.deepEqual(resolved, [[INSTANCE_ID, [WORKSHOP_ID]]])
  })

  it('does nothing when the server resolved nothing', async () => {
    let reloads = 0
    const refreshed = await enrichSubscribedModIdentity({
      instanceId: INSTANCE_ID,
      workshopId: WORKSHOP_ID,
      isCurrent: () => true,
      reload: async () => { reloads += 1 },
      resolve: async () => ({ data: resolveResult({ resolvedIds: [], unresolvedIds: [WORKSHOP_ID] }) }),
    })

    assert.equal(refreshed, false)
    assert.equal(reloads, 0)
  })

  it('skips the request when the page already moved on', async () => {
    let resolves = 0
    const refreshed = await enrichSubscribedModIdentity({
      instanceId: INSTANCE_ID,
      workshopId: WORKSHOP_ID,
      isCurrent: () => false,
      reload: async () => {},
      resolve: async () => {
        resolves += 1
        return { data: resolveResult() }
      },
    })

    assert.equal(refreshed, false)
    assert.equal(resolves, 0)
  })

  it('drops the reload when the page moved on during the request', async () => {
    let currentChecks = 0
    let reloads = 0
    const refreshed = await enrichSubscribedModIdentity({
      instanceId: INSTANCE_ID,
      workshopId: WORKSHOP_ID,
      isCurrent: () => {
        currentChecks += 1
        return currentChecks === 1
      },
      reload: async () => { reloads += 1 },
      resolve: async () => ({ data: resolveResult() }),
    })

    assert.equal(refreshed, false)
    assert.equal(reloads, 0)
  })

  it('stays silent when the request fails', async () => {
    let reloads = 0
    const refreshed = await enrichSubscribedModIdentity({
      instanceId: INSTANCE_ID,
      workshopId: WORKSHOP_ID,
      isCurrent: () => true,
      reload: async () => { reloads += 1 },
      resolve: async () => { throw new Error('offline') },
    })

    assert.equal(refreshed, false)
    assert.equal(reloads, 0)
  })
})
