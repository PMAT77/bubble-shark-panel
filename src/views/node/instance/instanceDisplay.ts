import type { InstanceInstallLogPayload, InstanceInstallLogSource, InstanceItem, InstanceStartupSnapshot, InstanceStatus } from '@/api/modules/instance'

import { INSTANCE_START_FAILED, INSTANCE_STARTING, INSTANCE_STATE, INSTANCE_STATUS, statusBadgeClass, type StatusDescriptor } from '@/constants/statusDictionary'
import { isInstanceWorldReady, isStartupActive, startupDiagnosisMessage, startupPhaseLabel } from './startupPresentation'

/** 实例原始状态中文标签（无上下文时的兜底；列表页请优先用 getInstanceState） */
export function getStatusLabel(status: InstanceStatus) {
  return INSTANCE_STATUS[status].label
}

/** 实例状态徽章 UnoCSS 类名（无上下文时的兜底） */
export function getStatusBadgeClass(status: InstanceStatus) {
  return statusBadgeClass(INSTANCE_STATUS[status].tone)
}

/** 最近一次失败是否发生在安装环节（后端写入失败时一并落库，见 `last_error_phase`） */
function isInstallPhaseFailure(instance: Pick<InstanceItem, 'lastErrorPhase'>) {
  return instance.lastErrorPhase === 'install'
}

/**
 * 实例展示状态：将 error 拆分为「安装失败 / 运行异常」，
 * 其余状态直接映射词典。列表/详情/通知应统一使用本函数。
 *
 * 依据是 `lastErrorPhase`（后端写入失败时一并落库的环节），不是错误文案——
 * 内存守卫拒绝启动时写的说明里同时提到「安装」「启动」，靠文案判不出真实环节。
 * 环节未知（旧数据、手工改库）按运行异常兜底，与 `INSTANCE_STATUS.error` 的口径一致。
 */
export function getInstanceState(
  instance: Pick<InstanceItem, 'status' | 'lastErrorPhase'> & Partial<Pick<InstanceItem, 'runtimeFailureKind' | 'runtimeReadyAt' | 'lastError' | 'installLogStatus' | 'installTask' | 'startup'>>,
): StatusDescriptor & { key: keyof typeof INSTANCE_STATE } {
  // 新启动摘要可能先于 status 与旧失败字段更新，以本轮任务为准。
  if (isStartupActive(instance.startup) && !isInstanceInstallingStatus(instance.status)) return { ...INSTANCE_STARTING, key: 'running' }
  if (instance.runtimeFailureKind === 'memory_protection') return { ...INSTANCE_STATE.runtime_error, key: 'runtime_error', label: '内存保护停止' }
  if (instance.status === 'running' && instance.startup?.master?.state === 'ready' && instance.startup.caves?.state === 'failed') return { ...INSTANCE_STATE.running, key: 'running', label: startupPhaseLabel(instance.startup), tone: 'warning' }
  if (instance.startup?.status === 'failed' && instance.status === 'running') return instance.startup.master.state === 'ready'
    ? { ...INSTANCE_STATE.running, key: 'running', label: startupPhaseLabel(instance.startup), tone: 'warning' }
    : { ...INSTANCE_START_FAILED, key: 'runtime_error' }
  if (instance.status === 'error') {
    if (!isInstallPhaseFailure(instance) && instance.lastError?.startsWith('启动失败：')) {
      return { ...INSTANCE_START_FAILED, key: 'runtime_error' }
    }
    return isInstallPhaseFailure(instance)
      ? { ...INSTANCE_STATE.install_failed, label: instance.installTask?.kind === 'update' ? '更新失败' : INSTANCE_STATE.install_failed.label, key: 'install_failed' }
      : { ...INSTANCE_STATE.runtime_error, key: 'runtime_error' }
  }
  if (isInstanceInstallingStatus(instance.status)) {
    return { ...INSTANCE_STATE[instance.status], key: instance.status,
      label: instance.installTask?.phaseCode === 'cancelling' ? '正在取消' : instance.installTask?.kind === 'update' ? '更新中' : INSTANCE_STATE[instance.status].label }
  }
  if (instance.status === 'stopped' && instance.installLogStatus === 'cancelled') {
    return { ...INSTANCE_STATE.stopped, key: 'stopped', label: '安装已取消' }
  }
  if (instance.status === 'running' && (instance.startup ? instance.startup.status !== 'success' : instance.runtimeReadyAt === null)) {
    return { ...INSTANCE_STARTING, key: 'running' }
  }
  return { ...INSTANCE_STATE[instance.status], key: instance.status }
}

function formatStartupWait(snapshot: InstanceStartupSnapshot): string {
  const remaining = snapshot.remainingSeconds === null ? '' : `，本阶段剩余 ${snapshot.remainingSeconds} 秒`
  return `已等待 ${snapshot.elapsedSeconds} 秒${remaining}`
}

