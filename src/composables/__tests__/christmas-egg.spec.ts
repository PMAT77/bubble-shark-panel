import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AppChristmasOverlay from '@/components/AppChristmasOverlay/index.vue'
import {
  createSecretSequenceMatcher,
  resetChristmasEggStateForTests,
} from '@/composables/useChristmasEgg'
import {
  CHRISTMAS_COOLDOWN_MS,
  CHRISTMAS_MAX_AUTO_TRIGGERS,
  evaluateChristmasAutoTrigger,
  getChristmasWindowInfo,
  isChristmasGreetingPrompt,
  isChristmasPreviewSearch,
  pickChristmasBlessing,
  type StorageLike,
} from '../../../shared/christmas-egg'

const toastMocks = vi.hoisted(() => ({
  toastFn: Object.assign(vi.fn(), {
    success: vi.fn(),
  }),
}))

vi.mock('@fantastic-admin/components', () => ({
  faToast: toastMocks.toastFn,
}))

vi.stubGlobal('faToast', toastMocks.toastFn)

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>()
  return {
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value)
    },
  }
}

describe('christmas-egg shared logic', () => {
  it('activates annually from Dec 25 00:00 until Dec 26 20:00 local time', () => {
    expect(getChristmasWindowInfo(new Date(2026, 11, 24, 23, 59, 59)).active).toBe(false)
    expect(getChristmasWindowInfo(new Date(2026, 11, 25, 0, 0, 0))).toEqual({
      active: true,
      seasonKey: '2026',
      preview: false,
    })
    expect(getChristmasWindowInfo(new Date(2026, 11, 26, 8, 0, 0)).active).toBe(true)
    expect(getChristmasWindowInfo(new Date(2026, 11, 26, 19, 59, 59)).active).toBe(true)
    expect(getChristmasWindowInfo(new Date(2026, 11, 26, 20, 0, 0)).active).toBe(false)
    expect(getChristmasWindowInfo(new Date(2027, 11, 25, 12, 0, 0))).toEqual({
      active: true,
      seasonKey: '2027',
      preview: false,
    })
    expect(getChristmasWindowInfo(new Date(2026, 5, 1, 12, 0, 0), { forcePreview: true })).toEqual({
      active: true,
      seasonKey: '2026-preview',
      preview: true,
    })
  })

  it('parses christmas_preview query parameter', () => {
    expect(isChristmasPreviewSearch('?christmas_preview=1')).toBe(true)
    expect(isChristmasPreviewSearch('foo=bar&christmas_preview=true')).toBe(true)
    expect(isChristmasPreviewSearch('?christmas_preview=0')).toBe(false)
    expect(isChristmasPreviewSearch('')).toBe(false)
  })

  it('enforces session dedupe, 30m cooldown, and 4-trigger season cap', () => {
    const localStorage = createMemoryStorage()
    const baseMs = new Date(2026, 11, 25, 10, 0, 0).getTime()

    // 首次打开：触发
    const session1 = createMemoryStorage()
    const first = evaluateChristmasAutoTrigger({
      nowMs: baseMs,
      seasonKey: '2026',
      reason: 'mount',
      sessionStorage: session1,
      localStorage,
    })
    expect(first).toEqual({ shouldTrigger: true, nextCount: 1 })

    // 同会话 F5 刷新 / 重挂载：不重复触发
    const repeatSameSession = evaluateChristmasAutoTrigger({
      nowMs: baseMs + 60_000,
      seasonKey: '2026',
      reason: 'mount',
      sessionStorage: session1,
      localStorage,
    })
    expect(repeatSameSession).toEqual({
      shouldTrigger: false,
      skipReason: 'already_shown_in_session',
      nextCount: 1,
    })

    // 退出重开（新 session），但 10 分钟内未过冷却：拦截
    const session2 = createMemoryStorage()
    const tooSoon = evaluateChristmasAutoTrigger({
      nowMs: baseMs + 10 * 60_000,
      seasonKey: '2026',
      reason: 'mount',
      sessionStorage: session2,
      localStorage,
    })
    expect(tooSoon).toEqual({
      shouldTrigger: false,
      skipReason: 'cooldown',
      nextCount: 1,
    })

    // 托盘短时间隐藏（5 分钟）：拦截
    const shortResume = evaluateChristmasAutoTrigger({
      nowMs: baseMs + CHRISTMAS_COOLDOWN_MS + 1000,
      seasonKey: '2026',
      reason: 'resume',
      hiddenDurationMs: 5 * 60_000,
      sessionStorage: session2,
      localStorage,
    })
    expect(shortResume.shouldTrigger).toBe(false)
    expect(shortResume.skipReason).toBe('hidden_too_short')

    // 托盘长隐恢复（31 分钟）且过冷却：第 2 次触发
    const longResume = evaluateChristmasAutoTrigger({
      nowMs: baseMs + CHRISTMAS_COOLDOWN_MS + 60_000,
      seasonKey: '2026',
      reason: 'resume',
      hiddenDurationMs: CHRISTMAS_COOLDOWN_MS + 60_000,
      sessionStorage: session2,
      localStorage,
    })
    expect(longResume).toEqual({ shouldTrigger: true, nextCount: 2 })

    // 第 3、4 次触发
    for (let i = 3; i <= CHRISTMAS_MAX_AUTO_TRIGGERS; i += 1) {
      const res = evaluateChristmasAutoTrigger({
        nowMs: baseMs + CHRISTMAS_COOLDOWN_MS * i + 120_000,
        seasonKey: '2026',
        reason: 'mount',
        sessionStorage: createMemoryStorage(),
        localStorage,
      })
      expect(res).toEqual({ shouldTrigger: true, nextCount: i })
    }

    // 第 5 次超出上限：拦截
    const capped = evaluateChristmasAutoTrigger({
      nowMs: baseMs + CHRISTMAS_COOLDOWN_MS * 10,
      seasonKey: '2026',
      reason: 'mount',
      sessionStorage: createMemoryStorage(),
      localStorage,
    })
    expect(capped).toEqual({
      shouldTrigger: false,
      skipReason: 'max_reached',
      nextCount: CHRISTMAS_MAX_AUTO_TRIGGERS,
    })
  })

  it('picks golden and regular blessings without repeating lastId', () => {
    const seqGolden = [0.05, 0.2]
    let gi = 0
    const golden = pickChristmasBlessing({
      randomFn: () => seqGolden[gi++] ?? 0,
    })
    expect(golden.isGolden).toBe(true)

    const seqRegular = [0.5, 0.0, 0.5, 0.0]
    let ri = 0
    const first = pickChristmasBlessing({ randomFn: () => seqRegular[ri++] ?? 0 })
    const second = pickChristmasBlessing({
      lastId: first.id,
      randomFn: () => seqRegular[ri++] ?? 0,
    })
    expect(first.isGolden).toBe(false)
    expect(second.isGolden).toBe(false)
    expect(second.id).not.toBe(first.id)
  })

  it('matches pure Christmas greetings and never intercepts diagnostic prompts', () => {
    expect(isChristmasGreetingPrompt('圣诞快乐')).toBe(true)
    expect(isChristmasGreetingPrompt('圣诞节快乐！🎄')).toBe(true)
    expect(isChristmasGreetingPrompt('Merry Christmas!')).toBe(true)
    expect(isChristmasGreetingPrompt('xmas')).toBe(true)
    expect(isChristmasGreetingPrompt('圣诞模组报错怎么排查')).toBe(false)
    expect(isChristmasGreetingPrompt('圣诞节开服崩溃日志分析')).toBe(false)
    expect(isChristmasGreetingPrompt('圣诞快乐，但是我的服务器打不开了帮我看看日志')).toBe(false)
  })

  it('recognizes xmas and Konami secret key sequences', () => {
    const matcher = createSecretSequenceMatcher()
    expect(matcher.feed('x')).toBeNull()
    expect(matcher.feed('M')).toBeNull()
    expect(matcher.feed('a')).toBeNull()
    expect(matcher.feed('S')).toBe('xmas')

    const konamiKeys = [
      'ArrowUp',
      'ArrowUp',
      'ArrowDown',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
      'ArrowLeft',
      'ArrowRight',
      'B',
      'a',
    ]
    for (let i = 0; i < konamiKeys.length - 1; i += 1) {
      expect(matcher.feed(konamiKeys[i]!)).toBeNull()
    }
    expect(matcher.feed(konamiKeys[konamiKeys.length - 1]!)).toBe('konami')
  })
})

