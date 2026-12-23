import { readBrandEnv } from '../../../../shared/brand-env'

const DEFAULT_LLM_WINDOW_SEC = 300
const DEFAULT_LLM_MAX_REQUESTS = 20
const DEFAULT_LOCAL_MAX_REQUESTS = 60
const DEFAULT_MAX_CONCURRENT_PER_USER = 1
const DEFAULT_MAX_CONCURRENT_GLOBAL = 8

interface RateLimitState {
  llmHitsByUser: Map<string, number[]>
  localHitsByUser: Map<string, number[]>
  activeByUser: Map<string, number>
  activeGlobal: number
}

const state: RateLimitState = {
  llmHitsByUser: new Map(),
  localHitsByUser: new Map(),
  activeByUser: new Map(),
  activeGlobal: 0,
}

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = readBrandEnv(name)?.trim()
  if (!raw) return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export interface AiRateLimitTicket {
  ok: true
  release: () => void
}

export interface AiRateLimitRejection {
  ok: false
  message: string
}

function checkSlidingWindow(
  bucket: Map<string, number[]>,
  userId: string,
  maxRequests: number,
  windowMs: number,
  nowMs: number,
): boolean {
  const cutoff = nowMs - windowMs
  const existing = bucket.get(userId) ?? []
  const valid = existing.filter(ts => ts > cutoff)
  if (valid.length >= maxRequests) {
    bucket.set(userId, valid)
    return false
  }
  valid.push(nowMs)
  bucket.set(userId, valid)
  return true
}

export function acquireAiSlot(
  userId: string,
  mode: 'local' | 'llm',
  nowMs = Date.now(),
): AiRateLimitTicket | AiRateLimitRejection {
  const windowSec = readPositiveIntEnv('BSP_AI_RATE_LIMIT_WINDOW_SEC', DEFAULT_LLM_WINDOW_SEC)
  const windowMs = windowSec * 1000

  if (mode === 'local') {
    const allowed = checkSlidingWindow(state.localHitsByUser, userId, DEFAULT_LOCAL_MAX_REQUESTS, windowMs, nowMs)
    if (!allowed) {
      return { ok: false, message: '本地诊断请求过于频繁，请稍后再试' }
    }
    return { ok: true, release: () => {} }
  }

  const maxRequests = readPositiveIntEnv('BSP_AI_RATE_LIMIT_MAX', DEFAULT_LLM_MAX_REQUESTS)
  const userActive = state.activeByUser.get(userId) ?? 0
  if (userActive >= DEFAULT_MAX_CONCURRENT_PER_USER) {
    return { ok: false, message: '你当前已有正在生成的 AI 诊断请求，请等待完成或先点击停止生成' }
  }
  if (state.activeGlobal >= DEFAULT_MAX_CONCURRENT_GLOBAL) {
    return { ok: false, message: '当前并发 AI 诊断请求已达上限，请稍后再试' }
  }
  if (!checkSlidingWindow(state.llmHitsByUser, userId, maxRequests, windowMs, nowMs)) {
    return { ok: false, message: `AI 对话调用过于频繁（${Math.round(windowSec / 60)} 分钟内上限 ${maxRequests} 次），可先使用本地离线诊断` }
  }

  state.activeByUser.set(userId, userActive + 1)
  state.activeGlobal += 1

  let released = false
  return {
    ok: true,
    release: () => {
      if (released) return
      released = true
      state.activeGlobal = Math.max(0, state.activeGlobal - 1)
      const current = state.activeByUser.get(userId) ?? 0
      if (current <= 1) state.activeByUser.delete(userId)
      else state.activeByUser.set(userId, current - 1)
    },
  }
}

export function resetAiRateLimitForTests(): void {
  state.llmHitsByUser.clear()
  state.localHitsByUser.clear()
  state.activeByUser.clear()
  state.activeGlobal = 0
}
