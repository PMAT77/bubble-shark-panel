import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'

export type FloatingSnapEdge = 'left' | 'right'

interface PersistedFloatingPosition {
  edge: FloatingSnapEdge
  yRatio: number
}

interface VelocitySample {
  t: number
  x: number
  y: number
}

export interface FloatingEdgeSnapOptions {
  targetRef: Ref<HTMLElement | null>
  storageKey: () => string
  /** 首次无持久化记录时距视口底部的距离（避开底部操作栏与回到顶部按钮） */
  defaultBottomOffset?: number
  minTop?: number
  minBottom?: number
  dragThreshold?: number
  keyboardStep?: number
  /** 距离左右边缘多少像素内开始连续融边（内凹圆弧与圆角同步过渡） */
  mergeZonePx?: number
}

const DEFAULT_WIDTH = 44
const DEFAULT_HEIGHT = 44
const ANNOUNCE_CLEAR_MS = 1000
const VELOCITY_WINDOW_MS = 90
const MAX_LAUNCH_VELOCITY = 1800

// Apple iOS Fluid 风格临界微欠阻尼弹簧（ζ ≈ 0.87：敏捷贴边、零穿屏乱弹）
const SPRING_X_STIFFNESS = 380
const SPRING_X_DAMPING = 34
const SPRING_Y_STIFFNESS = 320
const SPRING_Y_DAMPING = 32
const SETTLE_POS_EPSILON = 0.45
const SETTLE_VEL_EPSILON = 8

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function smoothstep(t: number): number {
  const c = clamp(t, 0, 1)
  return c * c * (3 - 2 * c)
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function readPersistedPosition(key: string): PersistedFloatingPosition | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null
    const raw = window.localStorage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (parsed.edge !== 'left' && parsed.edge !== 'right') return null
    if (typeof parsed.yRatio !== 'number' || !Number.isFinite(parsed.yRatio)) return null
    return {
      edge: parsed.edge,
      yRatio: clamp(parsed.yRatio, 0, 1),
    }
  }
  catch {
    return null
  }
}

function writePersistedPosition(key: string, pos: PersistedFloatingPosition) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(key, JSON.stringify({
      edge: pos.edge,
      yRatio: Number(clamp(pos.yRatio, 0, 1).toFixed(4)),
    }))
  }
  catch {
    // 忽略受限存储环境的写入异常
  }
}

/**
 * 悬浮灵动岛物理弹簧拖拽 + 距离连续融边 composable。
 *
 * - 拖拽与弹簧滑行期暴露高精度浮点坐标（供纯 GPU translate3d 合成，0 重排）；
 * - 松手继承出手初速度与惯性投射选边，以半隐式欧拉弹簧自然贴边且随时可打断；
 * - 距边缘 `mergeZonePx` 内实时输出 `mergeProgress (0..1)` 与 `visualEdge`，驱动内凹圆弧与圆角连续融合。
 */
