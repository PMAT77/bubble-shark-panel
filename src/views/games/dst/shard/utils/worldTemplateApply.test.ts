import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { OFFICIAL_WORLD_PRESETS } from '../../../../../../shared/constants/world-presets'
import {
  buildWorldConfigRows,
  resolveRowLevelProfile,
} from '../constants/dstWorldRuleCatalog'
import { buildAppliedOverrides, extractCustomizedOverrides } from './worldTemplateApply'

describe('worldTemplateApply', () => {
  it('extracts only non-default overrides for saving as template', () => {
    const extracted = extractCustomizedOverrides('master', 'rules', {
      autumn: 'longseason',
      winter: 'default',
      portalresurection: 'always',
      hounds: 'default',
    })
    assert.deepEqual(extracted, {
      autumn: 'longseason',
      portalresurection: 'always',
    })
  })

  it('resets previously customized keys back to catalog default when applying a new template', () => {
    const next = buildAppliedOverrides(
      'master',
      'rules',
      { portalresurection: 'always', resettime: 'none' },
      { autumn: 'longseason', hounds: 'rare' },
      { autumn: 'longseason', wildfires: 'never' },
    )
    assert.equal(next.portalresurection, 'always')
    assert.equal(next.resettime, 'none')
    assert.equal(next.autumn, 'default')
    assert.equal(next.hounds, 'default')
    assert.equal(next.wildfires, 'default')
  })

  it('keeps every official preset override valid in frontend catalog levels', () => {
    for (const preset of OFFICIAL_WORLD_PRESETS) {
      const shard = preset.worldKind === 'surface' ? 'master' : 'caves'
      const ruleRows = new Map(buildWorldConfigRows(shard, 'rules', []).map(row => [row.overrideKey, row]))
      const worldgenRows = new Map(buildWorldConfigRows(shard, 'worldgen', []).map(row => [row.overrideKey, row]))

      for (const [key, value] of Object.entries(preset.ruleOverrides)) {
        const row = ruleRows.get(key)
        assert.ok(row, `${preset.id} rule key ${key} missing in catalog`)
        const levels = resolveRowLevelProfile(row).levels
        assert.equal(levels.some(level => level.value === value), true, `${preset.id} rule ${key}=${value} invalid`)
      }

      for (const [key, value] of Object.entries(preset.worldgenOverrides)) {
        const row = worldgenRows.get(key)
        assert.ok(row, `${preset.id} worldgen key ${key} missing in catalog`)
        const levels = resolveRowLevelProfile(row).levels
        assert.equal(levels.some(level => level.value === value), true, `${preset.id} worldgen ${key}=${value} invalid`)
      }
    }
  })
})