describe('AppChristmasOverlay component', () => {
  const originalMatchMedia = window.matchMedia
  let consoleLogSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 25, 22, 10, 0))
    sessionStorage.clear()
    localStorage.clear()
    toastMocks.toastFn.mockClear()
    toastMocks.toastFn.success.mockClear()
    resetChristmasEggStateForTests()
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }))
  })

  afterEach(() => {
    resetChristmasEggStateForTests()
    consoleLogSpy.mockRestore()
    window.matchMedia = originalMatchMedia
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  it('drops trees, hats, and clickable gifts on first open and explodes sparkles on click', async () => {
    const wrapper = mount(AppChristmasOverlay, { attachTo: document.body })
    await flushPromises()

    expect(document.body.querySelectorAll('.christmas-drop[data-kind="tree"]').length).toBeGreaterThan(0)
    expect(document.body.querySelectorAll('.christmas-drop[data-kind="hat"]').length).toBeGreaterThan(0)
    const giftBtn = document.body.querySelector('.christmas-gift-btn') as HTMLButtonElement | null
    expect(giftBtn).not.toBeNull()
    expect(consoleLogSpy).toHaveBeenCalledTimes(1)

    giftBtn!.click()
    await flushPromises()

    expect(document.body.querySelectorAll('.christmas-sparkle').length).toBeGreaterThan(0)
    const calledCount = toastMocks.toastFn.mock.calls.length + toastMocks.toastFn.success.mock.calls.length
    expect(calledCount).toBe(1)

    // 推进到所有掉落与星屑结束并自动清理
    vi.advanceTimersByTime(6000)
    await flushPromises()
    expect(document.body.querySelector('.christmas-overlay')).toBeNull()

    wrapper.unmount()
  })

  it('falls back to a gentle toast without falling particles when reduced motion is preferred', async () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }))

    const wrapper = mount(AppChristmasOverlay, { attachTo: document.body })
    await flushPromises()

    expect(document.body.querySelectorAll('.christmas-drop').length).toBe(0)
    const calledCount = toastMocks.toastFn.mock.calls.length + toastMocks.toastFn.success.mock.calls.length
    expect(calledCount).toBe(1)

    wrapper.unmount()
  })

  it('ignores secret key sequences inside input fields and triggers outside inputs even out of season', async () => {
    vi.setSystemTime(new Date(2026, 5, 1, 12, 0, 0))
    const wrapper = mount(AppChristmasOverlay, { attachTo: document.body })
    await flushPromises()

    expect(document.body.querySelectorAll('.christmas-drop').length).toBe(0)
    expect(consoleLogSpy).not.toHaveBeenCalled()

    // 输入框内敲 xmas 不误触发
    const input = document.createElement('input')
    document.body.appendChild(input)
    for (const key of ['x', 'm', 'a', 's']) {
      input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
    }
    await flushPromises()
    expect(document.body.querySelectorAll('.christmas-drop').length).toBe(0)

    // 非输入区域敲 xmas 全年可触发
    for (const key of ['x', 'm', 'a', 's']) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key }))
    }
    await flushPromises()
    expect(document.body.querySelectorAll('.christmas-drop').length).toBeGreaterThan(0)

    wrapper.unmount()
  })
})
