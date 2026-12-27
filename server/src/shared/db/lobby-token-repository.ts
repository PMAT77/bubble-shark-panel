import { eq } from 'drizzle-orm'
import { decryptSecret, encryptSecret } from '../security/secret-box'
import { ensureDb, nowIso } from './connection'
import { systemSettings } from './schema/index'

const SYSTEM_LOBBY_TOKEN_KEY = 'klei.lobby_token_enc'

export async function getSystemLobbyToken(): Promise<string | null> {
  const { drizzleDb } = ensureDb()
  const rows = await drizzleDb
    .select({ value: systemSettings.value })
    .from(systemSettings)
    .where(eq(systemSettings.key, SYSTEM_LOBBY_TOKEN_KEY))
    .limit(1)
  const raw = rows[0]?.value?.trim()
  if (!raw) {
    return null
  }
  try {
    const plain = decryptSecret(raw).trim()
    return plain || null
  }
  catch {
    return null
  }
}

export async function saveSystemLobbyToken(token: string | null): Promise<void> {
  const { drizzleDb } = ensureDb()
  const trimmed = token?.trim() ?? ''
  if (!trimmed) {
    await drizzleDb.delete(systemSettings).where(eq(systemSettings.key, SYSTEM_LOBBY_TOKEN_KEY))
    return
  }
  const encrypted = encryptSecret(trimmed)
  const now = nowIso()
  await drizzleDb
    .insert(systemSettings)
    .values({
      key: SYSTEM_LOBBY_TOKEN_KEY,
      value: encrypted,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: systemSettings.key,
      set: {
        value: encrypted,
        updatedAt: now,
      },
    })
}
