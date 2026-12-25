import { getGameInstanceById } from '../../shared/db/index'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import {
  buildMaintenanceAnnounceCommand,
  normalizeMaintenanceMessage,
  validateMaintenanceMessage,
} from '../../modules/console/maintenance-announce'
import { sendMaintenanceAnnounce } from '../../modules/console/maintenance-routes'

export async function getRecentConsoleLogs(
  instanceId: string,
  requestedLines = 100,
): Promise<{ ok: true, instanceId: string, lines: Array<{ id: number, stream: string, at: string, text: string, shard?: string | null, worldId?: string }> } | { ok: false, message: string }> {
  const instance = await getGameInstanceById(instanceId)
  if (!instance) {
    return { ok: false, message: '实例不存在' }
  }
  const limit = Number.isFinite(requestedLines) ? Math.min(Math.max(Math.floor(requestedLines), 1), 500) : 100
  const rows = instanceConsoleLogStore.listLogs(instanceId, 0, limit)
  return {
    ok: true,
    instanceId,
    lines: rows.map(row => ({
      id: row.id,
      stream: row.stream,
      at: row.at,
      text: row.text,
      shard: row.shard ?? null,
      ...(row.worldId ? { worldId: row.worldId } : {}),
    })),
  }
}

/** 安全向运行中世界发送全服公告（复用维护公告转义与多世界下发逻辑，避免任意 Lua 注入） */
export async function sendSafeAnnouncement(
  instanceId: string,
  rawMessage: string,
): Promise<{ ok: true, message: string } | { ok: false, message: string }> {
  const instance = await getGameInstanceById(instanceId)
  if (!instance) {
    return { ok: false, message: '实例不存在' }
  }
  if (instance.status !== 'running') {
    return { ok: false, message: '实例未运行，无法发送公告' }
  }
  const normalized = normalizeMaintenanceMessage(rawMessage)
  const validationError = validateMaintenanceMessage(normalized)
  if (validationError) {
    return { ok: false, message: validationError }
  }
  let command: string
  try {
    command = buildMaintenanceAnnounceCommand(normalized)
  }
  catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '公告内容无效' }
  }
  try {
    const result = await sendMaintenanceAnnounce(instance, command)
    return result.ok
      ? { ok: true, message: '公告已发送' }
      : { ok: false, message: result.message ?? '公告发送失败' }
  }
  catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '公告发送失败' }
  }
}
