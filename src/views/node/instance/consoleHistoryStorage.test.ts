import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CONSOLE_HISTORY_LIMIT,
  addCustomFavorite,
  clearConsoleHistory,
  loadConsoleFavorites,
  loadConsoleHistory,
  removeFavorite,
  saveConsoleFavorites,
  saveConsoleHistory,
  toggleBuiltinFavorite,
} from './consoleHistoryStorage'

function createMemoryStorage() {
  const data = new Map<string, string>()
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) },
  }
}

describe('consoleHistoryStorage', () => {
  it('isolates history per instance and trims to CONSOLE_HISTORY_LIMIT', () => {
    const storage = createMemoryStorage()
    const records = Array.from({ length: CONSOLE_HISTORY_LIMIT + 10 }, (_, idx) => ({
      id: `r-${idx}`,
      at: '2026-12-25T00:00:00.000Z',
      title: `命令 ${idx}`,
      command: `print(${idx})`,
      targetLabel: '地上',
      pending: true,
      results: [{
        worldId: 'master',
        worldName: '地上',
        status: 'ok' as const,
        output: String(idx),
        rawError: null,
        friendlyMessage: String(idx),
        durationMs: 10,
      }],
    }))

    saveConsoleHistory('inst-a', records, storage)
    saveConsoleHistory('inst-b', records.slice(0, 2), storage)

    const loadedA = loadConsoleHistory('inst-a', storage)
    assert.equal(loadedA.length, CONSOLE_HISTORY_LIMIT)
    assert.equal(loadedA[0]?.id, 'r-10')
    assert.equal(loadedA.at(-1)?.pending, false)

    assert.equal(loadConsoleHistory('inst-b', storage).length, 2)
    clearConsoleHistory('inst-a', storage)
    assert.equal(loadConsoleHistory('inst-a', storage).length, 0)
    assert.equal(loadConsoleHistory('inst-b', storage).length, 2)
  })

  it('supports toggling built-in favorites and CRUD for custom favorites', () => {
    const storage = createMemoryStorage()
    let favs = loadConsoleFavorites(storage)
    assert.deepEqual(favs, [])

    favs = toggleBuiltinFavorite(favs, 'world-save')
    assert.equal(favs.length, 1)
    assert.equal(favs[0]?.kind, 'builtin')

    favs = addCustomFavorite(favs, { name: '查看天数', command: 'print(TheWorld.state.cycles)', description: '测试' })
    saveConsoleFavorites(favs, storage)

    const reloaded = loadConsoleFavorites(storage)
    assert.equal(reloaded.length, 2)
    assert.equal(reloaded[0]?.kind, 'custom')

    const afterRemove = removeFavorite(reloaded, reloaded[0]!.id)
    assert.equal(afterRemove.length, 1)

    const toggledOff = toggleBuiltinFavorite(afterRemove, 'world-save')
    assert.equal(toggledOff.length, 0)
  })

  it('tolerates corrupted JSON in storage', () => {
    const storage = createMemoryStorage()
    storage.setItem('bsp:console-history:inst-x', '{bad json')
    storage.setItem('bsp:console-favorites', '{bad json')
    assert.deepEqual(loadConsoleHistory('inst-x', storage), [])
    assert.deepEqual(loadConsoleFavorites(storage), [])
  })
})
