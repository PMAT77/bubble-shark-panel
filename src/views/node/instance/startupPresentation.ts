import type { InstanceItem, InstanceStartupDiagnosis, InstanceStartupSnapshot } from '@/api/modules/instance'
import { INSTANCE_STARTUP_EVIDENCE_VERSION } from '../../../../shared/contracts/instance-resources'

const LOGIN_DIAGNOSIS_CODES = new Set([
  'DST_CLUSTER_TOKEN_INVALID',
  'KLEI_LOGIN_NETWORK_FAILURE',
  'KLEI_ACCOUNT_NOT_OWNED',
  'KLEI_LOGIN_FAILED',
])

export const UNVERIFIED_STARTUP_FAILURE_MESSAGE = '这条失败记录缺少足够证据，不能确认具体原因。重试启动后会重新检查；原始日志可在实时控制台查看。'

export function isLoginStartupDiagnosis(diagnosis: InstanceStartupDiagnosis) {
  return LOGIN_DIAGNOSIS_CODES.has(diagnosis.code)
}

export function isUnverifiedStartupDiagnosis(diagnosis: InstanceStartupDiagnosis) {
  return isLoginStartupDiagnosis(diagnosis) && diagnosis.evidenceVersion !== INSTANCE_STARTUP_EVIDENCE_VERSION
}

export function startupDiagnosisMessage(diagnosis: InstanceStartupDiagnosis) {
  return isUnverifiedStartupDiagnosis(diagnosis) ? UNVERIFIED_STARTUP_FAILURE_MESSAGE : diagnosis.message
}

export type StartupFailureKind = 'token_invalid' | 'login_network' | 'account_not_owned'
  | 'login_failed' | 'startup_failed' | 'unclassified'
export type StartupFailureScope = 'instance' | 'partial_world'

export interface StartupFailureView {
  scope: StartupFailureScope
  kind: StartupFailureKind
  badge: string
  title: string
  message: string
  tone: 'warning' | 'error'
}

export function isPartialWorldStartupFailure(
  instance: Pick<InstanceItem, 'status' | 'startup'>,
): boolean {
  return instance.status === 'running'
    && instance.startup?.status === 'failed'
    && instance.startup.master.state === 'ready'
}

function partialWorldBadge(snapshot: InstanceStartupSnapshot): string {
  if (!snapshot.worlds) return '洞穴异常'
  const failed = Object.entries(snapshot.worlds)
    .filter(([, world]) => world.role === 'secondary' && world.state === 'failed')
  return failed.length === 1 && failed[0]![0] === 'caves' ? '洞穴异常' : '部分世界异常'
}

function unclassifiedStartupFailure(): StartupFailureView {
  return {
    scope: 'instance',
    kind: 'unclassified',
    badge: '启动失败',
    title: '上次启动失败，原因待核实',
    message: UNVERIFIED_STARTUP_FAILURE_MESSAGE,
    tone: 'warning',
  }
}