export function useFloatingEdgeSnap(options: FloatingEdgeSnapOptions) {
  const defaultBottomOffset = options.defaultBottomOffset ?? 96
  const minTop = options.minTop ?? 16
  const minBottom = options.minBottom ?? 16
  const dragThreshold = options.dragThreshold ?? 4
  const keyboardStep = options.keyboardStep ?? 24
  const mergeZonePx = options.mergeZonePx ?? 40

  const edge = ref<FloatingSnapEdge>('right')
  const visualEdge = ref<FloatingSnapEdge>('right')
  const yRatio = ref<number | null>(null)
  const x = ref(0)
  const y = ref(0)
  const mergeProgress = ref(1)
  const isDragging = ref(false)
  const isSnapping = ref(false)
  const snapPulseSeq = ref(0)
  const liveAnnouncement = ref('')

  const isDockedStable = computed(() => !isDragging.value && !isSnapping.value)

  let activePointerId: number | null = null
  let startClientX = 0
  let startClientY = 0
  let offsetX = 0
  let offsetY = 0
  let movedDuringPointer = false
  let suppressNextClick = false
  let velocitySamples: VelocitySample[] = []
  let springRafId: number | null = null
  let clickResetTimer: ReturnType<typeof setTimeout> | null = null
  let announceTimer: ReturnType<typeof setTimeout> | null = null
  let resizeObserver: ResizeObserver | null = null

  function getViewportSize() {
    if (typeof window === 'undefined') {
      return { width: 1280, height: 720 }
    }
    return {
      width: window.innerWidth || 1280,
      height: window.innerHeight || 720,
    }
  }

  function measureElementSize() {
    const el = options.targetRef.value
    if (el) {
      const rect = el.getBoundingClientRect()
      const width = el.offsetWidth || rect.width
      const height = el.offsetHeight || rect.height
      if (width > 0 && height > 0) {
        return { width, height }
      }
    }
    return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT }
  }

  function getBounds(width: number, height: number) {
    const viewport = getViewportSize()
    const maxX = Math.max(0, viewport.width - width)
    const clampedMinY = Math.min(minTop, Math.max(0, viewport.height - height))
    const maxY = Math.max(clampedMinY, viewport.height - height - minBottom)
    return {
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      maxX,
      minY: clampedMinY,
      maxY,
    }
  }

  function computeRatioFromY(nextY: number, minY: number, maxY: number): number {
    if (maxY <= minY) return 1
    return clamp((nextY - minY) / (maxY - minY), 0, 1)
  }

  function updateMergeByPosition(posX: number, maxX: number, lockedEdge?: FloatingSnapEdge) {
    const distLeft = Math.max(0, posX)
    const distRight = Math.max(0, maxX - posX)
    const activeEdge = lockedEdge ?? (distLeft <= distRight ? 'left' : 'right')
    const dist = activeEdge === 'left' ? distLeft : distRight
    visualEdge.value = activeEdge
    if (mergeZonePx <= 0 || dist <= 0) {
      mergeProgress.value = dist <= 0 ? 1 : 0
      return
    }
    mergeProgress.value = dist >= mergeZonePx ? 0 : smoothstep(1 - dist / mergeZonePx)
  }

  function cancelSpring() {
    if (springRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(springRafId)
    }
    springRafId = null
    isSnapping.value = false
  }

  function announce(text: string) {
    liveAnnouncement.value = text
    if (announceTimer) clearTimeout(announceTimer)
    announceTimer = setTimeout(() => {
      liveAnnouncement.value = ''
      announceTimer = null
    }, ANNOUNCE_CLEAR_MS)
  }

  function syncDockedPosition() {
    if (isDragging.value || isSnapping.value) return
    const { width, height } = measureElementSize()
    const { viewportHeight, maxX, minY, maxY } = getBounds(width, height)
    const nextY = yRatio.value === null
      ? clamp(viewportHeight - height - defaultBottomOffset, minY, maxY)
      : clamp(minY + yRatio.value * (maxY - minY), minY, maxY)
    const nextX = edge.value === 'left' ? 0 : maxX

    x.value = Math.round(nextX)
    y.value = Math.round(nextY)
    visualEdge.value = edge.value
    mergeProgress.value = 1
  }

  function loadPersistedState() {
    cancelSpring()
    const saved = readPersistedPosition(options.storageKey())
    if (saved) {
      edge.value = saved.edge
      visualEdge.value = saved.edge
      yRatio.value = saved.yRatio
    }
    else {
      edge.value = 'right'
      visualEdge.value = 'right'
      yRatio.value = null
    }
    syncDockedPosition()
  }

  function persistCurrentState(targetY: number, minY: number, maxY: number) {
    const ratio = computeRatioFromY(targetY, minY, maxY)
    yRatio.value = ratio
    writePersistedPosition(options.storageKey(), {
      edge: edge.value,
      yRatio: ratio,
    })
  }

  function pushVelocitySample(px: number, py: number) {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    velocitySamples.push({ t: now, x: px, y: py })
    const cutoff = now - VELOCITY_WINDOW_MS
    while (velocitySamples.length > 6 || (velocitySamples.length > 2 && velocitySamples[0].t < cutoff)) {
      velocitySamples.shift()
    }
  }

  function computeLaunchVelocity(): { vx: number, vy: number } {
    if (velocitySamples.length < 2) return { vx: 0, vy: 0 }
    const first = velocitySamples[0]
    const last = velocitySamples[velocitySamples.length - 1]
    const dtSec = (last.t - first.t) / 1000
    if (dtSec <= 0.004) return { vx: 0, vy: 0 }
    return {
      vx: clamp((last.x - first.x) / dtSec, -MAX_LAUNCH_VELOCITY, MAX_LAUNCH_VELOCITY),
      vy: clamp((last.y - first.y) / dtSec, -MAX_LAUNCH_VELOCITY, MAX_LAUNCH_VELOCITY),
    }
  }

  function launchSpringToEdge(targetEdge: FloatingSnapEdge, targetY: number, initVx: number, initVy: number) {
    cancelSpring()
    edge.value = targetEdge
    visualEdge.value = targetEdge

    const { width, height } = measureElementSize()
    const { maxX, minY, maxY } = getBounds(width, height)
    const targetX = targetEdge === 'left' ? 0 : maxX
    const clampedTargetY = clamp(targetY, minY, maxY)

    persistCurrentState(clampedTargetY, minY, maxY)

    if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
      x.value = Math.round(targetX)
      y.value = Math.round(clampedTargetY)
      mergeProgress.value = 1
      snapPulseSeq.value += 1
      return
    }

    isSnapping.value = true
    let curX = x.value
    let curY = y.value
    let vx = initVx
    let vy = initVy
    let lastTime = typeof performance !== 'undefined' ? performance.now() : Date.now()

    const step = (now: number) => {
      const dt = Math.min(Math.max((now - lastTime) / 1000, 0.001), 0.032)
      lastTime = now

      const { width: liveW, height: liveH } = measureElementSize()
      const liveBounds = getBounds(liveW, liveH)
      const liveTargetX = targetEdge === 'left' ? 0 : liveBounds.maxX
      const liveTargetY = clamp(clampedTargetY, liveBounds.minY, liveBounds.maxY)

      // 半隐式欧拉弹簧积分
      const ax = (liveTargetX - curX) * SPRING_X_STIFFNESS - vx * SPRING_X_DAMPING
      const ay = (liveTargetY - curY) * SPRING_Y_STIFFNESS - vy * SPRING_Y_DAMPING
      vx += ax * dt
      vy += ay * dt
      curX += vx * dt
      curY += vy * dt

      // 柔和贴边限位：绝不冲出视口外
      if (curX < 0) {
        curX = 0
        vx = Math.abs(vx) * 0.08
      }
      else if (curX > liveBounds.maxX) {
        curX = liveBounds.maxX
        vx = -Math.abs(vx) * 0.08
      }
      curY = clamp(curY, liveBounds.minY, liveBounds.maxY)

      const settled = Math.abs(liveTargetX - curX) < SETTLE_POS_EPSILON
        && Math.abs(vx) < SETTLE_VEL_EPSILON
        && Math.abs(liveTargetY - curY) < SETTLE_POS_EPSILON
        && Math.abs(vy) < SETTLE_VEL_EPSILON

      if (settled) {
        x.value = Math.round(liveTargetX)
        y.value = Math.round(liveTargetY)
        mergeProgress.value = 1
        visualEdge.value = targetEdge
        springRafId = null
        isSnapping.value = false
        snapPulseSeq.value += 1
        return
      }

      x.value = curX
      y.value = curY
      updateMergeByPosition(curX, liveBounds.maxX, targetEdge)
      springRafId = requestAnimationFrame(step)
    }

    springRafId = requestAnimationFrame(step)
  }

  function detachWindowDragListeners() {
    if (typeof window === 'undefined') return
    window.removeEventListener('pointermove', handlePointerMove)
    window.removeEventListener('pointerup', handlePointerUp)
    window.removeEventListener('pointercancel', handlePointerCancel)
    window.removeEventListener('blur', handleWindowBlur)
  }

  function finishDrag(shouldSnap: boolean) {
    if (activePointerId === null) return
    const pointerId = activePointerId
    activePointerId = null
    detachWindowDragListeners()

    const el = options.targetRef.value
    if (el && typeof el.releasePointerCapture === 'function') {
      try {
        if (typeof el.hasPointerCapture !== 'function' || el.hasPointerCapture(pointerId)) {
          el.releasePointerCapture(pointerId)
        }
      }
      catch {
        // 忽略已自动释放的指针捕获异常
      }
    }

    const wasDragging = isDragging.value
    isDragging.value = false

    if (!wasDragging) {
      movedDuringPointer = false
      velocitySamples = []
      return
    }

    // 阻止紧随本次松手产生的 click 事件误触面板开关
    suppressNextClick = true
    if (clickResetTimer) clearTimeout(clickResetTimer)
    clickResetTimer = setTimeout(() => {
      suppressNextClick = false
      clickResetTimer = null
    }, 0)

    const { vx, vy } = computeLaunchVelocity()
    velocitySamples = []

    const { width, height } = measureElementSize()
    const { viewportWidth, minY, maxY } = getBounds(width, height)

    let nextEdge = edge.value
    if (shouldSnap) {
      const projectedCenterX = x.value + width / 2 + vx * 0.11
      nextEdge = projectedCenterX < viewportWidth / 2 ? 'left' : 'right'
    }
    const projectedY = clamp(y.value + vy * 0.055, minY, maxY)

    launchSpringToEdge(nextEdge, projectedY, vx * 0.55, vy * 0.4)
    announce(nextEdge === 'left' ? 'AI 诊断按钮已吸附至左侧边缘' : 'AI 诊断按钮已吸附至右侧边缘')
    movedDuringPointer = false
  }

  function handlePointerDown(event: PointerEvent) {
    if (event.button !== 0) return
    const el = options.targetRef.value
    if (!el) return

    // 可随时打断正在飞行的弹簧动画
    if (isSnapping.value) {
      cancelSpring()
    }

    const rect = el.getBoundingClientRect()
    const currentLeft = rect.width > 0 ? rect.left : x.value
    const currentTop = rect.height > 0 ? rect.top : y.value

    activePointerId = event.pointerId
    startClientX = event.clientX
    startClientY = event.clientY
    offsetX = event.clientX - currentLeft
    offsetY = event.clientY - currentTop
    x.value = currentLeft
    y.value = currentTop
    movedDuringPointer = false
    velocitySamples = []
    pushVelocitySample(currentLeft, currentTop)

    if (typeof el.setPointerCapture === 'function') {
      try {
        el.setPointerCapture(event.pointerId)
      }
      catch {
        // 兼容未激活 pointerId 或测试环境
      }
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('pointermove', handlePointerMove)
      window.addEventListener('pointerup', handlePointerUp)
      window.addEventListener('pointercancel', handlePointerCancel)
      window.addEventListener('blur', handleWindowBlur)
    }
  }

  function handlePointerMove(event: PointerEvent) {
    if (activePointerId === null || event.pointerId !== activePointerId) return

    const dx = event.clientX - startClientX
    const dy = event.clientY - startClientY
    if (!movedDuringPointer) {
      if (Math.hypot(dx, dy) < dragThreshold) return
      movedDuringPointer = true
      isDragging.value = true
    }

    const { width, height } = measureElementSize()
    const { maxX, minY, maxY } = getBounds(width, height)
    const nextX = clamp(event.clientX - offsetX, 0, maxX)
    const nextY = clamp(event.clientY - offsetY, minY, maxY)
    x.value = nextX
    y.value = nextY
    pushVelocitySample(nextX, nextY)
    updateMergeByPosition(nextX, maxX)
  }

  function handlePointerUp(event: PointerEvent) {
    if (activePointerId === null || event.pointerId !== activePointerId) return
    finishDrag(true)
  }

  function handlePointerCancel(event: PointerEvent) {
    if (activePointerId === null || event.pointerId !== activePointerId) return
    finishDrag(true)
  }

  function handleLostPointerCapture() {
    if (activePointerId !== null && isDragging.value) {
      finishDrag(true)
    }
  }

  function handleWindowBlur() {
    if (activePointerId !== null) {
      finishDrag(true)
    }
  }

  function handleKeydown(event: KeyboardEvent) {
    if (
      event.key !== 'ArrowUp'
      && event.key !== 'ArrowDown'
      && event.key !== 'ArrowLeft'
      && event.key !== 'ArrowRight'
    ) {
      return
    }
    event.preventDefault()
    cancelSpring()

    const { width, height } = measureElementSize()
    const { maxX, minY, maxY } = getBounds(width, height)

    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      const delta = event.key === 'ArrowUp' ? -keyboardStep : keyboardStep
      const nextY = Math.round(clamp(y.value + delta, minY, maxY))
      y.value = nextY
      persistCurrentState(nextY, minY, maxY)
      syncDockedPosition()
      announce(event.key === 'ArrowUp' ? 'AI 诊断按钮已向上移动' : 'AI 诊断按钮已向下移动')
      return
    }

    const nextEdge: FloatingSnapEdge = event.key === 'ArrowLeft' ? 'left' : 'right'
    edge.value = nextEdge
    visualEdge.value = nextEdge
    x.value = nextEdge === 'left' ? 0 : maxX
    mergeProgress.value = 1
    persistCurrentState(y.value, minY, maxY)
    syncDockedPosition()
    snapPulseSeq.value += 1
    announce(nextEdge === 'left' ? 'AI 诊断按钮已吸附至左侧边缘' : 'AI 诊断按钮已吸附至右侧边缘')
  }

  function shouldSuppressClick(): boolean {
    if (!suppressNextClick) return false
    suppressNextClick = false
    if (clickResetTimer) {
      clearTimeout(clickResetTimer)
      clickResetTimer = null
    }
    return true
  }

  function handleResize() {
    if (isDragging.value) return
    cancelSpring()
    syncDockedPosition()
  }

  function observeTarget(el: HTMLElement | null) {
    if (resizeObserver) {
      resizeObserver.disconnect()
      resizeObserver = null
    }
    if (!el || typeof ResizeObserver === 'undefined') return
    resizeObserver = new ResizeObserver(() => {
      if (!isDragging.value && !isSnapping.value) {
        syncDockedPosition()
      }
    })
    resizeObserver.observe(el)
  }

  loadPersistedState()

  watch(options.storageKey, () => {
    loadPersistedState()
    void nextTick(() => syncDockedPosition())
  })

  watch(options.targetRef, (el) => {
    observeTarget(el)
    if (el && !isDragging.value && !isSnapping.value) {
      void nextTick(() => syncDockedPosition())
    }
  })

  onMounted(() => {
    observeTarget(options.targetRef.value)
    void nextTick(() => {
      syncDockedPosition()
    })
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', handleResize)
    }
  })

  onBeforeUnmount(() => {
    cancelSpring()
    detachWindowDragListeners()
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', handleResize)
    }
    if (resizeObserver) {
      resizeObserver.disconnect()
      resizeObserver = null
    }
    if (clickResetTimer) clearTimeout(clickResetTimer)
    if (announceTimer) clearTimeout(announceTimer)
  })

  return {
    edge,
    visualEdge,
    x,
    y,
    mergeProgress,
    isDragging,
    isSnapping,
    isDockedStable,
    snapPulseSeq,
    liveAnnouncement,
    syncDockedPosition,
    handlePointerDown,
    handleLostPointerCapture,
    handleKeydown,
    shouldSuppressClick,
  }
}
