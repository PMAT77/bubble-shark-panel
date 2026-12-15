<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { NButton } from 'naive-ui'
import type { EnrichedMapLandmark, MapViewportState, PortalMarkerTone } from '../map/mapViewport'
import {
  buildWormholeLinks,
  fitMapToContainer,
  focusViewportOnWorld,
  screenToWorld,
  zoomViewportAt,
} from '../map/mapViewport'
import DstMapIcon from './DstMapIcon.vue'

defineOptions({
  name: 'InteractiveWorldMap',
})

const props = withDefaults(defineProps<{
  imageUrl: string
  mapWidth: number
  mapHeight: number
  worldKind?: 'surface' | 'caves'
  worldName?: string
  landmarks: readonly EnrichedMapLandmark[]
  visibleKeys?: ReadonlySet<string>
  mode?: 'explore' | 'pair-pick'
  legacyMode?: boolean
  flipX?: boolean
  selectedPortalId?: string | null
  highlightedPortalId?: string | null
  hasDenseLandmarks?: boolean
  denseVisible?: boolean
  heightClass?: string
}>(), {
  worldKind: 'surface',
  worldName: '',
  mode: 'explore',
  legacyMode: false,
  flipX: true,
  selectedPortalId: null,
  highlightedPortalId: null,
  hasDenseLandmarks: false,
  denseVisible: false,
  heightClass: 'h-[min(60vh,520px)] min-h-[360px]',
})

const emit = defineEmits<{
  'select-portal': [landmark: EnrichedMapLandmark]
  'hover-portal': [portalId: string | null]
  'toggle-dense': []
}>()

const stageRef = ref<HTMLDivElement | null>(null)
const canvasRef = ref<HTMLCanvasElement | null>(null)
const containerWidth = ref(800)
const containerHeight = ref(560)
const baseScale = ref(1)
const viewport = ref<MapViewportState>({ zoom: 1, panX: 0, panY: 0 })
const imageLoaded = ref(false)
const imageFailed = ref(false)
const showGrid = ref(false)
const isFullscreen = ref(false)

/** 虫洞互通激活状态：支持悬浮即时预览与点击锁定 */
const hoveredWormholeGroup = ref<string | null>(null)
const pinnedWormholeGroup = ref<string | null>(null)
const activeWormholeGroup = computed(() => hoveredWormholeGroup.value ?? pinnedWormholeGroup.value)

/** 悬浮地标与气泡位置 */
const hoveredLandmark = ref<EnrichedMapLandmark | null>(null)
const tooltipPos = ref({ left: 12, top: 12 })

/** 鼠标实时世界坐标读数 */
const cursorCoord = ref<{ x: number, z: number } | null>(null)

const RESIZE_EPSILON = 0.5
let loadedImage: HTMLImageElement | null = null
let resizeObserver: ResizeObserver | null = null
let resizeRafId: number | null = null
let pendingResize: { width: number, height: number } | null = null
let initializedFit = false
let dragging = false
let dragMoved = false
let dragStartX = 0
let dragStartY = 0
let dragOriginPanX = 0
let dragOriginPanY = 0

const PAIR_REF_KEYS = new Set(['multiplayer_portal', 'pigking', 'oasislake', 'dragonfly', 'moonbase', 'ancient_altar'])

const effectiveScale = computed(() => baseScale.value * viewport.value.zoom)

const zoomPercent = computed(() => Math.round(viewport.value.zoom * 100))

const pinScaleFactor = computed(() => {
  const z = viewport.value.zoom
  return Math.min(1.22, Math.max(0.82, 0.88 + Math.log2(z + 0.5) * 0.16))
})

