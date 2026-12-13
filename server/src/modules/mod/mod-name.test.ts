import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isPlaceholderModName } from './mod-name'

describe('isPlaceholderModName', () => {
  it('matches panel-generated placeholders', () => {
    for (const name of [
      'workshop-3832897419',
      'Workshop Mod 3832897419',
      'workshop mod 42',
      '工坊 3832897419',
      '工坊3832897419',
      '  workshop-42  ',
    ]) {
      assert.equal(isPlaceholderModName(name), true, name)
    }
  })

  it('keeps real mod names', () => {
    for (const name of [
      'Global Positions',
      '工坊 Mod',
      'Workshop Mod',
      'workshop-abc',
      'My 工坊 42',
    ]) {
      assert.equal(isPlaceholderModName(name), false, name)
    }
  })
})
