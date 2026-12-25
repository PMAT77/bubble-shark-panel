import { formatSteamcmdTimeoutForLog } from '../../shared/config/steamcmd'
import { sanitizeSteamcmdLogLine, STEAMCMD_TIMEOUT_MARKER } from './steamcmd-errors'

export const STEAMCMD_BOOTSTRAP_TIMEOUT_MS = 60 * 60 * 1000
export type SteamcmdTimeoutPhase = 'bootstrap' | 'task'

const STEAMCMD_TASK_STARTED_PATTERN = /^Steam Console Client\b|^Loading Steam API\b|^Connecting anonymously\b|^Logging in\b|^Downloading item\s+\d+\b|^Success\.\s+Downloaded item\b/i

const STEAMCMD_BOOTSTRAP_PATTERN = new RegExp([
  // 英文（Valve steambootstrapper_english.txt 及 SteamCMD 运行时输出）
  'Checking for (?:available updates|update on startup)',
  'Preparing to update\\b',
  'Downloading update\\b',
  'Verifying installation\\b',
  'Installing update\\b',
  'Extracting package\\b',
  'Unpacking.*update',
  'Updating Steam\\b',
  'Update complete,\\s*launching\\b',
  'Restarting SteamCMD\\b',
  // 简体中文（Valve steambootstrapper_schinese.txt）
  '正在检查可用更新',
  '正在准备更新',
  '正在下载更新',
  '正在验证安装',
  '正在安装更新',
  '正在展开安装包',
  '正在解压(?:缩)?(?:安装)?包',
  '正在更新\\s*Steam',
  '更新完成[，,]\\s*正在启动',
  '正在重新启动\\s*SteamCMD',
  // 繁体中文（Valve steambootstrapper_tchinese.txt）
  '正在檢查可用更新',
  '正在準備更新',
  '正在下載更新',
  '正在確認安裝',
  '正在安裝更新',
  '正在解壓縮套件',
  '更新完成[，,]\\s*正在啟動',
  '正在重新啟動\\s*SteamCMD',
].join('|'), 'i')

/** Only explicit updater output grants a bootstrap budget; unrelated output keeps the task deadline. */
export class SteamcmdTimeout {
  private readonly startedAt = Date.now()
  private phase: SteamcmdTimeoutPhase = 'task'
  private taskStarted = false
  private stopped = false
  private timer?: ReturnType<typeof setTimeout>
  expiredPhase?: SteamcmdTimeoutPhase
  private readonly taskTimeoutMs: number
  private readonly bootstrapTimeoutMs: number
  private readonly expire: () => void

  constructor(taskTimeoutMs: number, expire: () => void, bootstrapTimeoutMs = STEAMCMD_BOOTSTRAP_TIMEOUT_MS) {
    this.taskTimeoutMs = taskTimeoutMs
    this.bootstrapTimeoutMs = bootstrapTimeoutMs
    this.expire = expire
    this.arm(this.startedAt + taskTimeoutMs)
  }

  observe(raw: string): void {
    if (this.stopped || this.expiredPhase || this.taskStarted) return
    const line = sanitizeSteamcmdLogLine(raw).trim()
    if (line.startsWith('[SteamCMD 诊断]')) return
    if (STEAMCMD_TASK_STARTED_PATTERN.test(line)) {
      this.taskStarted = true
      if (this.phase === 'bootstrap') {
        this.phase = 'task'
        this.arm(Date.now() + this.taskTimeoutMs)
      }
    }
    else if (this.phase !== 'bootstrap' && STEAMCMD_BOOTSTRAP_PATTERN.test(line)) {
      this.phase = 'bootstrap'
      // Repeated progress and SteamCMD self-restarts cannot extend this absolute deadline.
      this.arm(this.startedAt + this.bootstrapTimeoutMs)
    }
  }

  private arm(deadline: number): void {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.expiredPhase = this.phase
      this.expire()
    }, Math.max(0, deadline - Date.now()))
  }

  dispose(): void {
    this.stopped = true
    clearTimeout(this.timer)
  }
}

export function formatSteamcmdTimeoutMessage(
  phase: SteamcmdTimeoutPhase,
  taskTimeoutMs: number,
  target: '进程' | '容器',
  bootstrapTimeoutMs = STEAMCMD_BOOTSTRAP_TIMEOUT_MS,
): string {
  return phase === 'bootstrap'
    ? `${STEAMCMD_TIMEOUT_MARKER}: SteamCMD 自更新超过 ${formatSteamcmdTimeoutForLog(bootstrapTimeoutMs)} 上限，已终止${target}；未完成的自更新组件重试时可能重新下载`
    : `${STEAMCMD_TIMEOUT_MARKER}: SteamCMD 任务超过 ${formatSteamcmdTimeoutForLog(taskTimeoutMs)} 上限，已终止${target}；重试时未完成内容可能重新下载`
}