const displayedLandmarks = computed(() => {
  if (props.legacyMode) {
    // 旧缓存仅叠加带有实时坐标补齐的世界入口
    return props.landmarks.filter(lm => lm.category === 'world_portal' && Boolean(lm.portalInfo))
  }
  if (props.mode === 'pair-pick') {
    return props.landmarks.filter(lm => lm.category === 'world_portal' || PAIR_REF_KEYS.has(lm.key))
  }
  if (!props.visibleKeys) {
    return props.landmarks
  }
  return props.landmarks.filter(lm => props.visibleKeys!.has(lm.key))
})

/** 将世界入口置于渲染顶层，避免被其他地标遮挡 */
const orderedLandmarks = computed(() => {
  return displayedLandmarks.value.slice().sort((a, b) => {
    const score = (lm: EnrichedMapLandmark) => {
      if (lm.portalId && (lm.portalId === props.selectedPortalId || lm.portalId === props.highlightedPortalId)) return 4
      if (lm.category === 'world_portal') return 3
      if (lm.pairGroup && lm.pairGroup === activeWormholeGroup.value) return 3
      if (lm.tier === 'core') return 2
      return 1
    }
    return score(a) - score(b)
  })
})

const wormholeLinks = computed(() => buildWormholeLinks(displayedLandmarks.value))

const activeWormholeLinks = computed(() => {
  if (!activeWormholeGroup.value) return []
  return wormholeLinks.value.filter(link => link.pairGroup === activeWormholeGroup.value)
})

function markerScreenPos(lm: Pick<EnrichedMapLandmark, 'gridX' | 'gridZ'>) {
  return {
    x: viewport.value.panX + lm.gridX * effectiveScale.value,
    y: viewport.value.panY + lm.gridZ * effectiveScale.value,
  }
}

function wormholeArcPath(a: EnrichedMapLandmark, b: EnrichedMapLandmark): string {
  const pa = markerScreenPos(a)
  const pb = markerScreenPos(b)
  const dist = Math.hypot(pb.x - pa.x, pb.y - pa.y)
  const lift = Math.min(90, Math.max(24, dist * 0.22))
  const mx = (pa.x + pb.x) / 2
  const my = (pa.y + pb.y) / 2 - lift
  return `M${pa.x.toFixed(1)},${pa.y.toFixed(1)} Q${mx.toFixed(1)},${my.toFixed(1)} ${pb.x.toFixed(1)},${pb.y.toFixed(1)}`
}

function portalRingColor(lm: EnrichedMapLandmark): string {
  if (lm.portalId && lm.portalId === props.selectedPortalId) return '#38bdf8'
  const tone: PortalMarkerTone = lm.portalInfo?.tone ?? 'unpaired'
  if (tone === 'paired') return '#10b981'
  if (tone === 'warning') return '#f97316'
  if (tone === 'offline') return '#94a3b8'
  return '#f59e0b'
}

function isPortalHighlighted(lm: EnrichedMapLandmark): boolean {
  if (!lm.portalId) return false
  return lm.portalId === props.selectedPortalId || lm.portalId === props.highlightedPortalId
}

function isWormholeHighlighted(lm: EnrichedMapLandmark): boolean {
  return Boolean(lm.pairGroup && lm.pairGroup === activeWormholeGroup.value)
}

const portalLandmarkCount = computed(() =>
  displayedLandmarks.value.filter(lm => lm.category === 'world_portal').length,
)

function portalBadgeLabel(lm: EnrichedMapLandmark): string {
  const info = lm.portalInfo
  if (!info) return ''
  const compact = portalLandmarkCount.value > 4
    && viewport.value.zoom < 1.35
    && lm.portalId !== props.selectedPortalId
    && lm.portalId !== props.highlightedPortalId
    && hoveredLandmark.value?.id !== lm.id
  return compact ? `#${info.portalId}` : info.badgeText
}

function badgeWidth(text: string): number {
  let units = 0
  for (const ch of text) {
    units += ch.charCodeAt(0) > 127 ? 10.5 : 6.2
  }
  return Math.max(26, Math.round(units + 12))
}