/**
 * 「运行中」之外还要说清世界有没有就绪。
 *
 * 只看 `status` 会把「进程在跑」当成「服务器能接客」：加载整套 Mod 与世界的那几分钟里，
 * 房间还没向大厅注册，玩家搜不到——线上就是这么被误导的（卡片写着运行中，游戏里没有房间）。
 *
 * 语气交给后端的 `runtimeFailureKind`：它带证据（cgroup OOM 计数、反复重启且可用缓冲见底…），
 * 前端不复刻阈值，免得两处口径各说各话。
 */
export function resolveRuntimeReadinessView(
  instance: Pick<InstanceItem, 'status' | 'runtimeReadyAt' | 'runtimeStartedAt' | 'runtimeFailureKind'> & Partial<Pick<InstanceItem, 'startup'>>,
  nowMs = Date.now(),
): { label: string, tone: 'ok' | 'warn' } | null {
  if (instance.runtimeFailureKind === 'memory_protection' && !isStartupActive(instance.startup)) return { label: '内存保护停止，请检查资源后手动启动', tone: 'warn' }
  if (instance.startup && (isStartupActive(instance.startup) || instance.status === 'running')) {
    const snapshot = instance.startup
    if (snapshot.status === 'success') return { label: startupPhaseLabel(snapshot), tone: snapshot.caves.state === 'failed' ? 'warn' : 'ok' }
    if (snapshot.status === 'failed' && snapshot.master.state === 'ready') return { label: startupPhaseLabel(snapshot), tone: 'warn' }
    return { label: `${startupPhaseLabel(snapshot)}（${formatStartupWait(snapshot)}）`, tone: snapshot.diagnosis || snapshot.status === 'failed' ? 'warn' : 'ok' }
  }
  if (instance.status !== 'running') {
    return null
  }
  if (isInstanceWorldReady(instance)) {
    return { label: '世界已就绪', tone: 'ok' }
  }
  const tone = instance.runtimeFailureKind ? 'warn' : 'ok'
  const startedMs = instance.runtimeStartedAt ? Date.parse(instance.runtimeStartedAt) : Number.NaN
  if (!Number.isFinite(startedMs)) {
    return { label: '世界尚未就绪', tone }
  }
  const minutes = Math.floor(Math.max(0, nowMs - startedMs) / 60_000)
  return { label: `世界尚未就绪（已加载 ${minutes} 分钟）`, tone }
}

/** 实例列表的状态标签和补充说明。桌面与移动端共用，避免重复呈现同一启动状态。 */
export function getInstanceListStatus(instance: InstanceItem, nowMs = Date.now()) {
  const state = getInstanceState(instance)
  const startup = instance.startup
  const diagnosis = startup?.diagnosis ? startupDiagnosisMessage(startup.diagnosis).trim() || undefined : undefined
  if (startup && isStartupActive(startup) && !isInstanceInstallingStatus(instance.status)) {
    return { label: startupPhaseLabel(startup), tone: state.tone, readinessDetail: formatStartupWait(startup), diagnosis }
  }
  const readiness = isInstanceWorldReady(instance) ? null : resolveRuntimeReadinessView(instance, nowMs)
  return { label: state.label, tone: state.tone, readinessDetail: readiness?.label !== state.label ? readiness?.label : undefined, diagnosis }
}

/** 判断 lastCommand 是否为运行时启动命令（非安装日志） */
export function looksLikeRuntimeCommand(text: string | null | undefined) {
  if (!text?.trim()) {
    return false
  }
  // 注意：dontstarve_dedicated_server 是下划线连接符，\b 在词内不生效，需直接匹配标识符
  return /\.(?:sh|bat|cmd)\b/i.test(text)
    || /dontstarve|dedicated_server/i.test(text)
}

/** 从实例状态与 lastCommand/lastError 解析安装阶段文案 */
export function resolveInstallPhase(instance: InstanceItem): string {
  const command = instance.lastCommand?.trim() ?? ''
  const error = instance.lastError?.trim() ?? ''
  const text = `${command}\n${error}`.trim()

  if (instance.status === 'error') {
    return isInstallPhaseFailure(instance) ? '安装失败' : '—'
  }

  if (!text) {
    return instance.status === 'pending_install' ? '等待安装' : '安装中'
  }
  if (text.includes('等待安装')) {
    return '等待安装'
  }
  if (text.includes('正在准备更新')) {
    return '准备更新'
  }
  if (text.includes('正在启动 SteamCMD')) {
    return '启动 SteamCMD'
  }
  if (text.includes('排队等待')) {
    return '排队等待'
  }
  if (text.includes('正在准备')) {
    return '准备安装'
  }
  if (text.includes('登录重试') || text.includes('账号登录')) {
    return '账号登录重试'
  }
  if (/安装进度\s*\d+%/.test(text) || /\[\s*\d+%\]/.test(text) || /update state/i.test(text) || /downloading/i.test(text)) {
    return '下载游戏'
  }
  if (text.includes('安装完成') || text.includes('启动脚本')) {
    return '准备启动'
  }
  if (/\d{1,3}\s*%/.test(text)) {
    return '下载游戏'
  }
  if (instance.status === 'installing' || instance.status === 'pending_install') {
    return '安装处理中'
  }
  return '—'
}

