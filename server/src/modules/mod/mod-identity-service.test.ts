import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { WorkshopModMetadata } from '../../infra/game-adapter/dst/steam-workshop'
import { resolveInstanceModIdentity } from './mod-identity-service'

interface TestMod {
  workshopId: string
  name: string
  previewImage: string | null
}

const INSTANCE_ID = 'inst-1'
const WORKSHOP_ID = '3832897419'

function createMod(overrides: Partial<TestMod> = {}): TestMod {
  return {
    workshopId: WORKSHOP_ID,
    name: `工坊 ${WORKSHOP_ID}`,
    previewImage: null,
    ...overrides,
  }
}

function metadata(title: string | null, previewImage: string | null): WorkshopModMetadata {
  return { title, previewImage, updatedAt: null, fileSize: null }
}

describe('resolveInstanceModIdentity', () => {
  it('fills name and preview from workshop metadata', async () => {
    const patches: Array<Record<string, unknown>> = []
    const result = await resolveInstanceModIdentity({ instanceId: INSTANCE_ID, workshopIds: [WORKSHOP_ID] }, {
      listMods: async () => [createMod()],
      getMod: async () => createMod(),
      updateMod: async (_instanceId, _workshopId, patch) => {
        patches.push(patch)
        return createMod(patch)
      },
      fetchMetadata: async () => ({
        ok: true,
        items: new Map([[WORKSHOP_ID, metadata('Real Mod', 'https://img.example/cover.jpg')]]),
      }),
    })

    assert.deepEqual(result.resolvedIds, [WORKSHOP_ID])
    assert.deepEqual(result.unresolvedIds, [])
    assert.equal(result.upstreamOk, true)
    assert.deepEqual(patches, [{ name: 'Real Mod', previewImage: 'https://img.example/cover.jpg' }])
  })

  it('does not ask Steam when both fields are already usable', async () => {
    let fetched = false
    const result = await resolveInstanceModIdentity({ instanceId: INSTANCE_ID, workshopIds: [WORKSHOP_ID] }, {
      listMods: async () => [createMod({ name: 'Real Mod', previewImage: 'https://img.example/cover.jpg' })],
      getMod: async () => createMod(),
      updateMod: async () => createMod(),
      fetchMetadata: async () => {
        fetched = true
        return { ok: true, items: new Map() }
      },
    })

    assert.equal(fetched, false)
    assert.deepEqual(result.resolvedIds, [])
    assert.deepEqual(result.unresolvedIds, [])
  })

  it('only patches the fields that are still missing', async () => {
    const patches: Array<Record<string, unknown>> = []
    await resolveInstanceModIdentity({ instanceId: INSTANCE_ID, workshopIds: [WORKSHOP_ID] }, {
      listMods: async () => [createMod({ name: 'Real Mod', previewImage: null })],
      getMod: async () => createMod({ name: 'Real Mod', previewImage: null }),
      updateMod: async (_instanceId, _workshopId, patch) => {
        patches.push(patch)
        return createMod({ name: 'Real Mod', previewImage: patch.previewImage ?? null })
      },
      fetchMetadata: async () => ({
        ok: true,
        items: new Map([[WORKSHOP_ID, metadata('Other Title', 'https://img.example/cover.jpg')]]),
      }),
    })

    assert.deepEqual(patches, [{ previewImage: 'https://img.example/cover.jpg' }])
  })

  it('re-reads before writing so a completed download is not overwritten', async () => {
    let updates = 0
    const result = await resolveInstanceModIdentity({ instanceId: INSTANCE_ID, workshopIds: [WORKSHOP_ID] }, {
      listMods: async () => [createMod()],
      getMod: async () => createMod({ name: 'Downloaded Name', previewImage: 'https://img.example/new.jpg' }),
      updateMod: async () => {
        updates += 1
        return createMod()
      },
      fetchMetadata: async () => ({
        ok: true,
        items: new Map([[WORKSHOP_ID, metadata('Workshop Name', 'https://img.example/old.jpg')]]),
      }),
    })

    assert.equal(updates, 0)
    assert.deepEqual(result.resolvedIds, [])
    assert.deepEqual(result.unresolvedIds, [WORKSHOP_ID])
  })

  it('reports upstream failures without writing', async () => {
    let updates = 0
    const result = await resolveInstanceModIdentity({ instanceId: INSTANCE_ID, workshopIds: [WORKSHOP_ID] }, {
      listMods: async () => [createMod()],
      getMod: async () => createMod(),
      updateMod: async () => {
        updates += 1
        return createMod()
      },
      fetchMetadata: async () => ({ ok: false, message: '工坊不可达', items: new Map() }),
    })

    assert.equal(result.upstreamOk, false)
    assert.equal(result.message, '工坊不可达')
    assert.deepEqual(result.unresolvedIds, [WORKSHOP_ID])
    assert.equal(updates, 0)
  })

  it('marks ids with empty metadata as unresolved', async () => {
    let updates = 0
    const result = await resolveInstanceModIdentity({ instanceId: INSTANCE_ID, workshopIds: [WORKSHOP_ID] }, {
      listMods: async () => [createMod()],
      getMod: async () => createMod(),
      updateMod: async () => {
        updates += 1
        return createMod()
      },
      fetchMetadata: async () => ({
        ok: true,
        items: new Map([[WORKSHOP_ID, metadata(null, null)]]),
      }),
    })

    assert.deepEqual(result.unresolvedIds, [WORKSHOP_ID])
    assert.equal(updates, 0)
  })

  it('reports ids that do not belong to the instance', async () => {
    let fetched = false
    const result = await resolveInstanceModIdentity({ instanceId: INSTANCE_ID, workshopIds: ['999'] }, {
      listMods: async () => [],
      getMod: async () => undefined,
      updateMod: async () => undefined,
      fetchMetadata: async () => {
        fetched = true
        return { ok: true, items: new Map() }
      },
    })

    assert.deepEqual(result.unresolvedIds, ['999'])
    assert.equal(fetched, false)
  })

  it('keeps processing when one write fails', async () => {
    const result = await resolveInstanceModIdentity({ instanceId: INSTANCE_ID, workshopIds: ['1', '2'] }, {
      listMods: async () => [
        createMod({ workshopId: '1' }),
        createMod({ workshopId: '2' }),
      ],
      getMod: async (_instanceId, workshopId) => createMod({ workshopId }),
      updateMod: async (_instanceId, workshopId, patch) => {
        if (workshopId === '1') {
          throw new Error('db down')
        }
        return createMod({ workshopId, ...patch })
      },
      fetchMetadata: async () => ({
        ok: true,
        items: new Map([
          ['1', metadata('One', 'https://img.example/1.jpg')],
          ['2', metadata('Two', 'https://img.example/2.jpg')],
        ]),
      }),
    })

    assert.deepEqual(result.resolvedIds, ['2'])
    assert.deepEqual(result.unresolvedIds, ['1'])
  })

  it('deduplicates and trims requested ids', async () => {
    const requested: string[][] = []
    await resolveInstanceModIdentity({ instanceId: INSTANCE_ID, workshopIds: [' 1 ', '1'] }, {
      listMods: async () => [createMod({ workshopId: '1' })],
      getMod: async () => createMod({ workshopId: '1' }),
      updateMod: async () => createMod({ workshopId: '1', name: 'One' }),
      fetchMetadata: async (ids) => {
        requested.push(ids)
        return { ok: true, items: new Map([['1', metadata('One', 'https://img.example/1.jpg')]]) }
      },
    })

    assert.deepEqual(requested, [['1']])
  })
})
