/**
 * 面板事件总线（进程内发布订阅）。
 * 运维链路（崩溃检测、备份结果、阈值告警、实例/玩家/聊天等）发布事件；
 * 通知模块订阅后仅按白名单外发既有告警事件，插件能力服务订阅全量事件流。
 * 单进程语义，不做跨节点分发。
 */

export const NOTIFY_CHANNEL_EVENT_TYPES = [
  'instance_exited_unexpectedly',
  'backup_completed',
  'backup_failed',
  'update_available',
  'scheduled_update_failed',
  'resource_threshold',
] as const

export type NotifyChannelEventType = (typeof NOTIFY_CHANNEL_EVENT_TYPES)[number]

export type PanelEventType =
  | NotifyChannelEventType
  | 'instance_started'
  | 'instance_stopped'
  | 'world_rolled_back'
  | 'world_reset'
  | 'mod_update_detected'
  | 'player_joined'
  | 'player_left'
  | 'player_chat'

const NOTIFY_CHANNEL_EVENT_SET: ReadonlySet<string> = new Set(NOTIFY_CHANNEL_EVENT_TYPES)

export function isNotifyChannelEventType(type: PanelEventType): type is NotifyChannelEventType {
  return NOTIFY_CHANNEL_EVENT_SET.has(type)
}

export interface PanelEvent {
  type: PanelEventType
  /** 事件主体：实例 id 或 panel-db 等哨兵 */
  subjectId: string
  /** 展示用名称（实例名等） */
  subjectName: string
  message: string
  severity: 'info' | 'warning' | 'critical'
  at: string
  /** 同一实例不同保护轮次各通知一次，重复发布仍受冷却保护。 */
  occurrenceKey?: string
  /** 结构化扩展元数据（如聊天发送者、世界 ID、Mod ID 等） */
  meta?: Record<string, unknown>
}

type PanelEventListener = (event: PanelEvent) => void

const listeners = new Set<PanelEventListener>()

export function subscribePanelEvent(listener: PanelEventListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function emitPanelEvent(event: PanelEvent): void {
  for (const listener of listeners) {
    try {
      listener(event)
    }
    catch {
      // 单个订阅者异常不阻断其余通知链路
    }
  }
}