function drawCanvas() {
  const canvas = canvasRef.value
  if (!canvas) return
  const width = containerWidth.value
  const height = containerHeight.value
  if (width <= 0 || height <= 0) return

  const dpr = window.devicePixelRatio || 1
  const targetW = Math.round(width * dpr)
  const targetH = Math.round(height * dpr)
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW
    canvas.height = targetH
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)

  const scale = effectiveScale.value
  const drawW = props.mapWidth * scale
  const drawH = props.mapHeight * scale
  const dx = viewport.value.panX
  const dy = viewport.value.panY

  if (loadedImage && imageLoaded.value) {
    ctx.imageSmoothingEnabled = viewport.value.zoom < 1.8
    ctx.drawImage(loadedImage, dx, dy, drawW, drawH)
  }

  if (showGrid.value && props.mapWidth > 0 && props.mapHeight > 0) {
    const step = 50
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)'
    ctx.lineWidth = 1
    ctx.beginPath()
    for (let gx = step; gx < props.mapWidth; gx += step) {
      const px = Math.round(dx + gx * scale) + 0.5
      ctx.moveTo(px, dy)
      ctx.lineTo(px, dy + drawH)
    }
    for (let gz = step; gz < props.mapHeight; gz += step) {
      const py = Math.round(dy + gz * scale) + 0.5
      ctx.moveTo(dx, py)
      ctx.lineTo(dx + drawW, py)
    }
    ctx.stroke()
  }
}

function resetView() {
  const fitted = fitMapToContainer(
    containerWidth.value,
    containerHeight.value,
    props.mapWidth,
    props.mapHeight,
    props.mode === 'pair-pick' ? 14 : 20,
  )
  baseScale.value = fitted.baseScale
  viewport.value = fitted.viewport
  drawCanvas()
}

function focusWorldPoint(x: number, z: number, targetZoom = 2.2) {
  viewport.value = focusViewportOnWorld(
    x,
    z,
    props.mapWidth,
    props.mapHeight,
    containerWidth.value,
    containerHeight.value,
    baseScale.value,
    targetZoom,
    props.flipX,
  )
  drawCanvas()
}

function zoomBy(factor: number, anchorX?: number, anchorY?: number) {
  const ax = anchorX ?? containerWidth.value / 2
  const ay = anchorY ?? containerHeight.value / 2
  viewport.value = zoomViewportAt(viewport.value, viewport.value.zoom * factor, ax, ay)
  drawCanvas()
}

function loadBaseImage(url: string) {
  imageLoaded.value = false
  imageFailed.value = false
  loadedImage = null
  if (!url) {
    drawCanvas()
    return
  }
  const img = new Image()
  img.onload = () => {
    if (url !== props.imageUrl) return
    loadedImage = img
    imageLoaded.value = true
    if (!initializedFit) {
      initializedFit = true
      resetView()
    }
    else {
      drawCanvas()
    }
  }
  img.onerror = () => {
    if (url !== props.imageUrl) return
    imageFailed.value = true
    drawCanvas()
  }
  img.src = url
}

function onPointerDown(event: PointerEvent) {
  if (event.button !== 0) return
  if ((event.target as HTMLElement | null)?.closest('.map-pin-hit')) return
  dragging = true
  dragMoved = false
  dragStartX = event.clientX
  dragStartY = event.clientY
  dragOriginPanX = viewport.value.panX
  dragOriginPanY = viewport.value.panY
  ;(event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId)
}