/** 解析安装进度百分比，无则返回 null */
export function extractInstallProgressPercent(instance: InstanceItem): number | null {
  if (typeof instance.installPercent === 'number' && Number.isFinite(instance.installPercent)) {
    return Math.max(0, Math.min(100, instance.installPercent))
  }
  const sources = [instance.lastCommand, instance.lastError]
  for (const text of sources) {
    if (!text) {
      continue
    }
    const normalizedMatch = text.match(/安装进度\s*(\d{1,3})\s*%/)
    if (normalizedMatch) {
      return Math.max(0, Math.min(100, Number(normalizedMatch[1])))
    }
    const bracketMatch = text.match(/\[\s*(\d{1,3})%\]/)
    if (bracketMatch) {
      return Math.max(0, Math.min(100, Number(bracketMatch[1])))
    }
    const progressMatch = text.match(/progress:\s*(\d+(?:\.\d+)?)/i)
    if (progressMatch) {
      return Math.max(0, Math.min(100, Math.round(Number(progressMatch[1]))))
    }
    const genericMatch = text.match(/(\d{1,3})\s*%/)
    if (genericMatch) {
      return Math.max(0, Math.min(100, Number(genericMatch[1])))
    }
  }
  return null
}

/** 是否应在安装列展示详细进度/阶段 */
export function shouldShowInstallDetail(instance: InstanceItem) {
  if (instance.status === 'error') {
    // 只有安装环节失败才谈得上「安装进度 / 安装阶段」；
    // 启动或运行期失败的实例，安装早已就绪，展示安装区块只会把人往重装方向引
    return isInstallPhaseFailure(instance)
  }
  return instance.status === 'pending_install'
    || instance.status === 'installing'
}

/** 是否可打开 SteamCMD 安装日志弹窗 */
export function canOpenInstallLog(instance: InstanceItem) {
  if (instance.status === 'pending_install' || instance.status === 'installing' || instance.status === 'error') {
    return true
  }
  if (instance.lastError?.trim()) {
    return true
  }
  const command = instance.lastCommand?.trim()
  if (!command) {
    return false
  }
  if (looksLikeRuntimeCommand(command)) {
    return false
  }
  return command.includes('安装')
    || command.includes('Steam')
    || command.includes('steamcmd')
    || command.includes('脚本')
}

/** 安装日志数据来源中文 */
export function getInstallLogSourceLabel(source: InstanceInstallLogSource | undefined) {
  switch (source) {
    case 'install_log':
      return 'SteamCMD'
    case 'status_summary':
      return '最近状态摘要（非完整日志）'
    case 'empty':
      return '暂无日志'
    default:
      return '未知'
  }
}

/** 安装日志接口状态中文 */
export function getInstallLogStatusLabel(status: InstanceInstallLogPayload['status'] | undefined) {
  switch (status) {
    case 'running':
      return '安装进行中'
    case 'success':
      return '安装成功'
    case 'failed':
      return '安装失败'
    case 'cancelled':
      return '安装已取消'
    case 'unknown':
      return '未知'
    default:
      return '未知'
  }
}

/** 是否为安装中状态（待安装 / 安装中） */
export function isInstanceInstallingStatus(status: InstanceStatus | undefined) {
  return status === 'pending_install' || status === 'installing'
}

/** 格式化处理进程内存占用（MB） */
export function formatMemoryMb(mb: number | null | undefined) {
  if (mb === null || typeof mb === 'undefined' || !Number.isFinite(mb)) {
    return '—'
  }
  return `${Math.round(mb)} MB`
}

/** 格式化运行时长（秒） */
export function formatUptime(seconds: number | null | undefined) {
  if (seconds === null || typeof seconds === 'undefined' || !Number.isFinite(seconds) || seconds < 0) {
    return '—'
  }
  const total = Math.floor(seconds)
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  if (days > 0) {
    return `${days}天 ${hours}时`
  }
  if (hours > 0) {
    return `${hours}时 ${minutes}分`
  }
  if (minutes > 0) {
    return `${minutes}分 ${secs}秒`
  }
  return `${secs}秒`
}

/** 根据 runtimeStartedAt 计算当前运行秒数（纯前端 tick） */
export function computeUptimeSecondsFromStartedAt(runtimeStartedAt: string | null | undefined, nowMs = Date.now()) {
  if (!runtimeStartedAt?.trim()) {
    return null
  }
  const started = Date.parse(runtimeStartedAt)
  if (!Number.isFinite(started)) {
    return null
  }
  return Math.max(0, Math.floor((nowMs - started) / 1000))
}

/** 将轮询间隔毫秒转为用户可读刷新文案 */
export function formatPollIntervalHint(ms: number) {
  const seconds = Math.round(ms / 1000)
  return seconds >= 1 ? `每 ${seconds} 秒` : `每 ${ms} 毫秒`
}
