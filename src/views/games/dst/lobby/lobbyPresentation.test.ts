import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  formatLobbyRegionShort,
  LOBBY_PLATFORM_OPTIONS,
  normalizeLobbyDisplayTags,
} from './lobbyPresentation'

describe('lobbyPresentation', () => {
  it('only exposes Steam, WeGame, and Switch platforms', () => {
    assert.deepEqual(
      LOBBY_PLATFORM_OPTIONS.map(item => item.value),
      ['Steam', 'Rail', 'Switch'],
    )
  })

  it('filters machine tags and redundant English mode tags, and translates common tags', () => {
    const cleaned = normalizeLobbyDisplayTags(
      ['WS:AA', '简体中文 (simplified chinese)', 'survival', 'nanasora', 'superx', 'caves', 'mods', '简体中文'],
      { mode: 'survival', intent: 'cooperative' },
    )
    assert.deepEqual(cleaned, ['简体中文', 'nanasora', 'superx', '含洞穴'])
  })

  it('formats region codes into concise Chinese labels', () => {
    assert.equal(formatLobbyRegionShort('ap-east-1'), '香港')
    assert.equal(formatLobbyRegionShort('ap-southeast-1'), '新加坡')
    assert.equal(formatLobbyRegionShort('unknown-region'), 'unknown-region')
  })
})