function onPointerMove(event: PointerEvent) {
  const stage = stageRef.value
  if (stage) {
    const rect = stage.getBoundingClientRect()
    const ox = event.clientX - rect.left
    const oy = event.clientY - rect.top
    cursorCoord.value = screenToWorld(ox, oy, viewport.value, baseScale.value, props.mapWidth, props.mapHeight, props.flipX)
    if (hoveredLandmark.value) {
      tooltipPos.value = {
        left: Math.min(Math.max(12, ox + 16), Math.max(12, rect.width - 248)),
        top: Math.min(Math.max(12, oy - 12), Math.max(12, rect.height - 116)),
      }
    }
  }
  if (!dragging) return
  const dx = event.clientX - dragStartX
  const dy = event.clientY - dragStartY
  if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
    dragMoved = true
  }
  viewport.value = {
    ...viewport.value,
    panX: dragOriginPanX + dx,
    panY: dragOriginPanY + dy,
  }
  drawCanvas()
}

function onPointerUp(event: PointerEvent) {
  if (!dragging) return
  dragging = false
  ;(event.currentTarget as HTMLElement | null)?.releasePointerCapture?.(event.pointerId)
}

function onPointerLeave() {
  cursorCoord.value = null
  hoveredLandmark.value = null
  hoveredWormholeGroup.value = null
}

function onWheel(event: WheelEvent) {
  const stage = stageRef.value
  if (!stage) return
  const rect = stage.getBoundingClientRect()
  const factor = event.deltaY < 0 ? 1.18 : 0.85
  zoomBy(factor, event.clientX - rect.left, event.clientY - rect.top)
}

function onStageClick() {
  if (dragMoved) {
    dragMoved = false
    return
  }
  if (pinnedWormholeGroup.value) {
    pinnedWormholeGroup.value = null
  }
}

function onPinEnter(event: MouseEvent, lm: EnrichedMapLandmark) {
  hoveredLandmark.value = lm
  if (lm.pairGroup) {
    hoveredWormholeGroup.value = lm.pairGroup
  }
  if (lm.portalId) {
    emit('hover-portal', lm.portalId)
  }
  const stage = stageRef.value
  if (stage) {
    const rect = stage.getBoundingClientRect()
    tooltipPos.value = {
      left: Math.min(Math.max(12, event.clientX - rect.left + 16), Math.max(12, rect.width - 248)),
      top: Math.min(Math.max(12, event.clientY - rect.top - 12), Math.max(12, rect.height - 116)),
    }
  }
}

function onPinLeave(lm: EnrichedMapLandmark) {
  if (hoveredLandmark.value?.id === lm.id) {
    hoveredLandmark.value = null
  }
  if (lm.pairGroup && hoveredWormholeGroup.value === lm.pairGroup) {
    hoveredWormholeGroup.value = null
  }
  if (lm.portalId) {
    emit('hover-portal', null)
  }
}

function onPinClick(lm: EnrichedMapLandmark) {
  if (lm.pairGroup) {
    pinnedWormholeGroup.value = pinnedWormholeGroup.value === lm.pairGroup ? null : lm.pairGroup
    return
  }
  if (lm.category === 'world_portal' && lm.portalId) {
    emit('select-portal', lm)
  }
}

function onKeyDown(event: KeyboardEvent) {
  if (event.key === '+' || event.key === '=') {
    event.preventDefault()
    zoomBy(1.25)
  }
  else if (event.key === '-') {
    event.preventDefault()
    zoomBy(0.8)
  }
  else if (event.key === '0') {
    event.preventDefault()
    resetView()
  }
  else if (event.key === 'Escape' && pinnedWormholeGroup.value) {
    pinnedWormholeGroup.value = null
  }
  else if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
    event.preventDefault()
    const step = 48
    const dx = event.key === 'ArrowLeft' ? step : event.key === 'ArrowRight' ? -step : 0
    const dy = event.key === 'ArrowUp' ? step : event.key === 'ArrowDown' ? -step : 0
    viewport.value = { ...viewport.value, panX: viewport.value.panX + dx, panY: viewport.value.panY + dy }
    drawCanvas()
  }
}

async function toggleFullscreen() {
  const stage = stageRef.value
  if (!stage) return
  try {
    if (!document.fullscreenElement) {
      await stage.requestFullscreen?.()
    }
    else {
      await document.exitFullscreen?.()
    }
  }
  catch {
    // 浏览器不允许全屏时静默忽略
  }
}

