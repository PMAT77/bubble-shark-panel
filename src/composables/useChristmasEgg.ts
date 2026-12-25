import { readonly, ref } from 'vue'
import { getDesktopBridge } from '@/utils/desktop-bridge'
import {
  CHRISTMAS_CONSOLE_GREETING,
  CHRISTMAS_CONSOLE_TREE_LINES,
  type StorageLike,
  evaluateChristmasAutoTrigger,
  getChristmasWindowInfo,
  isChristmasPreviewSearch,
} from '../../shared/christmas-egg'

export type ChristmasDropSource = 'auto' | 'logo' | 'konami' | 'xmas' | 'ai' | 'shell'
export type ChristmasDropIntensity = 'normal' | 'blizzard'

export interface ChristmasDropEvent {
  source: ChristmasDropSource
  intensity: ChristmasDropIntensity
}

export interface ChristmasBubbleOrigin {
  x: number
  y: number
}

const MANUAL_DROP_THROTTLE_MS = 900
const LOGO_TAP_WINDOW_MS = 1500
const LOGO_TAP_TARGET_COUNT = 3
const WINDOW_REFRESH_INTERVAL_MS = 60_000

const XMAS_SEQUENCE = ['x', 'm', 'a', 's'] as const
const KONAMI_SEQUENCE = [
  'arrowup',
  'arrowup',
  'arrowdown',
  'arrowdown',
  'arrowleft',
  'arrowright',
  'arrowleft',
  'arrowright',
  'b',
  'a',
] as const

const isChristmasSeasonRef = ref(false)
const currentSeasonKeyRef = ref<string | null>(null)
const isPreviewModeRef = ref(false)

const dropListeners = new Set<(event: ChristmasDropEvent) => void>()
const bubbleListeners = new Set<(origin: ChristmasBubbleOrigin) => void>()

let lastManualDropAt = 0
let logoTapTimestamps: number[] = []
let hasPrintedConsoleGreeting = false
let runtimeRefCount = 0
let runtimeCleanup: (() => void) | null = null

export interface SecretSequenceMatcher {
  feed: (key: string) => 'xmas' | 'konami' | null
  reset: () => void
}

