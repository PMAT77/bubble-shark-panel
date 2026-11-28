import assert from 'node:assert/strict'
import { it } from 'node:test'
import { ROOM_SETTINGS_LABEL, splitRoomSettingsLinks, WHITELIST_DISABLED_WARNING } from './playerListWarning'

it('保留白名单提示的完整正文和房间设置链接', () => {
  const segments = splitRoomSettingsLinks(WHITELIST_DISABLED_WARNING)

  assert.deepEqual(segments.filter(segment => segment.link), [{ text: ROOM_SETTINGS_LABEL, link: true }])
  assert.equal(segments.map(segment => segment.text).join(''), WHITELIST_DISABLED_WARNING)
})