function syncFullscreenState() {
  isFullscreen.value = Boolean(document.fullscreenElement && document.fullscreenElement === stageRef.value)
}

function applyStageResize(width: number, height: number) {
  if (width <= 0 || height <= 0) return
  const prevW = containerWidth.value
  const prevH = containerHeight.value
  if (initializedFit && Math.abs(width - prevW) < RESIZE_EPSILON && Math.abs(height - prevH) < RESIZE_EPSILON) {
    return
  }
  containerWidth.value = width
  containerHeight.value = height
  if (!initializedFit || viewport.value.zoom === 1) {
    resetView()
    initializedFit = true
  }
  else {
    // 保持视角中心在容器调整大小时不偏离
    viewport.value = {
      ...viewport.value,
      panX: viewport.value.panX + (width - prevW) / 2,
      panY: viewport.value.panY + (height - prevH) / 2,
    }
    drawCanvas()
  }
}

function scheduleStageResize(width: number, height: number) {
  if (width <= 0 || height <= 0) return
  if (
    resizeRafId === null
    && initializedFit
    && Math.abs(width - containerWidth.value) < RESIZE_EPSILON
    && Math.abs(height - containerHeight.value) < RESIZE_EPSILON
  ) {
    return
  }
  pendingResize = { width, height }
  if (typeof requestAnimationFrame === 'function') {
    if (resizeRafId !== null) return
    resizeRafId = requestAnimationFrame(() => {
      resizeRafId = null
      const next = pendingResize
      pendingResize = null
      if (next) {
        applyStageResize(next.width, next.height)
      }
    })
  }
  else {
    const next = pendingResize
    pendingResize = null
    if (next) {
      applyStageResize(next.width, next.height)
    }
  }
}

watch(() => props.imageUrl, (url) => {
  loadBaseImage(url)
}, { immediate: true })

watch(() => [props.mapWidth, props.mapHeight], () => {
  initializedFit = false
  resetView()
})

watch(showGrid, () => drawCanvas())

onMounted(() => {
  const stage = stageRef.value
  if (stage) {
    // 与 ResizeObserver contentRect 同口径（content-box），避免 border 引起的挂载首帧 2px 跳变
    const width = stage.clientWidth
    const height = stage.clientHeight
    if (width > 0 && height > 0) {
      containerWidth.value = width
      containerHeight.value = height
      resetView()
      initializedFit = true
    }
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0]
        if (!entry) return
        const { width: nextWidth, height: nextHeight } = entry.contentRect
        scheduleStageResize(nextWidth, nextHeight)
      })
      resizeObserver.observe(stage)
    }
  }
  document.addEventListener('fullscreenchange', syncFullscreenState)
})

onBeforeUnmount(() => {
  if (resizeRafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(resizeRafId)
  }
  resizeRafId = null
  pendingResize = null
  resizeObserver?.disconnect()
  document.removeEventListener('fullscreenchange', syncFullscreenState)
})

defineExpose({
  resetView,
  focusWorldPoint,
  zoomBy,
})
</script>

