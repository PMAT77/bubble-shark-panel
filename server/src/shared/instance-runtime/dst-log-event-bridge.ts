import { parseDstRealtimeLogLine } from '../../infra/game-adapter/dst/chat-log-parser'
import { emitPanelEvent } from '../../modules/notify/events'
import { instanceConsoleLogStore } from './console-log-store'

let detachBridge: (() => void) | null = null

/**
 * 将实时 stdout 控制台日志中的聊天与玩家进出事件桥接到面板事件总线。
 * 幂等调用；重复挂载不会重复发布事件。
 */
export function attachDstLogEventBridge(): () => void {
  if (detachBridge) {
    return detachBridge
  }
  detachBridge = instanceConsoleLogStore.subscribeAll((instanceId, line) => {
    if (line.stream !== 'stdout') {
      return
    }
    const parsed = parseDstRealtimeLogLine(line.text)
    if (!parsed) {
      return
    }
    const worldMeta = {
      ...(line.worldId ? { worldId: line.worldId } : {}),
      ...(line.shard ? { shard: line.shard } : {}),
    }
    if (parsed.kind === 'chat') {
      emitPanelEvent({
        type: 'player_chat',
        subjectId: instanceId,
        subjectName: instanceId,
        message: `[${parsed.playerName}] ${parsed.message}`,
        severity: 'info',
        at: line.at,
        meta: {
          channel: parsed.channel,
          kuId: parsed.kuId,
          playerName: parsed.playerName,
          text: parsed.message,
          ...worldMeta,
        },
      })
      return
    }
    emitPanelEvent({
      type: parsed.kind,
      subjectId: instanceId,
      subjectName: instanceId,
      message: parsed.kind === 'player_joined'
        ? `玩家「${parsed.playerName}」加入游戏`
        : `玩家「${parsed.playerName}」离开游戏`,
      severity: 'info',
      at: line.at,
      meta: {
        kuId: parsed.kuId,
        playerName: parsed.playerName,
        ...worldMeta,
      },
    })
  })
  return () => {
    detachBridge?.()
    detachBridge = null
  }
}
