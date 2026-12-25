import type { ChristmasDropIntensity } from '@/composables/useChristmasEgg'

export type ChristmasDropKind = 'tree' | 'hat' | 'gift' | 'snow'

export interface ChristmasDropItem {
  id: string
  batchId: string
  kind: ChristmasDropKind
  variant: 0 | 1 | 2
  interactive: boolean
  goldenGlow: boolean
  xPercent: number
  sizePx: number
  durationMs: number
  delayMs: number
  driftPx: number
  startRotateDeg: number
  endRotateDeg: number
}

export interface ChristmasSparkleItem {
  id: string
  x: number
  y: number
  dx: number
  dy: number
  size: number
  color: string
}

export interface ChristmasBubbleItem {
  id: string
  x: number
  y: number
  dx: number
  dy: number
  size: number
  delayMs: number
  color: string
}

let sequence = 0

function nextId(prefix: string): string {
  sequence += 1
  return `${prefix}-${Date.now().toString(36)}-${sequence}`
}

function randomBetween(min: number, max: number, randomFn: () => number): number {
  return min + (max - min) * randomFn()
}

function shuffledIndices(count: number, randomFn: () => number): number[] {
  const arr = Array.from({ length: count }, (_, idx) => idx)
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(randomFn() * (i + 1))
    const tmp = arr[i]!
    arr[i] = arr[j]!
    arr[j] = tmp
  }
  return arr
}

export function createChristmasDropWave(
  intensity: ChristmasDropIntensity = 'normal',
  randomFn: () => number = Math.random,
): { batchId: string, items: ChristmasDropItem[], maxFinishMs: number } {
  const batchId = nextId('xmas-wave')
  const counts = intensity === 'blizzard'
    ? { tree: 11, hat: 11, gift: 12, snow: 10, interactiveGifts: 7 }
    : { tree: 7, hat: 7, gift: 8, snow: 6, interactiveGifts: 5 }

  const kinds: Array<{ kind: ChristmasDropKind, interactive: boolean, goldenGlow: boolean }> = []
  for (let i = 0; i < counts.tree; i += 1) {
    kinds.push({ kind: 'tree', interactive: false, goldenGlow: false })
  }
  for (let i = 0; i < counts.hat; i += 1) {
    kinds.push({ kind: 'hat', interactive: false, goldenGlow: false })
  }
  for (let i = 0; i < counts.gift; i += 1) {
    const interactive = i < counts.interactiveGifts
    const goldenGlow = interactive && (i === 0 || (intensity === 'blizzard' && i === 1))
    kinds.push({ kind: 'gift', interactive, goldenGlow })
  }
  for (let i = 0; i < counts.snow; i += 1) {
    kinds.push({ kind: 'snow', interactive: false, goldenGlow: false })
  }

  const order = shuffledIndices(kinds.length, randomFn)
  const total = kinds.length
  const spanWidth = 92
  const slotWidth = spanWidth / total

  let maxFinishMs = 0
  const items: ChristmasDropItem[] = order.map((slotIndex, itemIdx) => {
    const spec = kinds[itemIdx]!
    const baseX = 4 + slotIndex * slotWidth
    const xPercent = Math.min(96, Math.max(4, baseX + randomBetween(0.15, 0.85, randomFn) * slotWidth))
    const sizePx = spec.kind === 'snow'
      ? Math.round(randomBetween(16, 24, randomFn))
      : spec.kind === 'tree'
        ? Math.round(randomBetween(32, 46, randomFn))
        : spec.kind === 'hat'
          ? Math.round(randomBetween(30, 42, randomFn))
          : spec.interactive
            ? Math.round(randomBetween(34, 44, randomFn))
            : Math.round(randomBetween(26, 36, randomFn))

    const delayMs = Math.round(randomBetween(0, intensity === 'blizzard' ? 1150 : 1280, randomFn))
    const durationMs = Math.round(randomBetween(2900, 3450, randomFn))
    const finishMs = delayMs + durationMs
    if (finishMs > maxFinishMs) {
      maxFinishMs = finishMs
    }

    const driftPx = Math.round(randomBetween(-42, 42, randomFn))
    const startRotateDeg = Math.round(randomBetween(-24, 24, randomFn))
    const endRotateDeg = Math.round(startRotateDeg + randomBetween(-75, 75, randomFn))
    const variant: 0 | 1 | 2 = spec.goldenGlow
      ? 2
      : ((itemIdx % 2) as 0 | 1)

    return {
      id: nextId('xmas-item'),
      batchId,
      kind: spec.kind,
      variant,
      interactive: spec.interactive,
      goldenGlow: spec.goldenGlow,
      xPercent,
      sizePx,
      durationMs,
      delayMs,
      driftPx,
      startRotateDeg,
      endRotateDeg,
    }
  })

  return { batchId, items, maxFinishMs }
}

const SPARKLE_COLORS = ['#F5B36B', '#EF6B6B', '#FFF5DC', '#65C987']

export function createGiftSparkles(
  x: number,
  y: number,
  randomFn: () => number = Math.random,
): ChristmasSparkleItem[] {
  const count = 9
  return Array.from({ length: count }, (_, idx) => {
    const angle = (Math.PI * 2 * idx) / count + randomBetween(-0.22, 0.22, randomFn)
    const distance = randomBetween(34, 68, randomFn)
    return {
      id: nextId('xmas-spark'),
      x,
      y,
      dx: Math.round(Math.cos(angle) * distance),
      dy: Math.round(Math.sin(angle) * distance - 12),
      size: Math.round(randomBetween(5, 9, randomFn)),
      color: SPARKLE_COLORS[idx % SPARKLE_COLORS.length]!,
    }
  })
}

const BUBBLE_COLORS = ['#F5B36B', '#EF6B6B', '#7CC7F5', '#FFF5DC', '#65C987', '#FDE4BC']

export function createChristmasBubbles(
  x: number,
  y: number,
  randomFn: () => number = Math.random,
): ChristmasBubbleItem[] {
  return Array.from({ length: 6 }, (_, idx) => ({
    id: nextId('xmas-bubble'),
    x: x + Math.round(randomBetween(-8, 8, randomFn)),
    y: y + Math.round(randomBetween(-6, 6, randomFn)),
    dx: Math.round(randomBetween(18, 66, randomFn) * (idx % 2 === 0 ? 1 : 0.7)),
    dy: Math.round(-randomBetween(46, 98, randomFn)),
    size: Math.round(randomBetween(10, 18, randomFn)),
    delayMs: idx * 70,
    color: BUBBLE_COLORS[idx % BUBBLE_COLORS.length]!,
  }))
}