<template>
  <div
    ref="stageRef"
    tabindex="0"
    role="region"
    :aria-label="`${worldName || '世界'}交互地图`"
    class="interactive-world-map relative w-full overflow-hidden rounded-lg border border-border select-none outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
    :class="[heightClass, worldKind === 'caves' ? 'map-stage-caves' : 'map-stage-surface']"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointerleave="onPointerLeave"
    @wheel.prevent="onWheel"
    @click="onStageClick"
    @dblclick="resetView"
    @keydown="onKeyDown"
  >
    <!-- 底层高清 Canvas 地形底图（绝对定位脱离文档流，避免画布尺寸微调反推 flex 容器高度震荡） -->
    <canvas
      ref="canvasRef"
      class="absolute inset-0 block size-full cursor-grab active:cursor-grabbing"
    />

    <!-- 柔和边缘暗角（让方形底图边缘自然融入宽屏暗雾背景） -->
    <div class="pointer-events-none absolute inset-0 map-stage-vignette" />

    <!-- 上层锐利矢量 SVG 覆盖层：虫洞连线 + DST 手绘图标 + 世界入口徽标 -->
    <svg
      class="pointer-events-none absolute inset-0 size-full overflow-visible"
      :viewBox="`0 0 ${containerWidth} ${containerHeight}`"
    >
      <!-- 虫洞互通动态弧线 -->
      <g v-for="link in activeWormholeLinks" :key="`wh-${link.pairGroup}`">
        <path
          :d="wormholeArcPath(link.a, link.b)"
          fill="none"
          stroke="rgba(253, 224, 71, 0.34)"
          stroke-width="7"
          stroke-linecap="round"
        />
        <path
          class="wormhole-arc"
          :d="wormholeArcPath(link.a, link.b)"
          fill="none"
          stroke="#fde047"
          stroke-width="2.6"
          stroke-linecap="round"
        />
      </g>

      <!-- 地标与世界入口节点 -->
      <g
        v-for="lm in orderedLandmarks"
        :key="lm.id"
        class="map-pin-hit pointer-events-auto cursor-pointer"
        :class="{
          'is-active': isPortalHighlighted(lm) || isWormholeHighlighted(lm),
          'opacity-55': mode === 'pair-pick' && lm.category !== 'world_portal',
        }"
        :transform="`translate(${markerScreenPos(lm).x.toFixed(1)}, ${markerScreenPos(lm).y.toFixed(1)}) scale(${(
          (lm.tier === 'dense' ? 0.72 : lm.category === 'world_portal' ? 1.08 : 0.94)
          * pinScaleFactor
          * (isPortalHighlighted(lm) || isWormholeHighlighted(lm) ? 1.2 : 1)
        ).toFixed(3)})`"
        @mouseenter="onPinEnter($event, lm)"
        @mouseleave="onPinLeave(lm)"
        @click.stop="onPinClick(lm)"
      >
        <!-- 扩大点击热区 -->
        <circle cx="0" cy="0" r="14" fill="transparent" />

        <!-- 高亮脉动波纹环 -->
        <circle
          v-if="isPortalHighlighted(lm)"
          class="portal-pulse-ring"
          cx="0"
          cy="0"
          r="16"
          fill="none"
          :stroke="portalRingColor(lm)"
          stroke-width="2.4"
        />
        <circle
          v-else-if="isWormholeHighlighted(lm)"
          class="portal-pulse-ring"
          cx="0"
          cy="0"
          r="15"
          fill="none"
          stroke="#fde047"
          stroke-width="2.4"
        />

        <!-- 世界入口外圆状态环 -->
        <circle
          v-if="lm.category === 'world_portal'"
          cx="0"
          cy="0"
          r="14.5"
          :fill="lm.portalId === selectedPortalId ? 'rgba(14, 165, 233, 0.25)' : 'rgba(12, 18, 28, 0.45)'"
          :stroke="portalRingColor(lm)"
          :stroke-width="lm.portalId === selectedPortalId ? 2.8 : 2"
        />

        <!-- DST 墨线手绘风矢量图标 -->
        <DstMapIcon :icon-key="lm.key" :prefab="lm.prefab" :standalone="false" />

        <!-- 世界入口底部指向胶囊徽标 -->
        <g v-if="lm.category === 'world_portal' && lm.portalInfo" transform="translate(0, 20)">
          <rect
            :x="-badgeWidth(portalBadgeLabel(lm)) / 2"
            y="-8"
            :width="badgeWidth(portalBadgeLabel(lm))"
            height="16"
            rx="8"
            :fill="lm.portalId === selectedPortalId ? '#0284c7' : 'rgba(14, 18, 24, 0.9)'"
            :stroke="portalRingColor(lm)"
            stroke-width="1.2"
          />
          <text
            x="0"
            y="3.5"
            text-anchor="middle"
            fill="#f8fafc"
            class="portal-badge-text"
          >
            {{ portalBadgeLabel(lm) }}
          </text>
        </g>
      </g>
    </svg>

    <!-- 左上角快捷工具条（Naive UI 按钮） -->
    <div class="absolute top-3 left-3 z-10 flex flex-wrap items-center gap-1.5" @click.stop>
      <NButton size="tiny" secondary class="map-hud-btn" aria-label="放大地图" title="放大 (+)" @click="zoomBy(1.25)">
        <template #icon><FaIcon name="i-lucide:plus" /></template>
      </NButton>
      <NButton size="tiny" secondary class="map-hud-btn" aria-label="缩小地图" title="缩小 (-)" @click="zoomBy(0.8)">
        <template #icon><FaIcon name="i-lucide:minus" /></template>
      </NButton>
      <NButton size="tiny" secondary class="map-hud-btn" title="重置视角 (0)" @click="resetView">
        复位
      </NButton>
      <template v-if="mode === 'explore'">
        <NButton
          size="tiny"
          :type="showGrid ? 'primary' : 'default'"
          secondary
          class="map-hud-btn"
          @click="showGrid = !showGrid"
        >
          网格
        </NButton>
        <NButton
          v-if="hasDenseLandmarks && !legacyMode"
          size="tiny"
          :type="denseVisible ? 'primary' : 'default'"
          secondary
          class="map-hud-btn"
          @click="emit('toggle-dense')"
        >
          密集资源: {{ denseVisible ? '开' : '关' }}
        </NButton>
        <NButton
          size="tiny"
          secondary
          class="map-hud-btn"
          :aria-label="isFullscreen ? '退出全屏' : '全屏查看'"
          :title="isFullscreen ? '退出全屏' : '全屏查看'"
          @click="toggleFullscreen"
        >
          <template #icon><FaIcon :name="isFullscreen ? 'i-lucide:minimize-2' : 'i-lucide:maximize-2'" /></template>
        </NButton>
      </template>
    </div>

    <!-- 右上角缩放比例与虫洞激活提示 -->
    <div class="pointer-events-none absolute top-3 right-3 z-10 flex items-center gap-2">
      <span v-if="activeWormholeGroup" class="map-hud-pill rounded-md px-2 py-0.5 text-xs text-amber-200">
        虫洞互通已高亮
      </span>
      <span class="map-hud-pill rounded-md px-2 py-0.5 font-mono text-xs tabular-nums">
        {{ zoomPercent }}%
      </span>
    </div>

    <!-- 左下角实时世界坐标 -->
    <div
      v-if="mode === 'explore'"
      class="pointer-events-none absolute bottom-3 left-3 z-10 map-hud-pill rounded-md px-2.5 py-1 font-mono text-xs tabular-nums"
    >
      <template v-if="cursorCoord">
        X: {{ cursorCoord.x }}, Z: {{ cursorCoord.z }}
      </template>
      <template v-else>
        {{ mapWidth }} × {{ mapHeight }} 格
      </template>
    </div>

    <!-- 图片加载失败兜底 -->
    <div
      v-if="imageFailed"
      class="absolute inset-0 z-10 flex items-center justify-center bg-black/50 text-xs text-white/80"
    >
      地形底图加载失败，请刷新状态或重新生成
    </div>

    <!-- 鼠标悬浮详情气泡（贴近 DST 羊皮纸暗金边框） -->
    <div
      v-if="hoveredLandmark"
      class="pointer-events-none absolute z-20 dst-map-tooltip max-w-[240px] rounded-lg px-3 py-2 text-xs"
      :style="{ left: `${tooltipPos.left}px`, top: `${tooltipPos.top}px` }"
    >
      <div class="flex items-center gap-2">
        <DstMapIcon :icon-key="hoveredLandmark.key" :prefab="hoveredLandmark.prefab" :size="22" />
        <div class="min-w-0">
          <div class="truncate font-semibold text-sm leading-tight">
            {{ hoveredLandmark.portalId ? `${worldName ? `${worldName} ` : ''}#${hoveredLandmark.portalId}` : hoveredLandmark.label }}
          </div>
          <div class="text-[11px] opacity-75">
            {{ hoveredLandmark.portalId ? `${hoveredLandmark.label} · ` : '' }}({{ hoveredLandmark.x }}, {{ hoveredLandmark.z }})
          </div>
        </div>
      </div>
      <div
        v-if="hoveredLandmark.portalInfo"
        class="mt-1.5 border-t border-white/10 pt-1.5 text-[11px]"
        :class="hoveredLandmark.portalInfo.tone === 'paired' ? 'text-emerald-300' : 'text-amber-300'"
      >
        <div>{{ hoveredLandmark.portalInfo.state }}{{ hoveredLandmark.portalInfo.peerWorldName ? ` · ${hoveredLandmark.portalInfo.peerWorldName} #${hoveredLandmark.portalInfo.peerPortalId ?? '?'}` : '' }}</div>
        <div class="mt-0.5 opacity-75">
          {{ mode === 'pair-pick' ? '点击选中此入口' : '点击前往入口配对' }}
        </div>
      </div>
      <div
        v-else-if="hoveredLandmark.pairGroup"
        class="mt-1.5 border-t border-white/10 pt-1.5 text-[11px] text-amber-200"
      >
        已连线高亮另一端虫洞（点击锁定）
      </div>
    </div>
  </div>