export function getStartupFailureView(instance: Pick<InstanceItem, 'status' | 'lastError' | 'lastErrorPhase' | 'startup'>): StartupFailureView | null {
  const partialWorld = isPartialWorldStartupFailure(instance) && instance.startup ? instance.startup : null
  const diagnosis = instance.startup?.diagnosis
  if (partialWorld) {
    const message = diagnosis
      ? startupDiagnosisMessage(diagnosis)
      : '请查看控制台日志和服务器配置'
    return {
      scope: 'partial_world',
      kind: diagnosis && !isUnverifiedStartupDiagnosis(diagnosis) ? 'startup_failed' : 'unclassified',
      badge: partialWorldBadge(partialWorld),
      title: startupFailureTitle(partialWorld),
      message,
      tone: 'warning',
    }
  }
  if (diagnosis) {
    if (isUnverifiedStartupDiagnosis(diagnosis)) return unclassifiedStartupFailure()
    const message = startupDiagnosisMessage(diagnosis)
    switch (diagnosis.code) {
      case 'DST_CLUSTER_TOKEN_INVALID':
        return {
          scope: 'instance',
          kind: 'token_invalid',
          badge: '令牌失效',
          title: 'Klei 集群令牌被拒绝',
          message,
          tone: 'warning',
        }
      case 'KLEI_LOGIN_NETWORK_FAILURE':
        return {
          scope: 'instance',
          kind: 'login_network',
          badge: '登录网络异常',
          title: 'Klei 登录网络异常',
          message,
          tone: 'warning',
        }
      case 'KLEI_ACCOUNT_NOT_OWNED':
        return {
          scope: 'instance',
          kind: 'account_not_owned',
          badge: '账号无游戏权限',
          title: 'Klei 账号没有游戏拥有权',
          message,
          tone: 'warning',
        }
      case 'KLEI_LOGIN_FAILED':
        return {
          scope: 'instance',
          kind: 'login_failed',
          badge: '登录失败',
          title: 'Klei 登录失败',
          message,
          tone: 'warning',
        }
      default:
        return {
          scope: 'instance',
          kind: 'startup_failed',
          badge: '启动失败',
          title: instance.startup ? startupFailureTitle(instance.startup) : '启动失败',
          message,
          tone: 'error',
        }
    }
  }
  if (instance.lastErrorPhase === 'install') return null
  if (instance.startup?.status === 'failed' || instance.status === 'error' || instance.lastError?.trim()) {
    return unclassifiedStartupFailure()
  }
  return null
}

export function getCurrentStartupFailure(instance: Pick<InstanceItem, 'status' | 'lastError' | 'lastErrorPhase' | 'startup'>): StartupFailureView | null {
  const failure = getStartupFailureView(instance)
  return failure && (instance.status === 'error' || (instance.status === 'running' && instance.startup?.status === 'failed'))
    ? failure
    : null
}

const PHASE_LABELS: Record<InstanceStartupSnapshot['phase'], string> = {
  queued: '等待启动', prepare: '准备运行环境', master_loading: '主世界加载中',
  caves_loading: '洞穴加载中', world_loading: '世界加载中', connecting: '验证分片连接', ready: '全部世界已就绪',
  failed: '启动失败', cancelled: '启动已取消',
}

export function startupPhaseLabel(snapshot: InstanceStartupSnapshot) {
  if (snapshot.protectionStop) return '内存保护停止'
  if (snapshot.worlds) {
    const active = snapshot.activeWorldId && snapshot.worlds[snapshot.activeWorldId]
    if (snapshot.phase === 'world_loading' && active) return `${active.displayName}加载中`
    if (snapshot.phase === 'connecting' && active) return `验证${active.displayName}连接`
    if (snapshot.status === 'success') return '全部世界已就绪'
    if (snapshot.status === 'failed' && snapshot.master.state === 'ready') return '主世界运行中 · 部分世界启动失败'
  }
  if (snapshot.master.state === 'ready' && snapshot.caves.state === 'failed') return snapshot.caves.protectionStop ? '主世界运行中 · 洞穴保护停止' : '主世界运行中 · 洞穴启动失败'
  if (snapshot.phase === 'ready' && (snapshot.target === 'master' || snapshot.caves.state === 'stopped')) return '主世界已就绪'
  if (snapshot.phase === 'ready' && snapshot.caves.state === 'disabled') return '主世界已就绪'
  return PHASE_LABELS[snapshot.phase]
}

export function isStartupActive(snapshot: InstanceStartupSnapshot | null | undefined) {
  return snapshot?.status === 'queued' || snapshot?.status === 'running'
}

export function startupFailureTitle(snapshot: InstanceStartupSnapshot) {
  if (snapshot.master.state !== 'ready') return '主世界启动失败'
  if (!snapshot.worlds) return '洞穴启动失败，主世界继续运行'
  const active = snapshot.activeWorldId ? snapshot.worlds[snapshot.activeWorldId] : undefined
  const failed = active?.state === 'failed' ? active : Object.values(snapshot.worlds).find(world => world.role === 'secondary' && world.state === 'failed')
  return `${failed?.displayName ?? '部分世界'}启动失败，主世界继续运行`
}