export function createSecretSequenceMatcher(): SecretSequenceMatcher {
  const buffer: string[] = []
  const maxLen = KONAMI_SEQUENCE.length

  const endsWith = (target: readonly string[]): boolean => {
    if (buffer.length < target.length) return false
    const offset = buffer.length - target.length
    for (let i = 0; i < target.length; i += 1) {
      if (buffer[offset + i] !== target[i]) return false
    }
    return true
  }

  return {
    feed(rawKey: string) {
      const key = rawKey.toLowerCase()
      if (!key) return null
      buffer.push(key)
      if (buffer.length > maxLen) {
        buffer.splice(0, buffer.length - maxLen)
      }
      if (endsWith(KONAMI_SEQUENCE)) {
        buffer.length = 0
        return 'konami'
      }
      if (endsWith(XMAS_SEQUENCE)) {
        buffer.length = 0
        return 'xmas'
      }
      return null
    },
    reset() {
      buffer.length = 0
    },
  }
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as { tagName?: string, isContentEditable?: boolean }
  if (el.isContentEditable) return true
  const tag = el.tagName?.toUpperCase()
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function getSafeBrowserStorage(kind: 'sessionStorage' | 'localStorage'): StorageLike | null {
  if (typeof window === 'undefined') return null
  try {
    return window[kind]
  }
  catch {
    return null
  }
}

export function refreshChristmasWindow(now: Date = new Date()): void {
  const search = typeof window !== 'undefined' ? window.location.search : ''
  const forcePreview = isChristmasPreviewSearch(search)
  const info = getChristmasWindowInfo(now, { forcePreview })
  isChristmasSeasonRef.value = info.active
  currentSeasonKeyRef.value = info.seasonKey
  isPreviewModeRef.value = info.preview
}

export function onChristmasDrop(listener: (event: ChristmasDropEvent) => void): () => void {
  dropListeners.add(listener)
  return () => {
    dropListeners.delete(listener)
  }
}

export function onChristmasBubbles(listener: (origin: ChristmasBubbleOrigin) => void): () => void {
  bubbleListeners.add(listener)
  return () => {
    bubbleListeners.delete(listener)
  }
}

export function triggerChristmasDrop(options: {
  source?: ChristmasDropSource
  intensity?: ChristmasDropIntensity
  force?: boolean
} = {}): boolean {
  const source = options.source ?? 'auto'
  const intensity = options.intensity ?? 'normal'
  const now = Date.now()
  if (source !== 'auto' && !options.force && now - lastManualDropAt < MANUAL_DROP_THROTTLE_MS) {
    return false
  }
  if (source !== 'auto') {
    lastManualDropAt = now
  }
  for (const listener of dropListeners) {
    listener({ source, intensity })
  }
  return true
}

export function triggerChristmasBubbles(origin: ChristmasBubbleOrigin): void {
  for (const listener of bubbleListeners) {
    listener(origin)
  }
}

export function registerChristmasLogoTap(event?: MouseEvent, nowMs: number = Date.now()): { triggered: boolean } {
  if (!isChristmasSeasonRef.value) {
    logoTapTimestamps = []
    return { triggered: false }
  }
  logoTapTimestamps = logoTapTimestamps.filter(ts => nowMs - ts <= LOGO_TAP_WINDOW_MS)
  logoTapTimestamps.push(nowMs)
  if (logoTapTimestamps.length < LOGO_TAP_TARGET_COUNT) {
    return { triggered: false }
  }
  logoTapTimestamps = []

  let x = typeof window !== 'undefined' ? window.innerWidth * 0.12 : 120
  let y = 40
  if (event?.currentTarget instanceof HTMLElement) {
    const rect = event.currentTarget.getBoundingClientRect()
    x = rect.left + rect.width * 0.55
    y = rect.top + rect.height * 0.45
  }
  else if (typeof event?.clientX === 'number' && typeof event?.clientY === 'number') {
    x = event.clientX
    y = event.clientY
  }
  triggerChristmasBubbles({ x, y })
  triggerChristmasDrop({ source: 'logo', intensity: 'normal' })
  return { triggered: true }
}

export function printChristmasConsoleGreeting(): boolean {
  if (!isChristmasSeasonRef.value || hasPrintedConsoleGreeting) {
    return false
  }
  hasPrintedConsoleGreeting = true
  const tree = CHRISTMAS_CONSOLE_TREE_LINES.join('\n')
  console.log(
    `%c${tree}\n%c${CHRISTMAS_CONSOLE_GREETING}`,
    'color: #2f9e5b; font-weight: 700; line-height: 1.25;',
    'color: #e8923a; font-weight: 600;',
  )
  return true
}

function tryAutoTrigger(reason: 'mount' | 'resume', hiddenDurationMs?: number): boolean {
  refreshChristmasWindow()
  const seasonKey = currentSeasonKeyRef.value
  if (!isChristmasSeasonRef.value || !seasonKey) {
    return false
  }
  const decision = evaluateChristmasAutoTrigger({
    nowMs: Date.now(),
    seasonKey,
    reason,
    hiddenDurationMs,
    sessionStorage: getSafeBrowserStorage('sessionStorage'),
    localStorage: getSafeBrowserStorage('localStorage'),
  })
  if (!decision.shouldTrigger) {
    return false
  }
  return triggerChristmasDrop({ source: 'auto', intensity: 'normal' })
}

export function setupChristmasEggRuntime(): () => void {
  runtimeRefCount += 1
  if (runtimeRefCount === 1) {
    refreshChristmasWindow()
    if (isChristmasSeasonRef.value) {
      printChristmasConsoleGreeting()
      tryAutoTrigger('mount')
    }

    const windowTimer = window.setInterval(() => {
      refreshChristmasWindow()
    }, WINDOW_REFRESH_INTERVAL_MS)

    let hiddenAtMs: number | null = null
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAtMs = Date.now()
        return
      }
      if (hiddenAtMs === null) return
      const hiddenDurationMs = Math.max(0, Date.now() - hiddenAtMs)
      hiddenAtMs = null
      tryAutoTrigger('resume', hiddenDurationMs)
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)

    const matcher = createSecretSequenceMatcher()
    const handleKeydown = (event: KeyboardEvent) => {
      if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) {
        return
      }
      if (isEditableEventTarget(event.target)) {
        return
      }
      const matched = matcher.feed(event.key)
      if (matched === 'konami') {
        triggerChristmasDrop({ source: 'konami', intensity: 'blizzard' })
      }
      else if (matched === 'xmas') {
        triggerChristmasDrop({ source: 'xmas', intensity: 'normal' })
      }
    }
    window.addEventListener('keydown', handleKeydown)

    const bridge = getDesktopBridge()
    const unsubscribeResume = bridge?.onWindowResumed?.(({ hiddenDurationMs }) => {
      tryAutoTrigger('resume', hiddenDurationMs)
    })
    const unsubscribeShellTrigger = bridge?.onChristmasTrigger?.(() => {
      triggerChristmasDrop({ source: 'shell', intensity: 'normal' })
    })

    runtimeCleanup = () => {
      window.clearInterval(windowTimer)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('keydown', handleKeydown)
      unsubscribeResume?.()
      unsubscribeShellTrigger?.()
    }
  }

  let released = false
  return () => {
    if (released) return
    released = true
    runtimeRefCount = Math.max(0, runtimeRefCount - 1)
    if (runtimeRefCount === 0 && runtimeCleanup) {
      runtimeCleanup()
      runtimeCleanup = null
    }
  }
}

export function resetChristmasEggStateForTests(): void {
  isChristmasSeasonRef.value = false
  currentSeasonKeyRef.value = null
  isPreviewModeRef.value = false
  lastManualDropAt = 0
  logoTapTimestamps = []
  hasPrintedConsoleGreeting = false
  dropListeners.clear()
  bubbleListeners.clear()
  if (runtimeCleanup) {
    runtimeCleanup()
    runtimeCleanup = null
  }
  runtimeRefCount = 0
}

export function useChristmasEgg() {
  return {
    isChristmasSeason: readonly(isChristmasSeasonRef),
    currentSeasonKey: readonly(currentSeasonKeyRef),
    isPreviewMode: readonly(isPreviewModeRef),
    refreshChristmasWindow,
    triggerChristmasDrop,
    triggerChristmasBubbles,
    registerChristmasLogoTap,
    printChristmasConsoleGreeting,
  }
}