</template>

<style scoped>
.map-stage-surface {
  background: radial-gradient(circle at 50% 48%, #15355a 0%, #0f2744 50%, #0a1b30 82%, #071323 100%);
}

.map-stage-caves {
  background: radial-gradient(circle at 50% 48%, #221d1a 0%, #171412 52%, #0f0d0c 84%, #090807 100%);
}

.map-stage-vignette {
  background: radial-gradient(ellipse at center, transparent 60%, rgba(4, 10, 20, 0.5) 100%);
}

.map-hud-pill {
  background: rgba(15, 20, 28, 0.8);
  border: 1px solid rgba(255, 255, 255, 0.14);
  color: #eef2f6;
  backdrop-filter: blur(6px);
}

.map-hud-btn {
  backdrop-filter: blur(6px);
}

.dst-map-tooltip {
  background: rgba(24, 20, 17, 0.94);
  border: 1px solid rgba(214, 180, 114, 0.45);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.5);
  color: #f4ebd8;
  backdrop-filter: blur(8px);
}

.map-pin-hit {
  transition: filter 140ms ease;
}

.portal-badge-text {
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
}

.map-pin-hit:hover,
.map-pin-hit.is-active {
  filter: drop-shadow(0 0 8px rgba(255, 226, 138, 0.85));
}

@keyframes portalPulse {
  0% {
    transform: scale(0.95);
    opacity: 0.9;
  }
  70% {
    transform: scale(1.65);
    opacity: 0;
  }
  100% {
    transform: scale(1.65);
    opacity: 0;
  }
}

.portal-pulse-ring {
  transform-box: fill-box;
  transform-origin: center;
  animation: portalPulse 1.8s ease-out infinite;
}

@keyframes dashFlow {
  to {
    stroke-dashoffset: -28;
  }
}

.wormhole-arc {
  stroke-dasharray: 8 6;
  animation: dashFlow 1.2s linear infinite;
}

.interactive-world-map:fullscreen {
  height: 100% !important;
  min-height: 100% !important;
  border: 0;
  border-radius: 0;
}
</style>
