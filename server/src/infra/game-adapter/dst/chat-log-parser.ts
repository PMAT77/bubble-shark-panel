export type DstRealtimeLogEvent
  = | {
    kind: 'chat'
    channel: 'say' | 'whisper' | 'announcement'
    kuId: string | null
    playerName: string
    message: string
  }
  | {
    kind: 'player_joined'
    kuId: string | null
    playerName: string
  }
  | {
    kind: 'player_left'
    kuId: string | null
    playerName: string
  }

// 常见 DST 日志前缀时间戳形如 `[00:12:34]: `
const TIMESTAMP_PREFIX_RE = /^\[\d{2}:\d{2}:\d{2}\]:\s*/

// `[Say] (KU_xxxx) PlayerName: hello` 或 `[Whisper] (KU_xxxx) PlayerName: hi`
const CHAT_WITH_KU_RE = /^\[(Say|Whisper)\]\s+\((KU_[A-Za-z0-9_-]+)\)\s+([^:]+):\s*(.*)$/i
// `[Say] PlayerName: hello`
const CHAT_SIMPLE_RE = /^\[(Say|Whisper)\]\s+([^:]+):\s*(.*)$/i
// `[Join Announcement] PlayerName`
const JOIN_ANNOUNCEMENT_RE = /^\[Join Announcement\]\s+(.+)$/i
// `[Leave Announcement] PlayerName`
const LEAVE_ANNOUNCEMENT_RE = /^\[Leave Announcement\]\s+(.+)$/i
// `Client authenticated: (KU_xxxx) PlayerName`
const CLIENT_AUTH_RE = /^Client authenticated:\s*\((KU_[A-Za-z0-9_-]+)\)\s+(.+)$/i

/**
 * 解析单行 DST 实时控制台日志，提取聊天与玩家进出结构化事件。
 * 纯函数，无副作用；不匹配时返回 null。
 */
export function parseDstRealtimeLogLine(rawLine: string): DstRealtimeLogEvent | null {
  const stripped = rawLine.trim().replace(TIMESTAMP_PREFIX_RE, '')
  if (!stripped) {
    return null
  }

  const chatKu = CHAT_WITH_KU_RE.exec(stripped)
  if (chatKu) {
    const channel = chatKu[1]!.toLowerCase() === 'whisper' ? 'whisper' : 'say'
    return {
      kind: 'chat',
      channel,
      kuId: chatKu[2]!,
      playerName: chatKu[3]!.trim(),
      message: chatKu[4] ?? '',
    }
  }

  const chatSimple = CHAT_SIMPLE_RE.exec(stripped)
  if (chatSimple) {
    const channel = chatSimple[1]!.toLowerCase() === 'whisper' ? 'whisper' : 'say'
    return {
      kind: 'chat',
      channel,
      kuId: null,
      playerName: chatSimple[2]!.trim(),
      message: chatSimple[3] ?? '',
    }
  }

  const joinMatch = JOIN_ANNOUNCEMENT_RE.exec(stripped)
  if (joinMatch) {
    return {
      kind: 'player_joined',
      kuId: null,
      playerName: joinMatch[1]!.trim(),
    }
  }

  const leaveMatch = LEAVE_ANNOUNCEMENT_RE.exec(stripped)
  if (leaveMatch) {
    return {
      kind: 'player_left',
      kuId: null,
      playerName: leaveMatch[1]!.trim(),
    }
  }

  const authMatch = CLIENT_AUTH_RE.exec(stripped)
  if (authMatch) {
    return {
      kind: 'player_joined',
      kuId: authMatch[1]!,
      playerName: authMatch[2]!.trim(),
    }
  }

  return null
}
