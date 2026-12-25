import type { ConsoleExecuteWorldResultDto } from '@/api/modules/instance'
import type { ConsoleFavoriteItem } from './consoleCommands'

export const CONSOLE_HISTORY_KEY_PREFIX = 'bsp:console-history:'
export const CONSOLE_FAVORITES_KEY = 'bsp:console-favorites'
export const CONSOLE_HISTORY_LIMIT = 50

export interface ConsoleCommandHistoryRecord {
  id: string
  at: string
  title: string
  command: string
  commandId?: string
  targetLabel: string
  pending?: boolean
  results: ConsoleExecuteWorldResultDto[]
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function getDefaultStorage(): StorageLike | null {
  if (typeof globalThis === 'undefined' || !('localStorage' in globalThis)) {
    return null
  }
  try {
    return globalThis.localStorage
  }
  catch {
    return null
  }
}

function historyStorageKey(instanceId: string): string {
  return `${CONSOLE_HISTORY_KEY_PREFIX}${instanceId.trim()}`
}

function isValidResult(item: unknown): item is ConsoleExecuteWorldResultDto {
  if (!item || typeof item !== 'object') return false
  const rec = item as Record<string, unknown>
  return typeof rec.worldId === 'string'
    && typeof rec.worldName === 'string'
    && (rec.status === 'ok' || rec.status === 'error' || rec.status === 'sent' || rec.status === 'timeout')
    && typeof rec.output === 'string'
    && (rec.rawError === null || typeof rec.rawError === 'string')
    && typeof rec.friendlyMessage === 'string'
    && typeof rec.durationMs === 'number'
}

export function loadConsoleHistory(instanceId: string, storage: StorageLike | null = getDefaultStorage()): ConsoleCommandHistoryRecord[] {
  if (!instanceId.trim() || !storage) return []
  try {
    const raw = storage.getItem(historyStorageKey(instanceId))
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const records: ConsoleCommandHistoryRecord[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      if (typeof rec.id !== 'string' || typeof rec.at !== 'string' || typeof rec.title !== 'string' || typeof rec.command !== 'string') {
        continue
      }
      const results = Array.isArray(rec.results) ? rec.results.filter(isValidResult) : []
      records.push({
        id: rec.id,
        at: rec.at,
        title: rec.title,
        command: rec.command,
        ...(typeof rec.commandId === 'string' ? { commandId: rec.commandId } : {}),
        targetLabel: typeof rec.targetLabel === 'string' ? rec.targetLabel : '地上',
        pending: false,
        results,
      })
    }
    return records.slice(-CONSOLE_HISTORY_LIMIT)
  }
  catch {
    return []
  }
}

export function saveConsoleHistory(
  instanceId: string,
  records: readonly ConsoleCommandHistoryRecord[],
  storage: StorageLike | null = getDefaultStorage(),
): void {
  if (!instanceId.trim() || !storage) return
  try {
    const trimmed = records
      .slice(-CONSOLE_HISTORY_LIMIT)
      .map(({ pending: _pending, ...rest }) => rest)
    storage.setItem(historyStorageKey(instanceId), JSON.stringify(trimmed))
  }
  catch {
    // 忽略无痕模式或存储配额异常
  }
}

export function clearConsoleHistory(instanceId: string, storage: StorageLike | null = getDefaultStorage()): void {
  if (!instanceId.trim() || !storage) return
  try {
    storage.removeItem(historyStorageKey(instanceId))
  }
  catch {
    // 忽略存储异常
  }
}

export function loadConsoleFavorites(storage: StorageLike | null = getDefaultStorage()): ConsoleFavoriteItem[] {
  if (!storage) return []
  try {
    const raw = storage.getItem(CONSOLE_FAVORITES_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const result: ConsoleFavoriteItem[] = []
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue
      const rec = entry as Record<string, unknown>
      if (rec.kind === 'builtin' && typeof rec.id === 'string' && typeof rec.commandId === 'string') {
        result.push({
          id: rec.id,
          kind: 'builtin',
          commandId: rec.commandId,
          createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : new Date(0).toISOString(),
        })
      }
      else if (rec.kind === 'custom' && typeof rec.id === 'string' && typeof rec.name === 'string' && typeof rec.command === 'string') {
        result.push({
          id: rec.id,
          kind: 'custom',
          name: rec.name.trim(),
          command: rec.command.trim(),
          description: typeof rec.description === 'string' ? rec.description.trim() : '',
          createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : new Date(0).toISOString(),
        })
      }
    }
    return result
  }
  catch {
    return []
  }
}

export function saveConsoleFavorites(favorites: readonly ConsoleFavoriteItem[], storage: StorageLike | null = getDefaultStorage()): void {
  if (!storage) return
  try {
    storage.setItem(CONSOLE_FAVORITES_KEY, JSON.stringify(favorites))
  }
  catch {
    // 忽略存储异常
  }
}

export function toggleBuiltinFavorite(
  favorites: readonly ConsoleFavoriteItem[],
  commandId: string,
): ConsoleFavoriteItem[] {
  const exists = favorites.some(item => item.kind === 'builtin' && item.commandId === commandId)
  if (exists) {
    return favorites.filter(item => !(item.kind === 'builtin' && item.commandId === commandId))
  }
  return [
    {
      id: `fav-builtin-${commandId}`,
      kind: 'builtin',
      commandId,
      createdAt: new Date().toISOString(),
    },
    ...favorites,
  ]
}

export function addCustomFavorite(
  favorites: readonly ConsoleFavoriteItem[],
  input: { name: string, command: string, description?: string },
): ConsoleFavoriteItem[] {
  const name = input.name.trim()
  const command = input.command.trim()
  if (!name || !command) return [...favorites]
  const id = `fav-custom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  return [
    {
      id,
      kind: 'custom',
      name,
      command,
      description: input.description?.trim() ?? '',
      createdAt: new Date().toISOString(),
    },
    ...favorites,
  ]
}

export function removeFavorite(favorites: readonly ConsoleFavoriteItem[], id: string): ConsoleFavoriteItem[] {
  return favorites.filter(item => item.id !== id)
}
