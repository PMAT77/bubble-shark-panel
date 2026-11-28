import assert from 'node:assert/strict'
import { it } from 'node:test'
import { WORLD_CONFIG_KEYS } from '../../../../../../shared/constants/world-config-keys'
import { DST_WORLD_CONFIG_CATALOG } from './dstWorldRuleCatalog'

it('keeps editable frontend groups aligned with the server world configuration policy', () => {
  for (const kind of ['surface', 'caves'] as const) for (const tab of ['rules', 'worldgen'] as const) {
    const keys = [...new Set(DST_WORLD_CONFIG_CATALOG.filter(section => section.shard === (kind === 'surface' ? 'master' : 'caves') && section.tab === tab)
      .flatMap(section => section.entries.filter(entry => !entry.readOnly).map(entry => entry.overrideKey)))].sort()
    assert.deepEqual(keys, [...WORLD_CONFIG_KEYS[kind][tab]])
  }
})
