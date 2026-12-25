import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CONSOLE_COMMANDS,
  buildCommandDisplayTitle,
  filterSlashCommands,
  isDangerousRawCommand,
  searchConsoleCommands,
} from './consoleCommands'
import { searchDstPrefabs } from './dstPrefabDictionary'

describe('consoleCommands & dstPrefabDictionary', () => {
  it('never references single-player ThePlayer in any built-in dedicated server template', () => {
    for (const cmd of CONSOLE_COMMANDS) {
      const sampleValues: Record<string, string | number> = {}
      for (const param of cmd.params) {
        sampleValues[param.key] = param.defaultValue ?? (param.type === 'prefab' ? 'gears' : 'KU_abc123')
      }
      const lua = cmd.buildLua(sampleValues)
      assert.equal(lua.includes('ThePlayer'), false, `${cmd.id} should not use ThePlayer`)
      assert.equal(lua.includes('\n'), false, `${cmd.id} generated multiline Lua`)
      assert.equal(lua.includes('\r'), false, `${cmd.id} generated CR Lua`)
    }
  })

  it('escapes quotes and newlines in user-supplied text params', () => {
    const announce = CONSOLE_COMMANDS.find(cmd => cmd.id === 'admin-announce')!
    const lua = announce.buildLua({ message: '你好 "朋友"\n10分钟后重启' })
    assert.equal(lua.includes('\n'), false)
    assert.ok(lua.includes('\\"朋友\\"'))
  })

  it('matches slash commands with Chinese aliases, favorites and custom entries', () => {
    const favorites = [
      { id: 'f1', kind: 'builtin' as const, commandId: 'player-revive-all', createdAt: '2026-01-01T00:00:00Z' },
      { id: 'f2', kind: 'custom' as const, name: '刷十个齿轮', command: 'print("gears")', description: '自定义', createdAt: '2026-01-01T00:00:00Z' },
    ]
    const reviveHits = filterSlashCommands('/重生', favorites)
    assert.ok(reviveHits.some(hit => hit.commandId === 'player-revive-one'))
    assert.ok(reviveHits.some(hit => hit.commandId === 'player-revive-all'))
    // 收藏项应排在非收藏同匹配项之前
    assert.equal(reviveHits[0]?.commandId, 'player-revive-all')

    const customHits = filterSlashCommands('/刷十个', favorites)
    assert.equal(customHits[0]?.kind, 'custom')
    assert.equal(customHits[0]?.title, '刷十个齿轮')

    assert.deepEqual(filterSlashCommands('c_save()', favorites), [])
    assert.ok(searchConsoleCommands('季节', 'world').length >= 1)
    assert.deepEqual(searchConsoleCommands('', 'favorites', favorites).map(cmd => cmd.id), ['player-revive-all'])
  })

  it('searches DST prefabs by Chinese label, pinyin alias and code', () => {
    assert.ok(searchDstPrefabs('齿轮').some(item => item.code === 'gears'))
    assert.ok(searchDstPrefabs('julu').some(item => item.code === 'deerclops'))
    assert.ok(searchDstPrefabs('hambat').some(item => item.label === '火腿棒'))
    assert.ok(searchDstPrefabs('肉丸', 'food').some(item => item.code === 'meatballs'))
  })

  it('formats readable titles and flags dangerous raw Lua', () => {
    const give = CONSOLE_COMMANDS.find(cmd => cmd.id === 'item-give-player')!
    const players = new Map([['KU_123', '小明']])
    assert.equal(
      buildCommandDisplayTitle(give, { player: 'KU_123', prefab: 'gears', count: 20 }, players),
      '发放物品 · 齿轮 (gears) ×20 → 小明',
    )
    assert.equal(isDangerousRawCommand('c_regenerateworld()'), true)
    assert.equal(isDangerousRawCommand('for _,v in pairs(Ents) do v:Remove() end'), true)
    assert.equal(isDangerousRawCommand('c_save()'), false)
  })
})