export function isPrimaryWorldReady(instance: Pick<InstanceItem, 'status' | 'runtimeReadyAt'> & { startup?: InstanceStartupSnapshot | null }) {
  if (instance.status !== 'running' || instance.startup?.protectionStop) return false
  if (instance.startup?.worlds) {
    return Object.values(instance.startup.worlds).some(world => world.role === 'master' && world.state === 'ready')
      || instance.startup.master.state === 'ready'
  }
  return instance.startup ? instance.startup.master.state === 'ready' : Boolean(instance.runtimeReadyAt)
}

export function isInstanceWorldReady(instance: Pick<InstanceItem, 'status' | 'runtimeReadyAt'> & { startup?: InstanceStartupSnapshot | null }) {
  if (instance.startup?.worlds) return instance.status === 'running' && !instance.startup.protectionStop
    && instance.startup.status === 'success' && Object.values(instance.startup.worlds).every(world => !world.enabled || world.state === 'ready')
  return instance.status === 'running' && !instance.startup?.protectionStop && (instance.startup ? instance.startup.master.state === 'ready' : Boolean(instance.runtimeReadyAt))
}

export function shouldPollStartup(instance: Pick<InstanceItem, 'status' | 'runtimeReadyAt'> & { startup?: InstanceStartupSnapshot | null }) {
  return isStartupActive(instance.startup) || (instance.status === 'running' && !instance.startup && !instance.runtimeReadyAt)
}

/** 启动终态只通知本会话发起的任务；swap 提示按浏览器会话去重，忽略历史失败。 */
export function createStartupNoticeTracker() {
  const accepted = new Map<string, { startedAfter: number, taskId?: string, matched: boolean }>()
  const notified = new Set<string>()
  const observed = new Set<string>()
  const swapNotified = new Set<string>()
  return {
    accept(id: string, startedAfter: number, taskId?: string) { accepted.set(id, { startedAfter, taskId, matched: false }) },
    pending(id: string) { return accepted.has(id) },
    consumeSwap(id: string, snapshot: InstanceStartupSnapshot) {
      const key = `${id}:${snapshot.taskId}`
      const request = accepted.get(id)
      const matchesRequest = request && (request.taskId ? request.taskId === snapshot.taskId : Date.parse(snapshot.startedAt) >= request.startedAfter)
      if (request && !matchesRequest) return null
      if (isStartupActive(snapshot)) observed.add(key)
      if (snapshot.status === 'cancelled' || snapshot.status === 'success'
        || (!isStartupActive(snapshot) && !matchesRequest && !observed.has(key))) return null
      const advice = snapshot.swapAdvice
      if (!advice?.command || !['none', 'low', 'exhausted'].includes(advice.state) || swapNotified.has(key)) return null
      swapNotified.add(key)
      try {
        const storageKey = `bsp_startup_swap:${key}`
        if (globalThis.sessionStorage?.getItem(storageKey) === '1') return null
        globalThis.sessionStorage?.setItem(storageKey, '1')
      }
      catch { /* 浏览器禁用存储时仍使用内存去重。 */ }
      return advice
    },
    consume(id: string, snapshot: InstanceStartupSnapshot): 'success' | 'failed' | null {
      const request = accepted.get(id)
      if (!request) return null
      if (!request.taskId && Date.parse(snapshot.startedAt) < request.startedAfter) return null
      request.taskId ??= snapshot.taskId
      if (request.taskId !== snapshot.taskId) { if (request.matched) accepted.delete(id); return null }
      request.matched = true
      if (isStartupActive(snapshot)) return null
      accepted.delete(id)
      if (snapshot.status === 'cancelled' || notified.has(snapshot.taskId)) return null
      notified.add(snapshot.taskId)
      return snapshot.status === 'success' ? 'success' : 'failed'
    },
  }
}
