<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useAiAssistant } from '@/composables/useAiAssistant'
import AiBrandIcon from './AiBrandIcon.vue'
import AiChatPanel from './AiChatPanel.vue'
import { useFloatingEdgeSnap } from './useFloatingEdgeSnap'

defineOptions({
  name: 'AiFloatingWidget',
})

const props = withDefaults(defineProps<{
  variant?: 'web' | 'desktop'
}>(), {
  variant: 'web',
})

// 移出后 260ms 确认离开并丝滑收拢，既防微抖又不僵硬滞留
const IDLE_COLLAPSE_DELAY_MS = 260
const SPLASH_DURATION_MS = 480
const GLARE_DELAY_MS = 110
const GLARE_DURATION_MS = 1050
const GLARE_COOLDOWN_MS = 1200

const { auth: hasPermission } = useAppAuth()
const appAccountStore = useAppAccountStore()
const route = useRoute()
const assistant = useAiAssistant()
const triggerRef = ref<HTMLElement | null>(null)

const isHovered = ref(false)
const isFocused = ref(false)
const isIdle = ref(true)
const splashActive = ref(false)
const glareActive = ref(false)

let idleTimer: ReturnType<typeof setTimeout> | null = null
let splashTimer: ReturnType<typeof setTimeout> | null = null
let glareDelayTimer: ReturnType<typeof setTimeout> | null = null
let glareTimer: ReturnType<typeof setTimeout> | null = null
let lastGlareAt = 0
let lastPointerDownAt = 0
let lastPointerPos: { x: number, y: number } | null = null

const visible = computed(() => appAccountStore.isLogin && hasPermission('ai:diagnose'))

const floatingSnap = useFloatingEdgeSnap({
  targetRef: triggerRef,
  storageKey: () => `bsp_ai_floating_widget_pos_${props.variant}`,
  defaultBottomOffset: 96,
  minTop: 16,
  minBottom: 16,
  mergeZonePx: 40,
})

const isExpanded = computed(() =>
  floatingSnap.isDragging.value
  || isHovered.value
  || isFocused.value
  || !isIdle.value,
)

/**
 * 稳定停靠态采用 right:0 / left:0 锚定（悬停展开零抖动）；
 * 拖拽与弹簧滑行期走纯 GPU translate3d，0 布局重排。
 */
const triggerStyle = computed(() => {
  const mergeStr = floatingSnap.mergeProgress.value.toFixed(3)
  if (floatingSnap.isDockedStable.value) {
    return floatingSnap.edge.value === 'right'
      ? {
          '--ai-merge': mergeStr,
          'top': `${floatingSnap.y.value}px`,
          'right': '0px',
          'left': 'auto',
          'transform': 'none',
        }
      : {
          '--ai-merge': mergeStr,
          'top': `${floatingSnap.y.value}px`,
          'left': '0px',
          'right': 'auto',
          'transform': 'none',
        }
  }
  return {
    '--ai-merge': mergeStr,
    'top': '0px',
    'left': '0px',
    'right': 'auto',
    'transform': `translate3d(${floatingSnap.x.value.toFixed(2)}px, ${floatingSnap.y.value.toFixed(2)}px, 0)`,
  }
})

const splashStyle = computed(() => ({
  top: `${Math.max(8, floatingSnap.y.value - 10)}px`,
}))

function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

function scheduleIdleCollapse(delay = IDLE_COLLAPSE_DELAY_MS) {
  clearIdleTimer()
  idleTimer = setTimeout(() => {
    if (floatingSnap.isDragging.value || isHovered.value || isFocused.value) return
    isIdle.value = true
    idleTimer = null
  }, delay)
}

function cancelPendingGlare() {
  if (glareDelayTimer) {
    clearTimeout(glareDelayTimer)
    glareDelayTimer = null
  }
}

function playGlareSweep() {
  const now = Date.now()
  if (now - lastGlareAt < GLARE_COOLDOWN_MS) return
  cancelPendingGlare()
  // 等胶囊展开过半后再从左至右缓缓掠过，避免在窄缩态闪一下显得像卡顿
  glareDelayTimer = setTimeout(() => {
    glareDelayTimer = null
    if (!isHovered.value || floatingSnap.isDragging.value) return
    lastGlareAt = Date.now()
    if (glareTimer) clearTimeout(glareTimer)
    glareActive.value = false
    void nextTick(() => {
      glareActive.value = true
      glareTimer = setTimeout(() => {
        glareActive.value = false
        glareTimer = null
      }, GLARE_DURATION_MS)
    })
  }, GLARE_DELAY_MS)
}

function triggerLandingFeedback() {
  if (splashTimer) clearTimeout(splashTimer)
  splashActive.value = false
  void nextTick(() => {
    splashActive.value = true
    splashTimer = setTimeout(() => {
      splashActive.value = false
      splashTimer = null
    }, SPLASH_DURATION_MS)
  })
}

function isPointerCurrentlyOverTrigger(): boolean {
  const el = triggerRef.value
  if (!el) return false
  if (lastPointerPos) {
    const rect = el.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      return lastPointerPos.x >= rect.left
        && lastPointerPos.x <= rect.right
        && lastPointerPos.y >= rect.top
        && lastPointerPos.y <= rect.bottom
    }
  }
  try {
    return el.matches(':hover')
  }
  catch {
    return false
  }
}

function handleWindowPointerTrack(event: PointerEvent) {
  lastPointerPos = { x: event.clientX, y: event.clientY }
}

function handleMouseEnter() {
  if (floatingSnap.isDragging.value || floatingSnap.isSnapping.value) return
  clearIdleTimer()
  isHovered.value = true
  isIdle.value = false
  playGlareSweep()
}

function handleMouseLeave() {
  isHovered.value = false
  cancelPendingGlare()
  if (!floatingSnap.isDragging.value && !isFocused.value) {
    scheduleIdleCollapse()
  }
}

function handleFocus(event: FocusEvent) {
  // 仅响应键盘聚焦（Tab 等），忽略鼠标按下/拖拽触发的默认按钮 focus，避免松手后卡在展开态
  const el = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  const isKeyboardFocus = Date.now() - lastPointerDownAt > 250
    && (!el || typeof el.matches !== 'function' || el.matches(':focus-visible'))
  if (!isKeyboardFocus) return
  clearIdleTimer()
  isFocused.value = true
  isIdle.value = false
}

function handleBlur() {
  isFocused.value = false
  if (!floatingSnap.isDragging.value && !isHovered.value) {
    scheduleIdleCollapse()
  }
}

function handleTriggerPointerDown(event: PointerEvent) {
  lastPointerDownAt = Date.now()
  lastPointerPos = { x: event.clientX, y: event.clientY }
  isFocused.value = false
  clearIdleTimer()
  cancelPendingGlare()
  floatingSnap.handlePointerDown(event)
}

function handleTriggerClick() {
  if (floatingSnap.shouldSuppressClick()) return
  assistant.toggleAiDiagnose()
}

function syncFromRoute() {
  const paramId = typeof route.params.instanceId === 'string' ? route.params.instanceId : ''
  const queryId = typeof route.query.instanceId === 'string' ? route.query.instanceId : ''
  const resolved = paramId.trim() || queryId.trim()
  if (resolved) {
    assistant.syncRouteInstanceId(resolved)
  }
}

function handleWindowKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && assistant.open.value) {
    assistant.closeAiDiagnose()
  }
}

watch(() => [route.params.instanceId, route.query.instanceId], syncFromRoute, { immediate: true })

watch(() => floatingSnap.isDragging.value, (dragging, prev) => {
  if (dragging) {
    clearIdleTimer()
    // 拖拽脱离时重置悬停与焦点残留，防止松手飞向边缘后错过 mouseleave/blur
    isHovered.value = false
    isFocused.value = false
    isIdle.value = false
  }
  else if (prev) {
    isFocused.value = false
    triggerRef.value?.blur()
    if (!isPointerCurrentlyOverTrigger()) {
      isHovered.value = false
      scheduleIdleCollapse(520)
    }
  }
})

watch(() => floatingSnap.snapPulseSeq.value, (seq) => {
  if (seq > 0) {
    triggerLandingFeedback()
    isFocused.value = false
    if (!isPointerCurrentlyOverTrigger()) {
      isHovered.value = false
      scheduleIdleCollapse(380)
    }
  }
})

watch(() => [visible.value, assistant.open.value], ([isVisible, isOpen]) => {
  if (isVisible && !isOpen) {
    isHovered.value = false
    isFocused.value = false
    void nextTick(() => floatingSnap.syncDockedPosition())
    scheduleIdleCollapse()
  }
})

onMounted(() => {
  window.addEventListener('keydown', handleWindowKeydown)
  window.addEventListener('pointerup', handleWindowPointerTrack, true)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleWindowKeydown)
  window.removeEventListener('pointerup', handleWindowPointerTrack, true)
  clearIdleTimer()
  cancelPendingGlare()
  if (splashTimer) clearTimeout(splashTimer)
  if (glareTimer) clearTimeout(glareTimer)
})
</script>

<template>
  <Teleport to="body">
    <div v-if="visible">
      <!-- 贴边柔光扩散（落位瞬间沿边缘轻润闪现） -->
      <div
        v-show="!assistant.open.value"
        aria-hidden="true"
        :style="splashStyle"
        class="ai-island-splash pointer-events-none fixed z-1034"
        :class="[
          floatingSnap.edge.value === 'left' ? 'left-0' : 'right-0',
          props.variant === 'desktop' ? 'ai-island-splash--desktop' : 'ai-island-splash--web',
          { 'ai-island-splash--active': splashActive },
        ]"
      />

      <!-- 灵动岛内凹融边悬浮按钮（纯 GPU 物理弹簧 + 距离连续融边 + 零死区网格展开） -->
      <button
        ref="triggerRef"
        v-show="!assistant.open.value"
        type="button"
        aria-label="打开 AI 日志诊断"
        title="点击打开 AI 诊断，拖拽可移动并靠边吸附（聚焦时可用方向键微调）"
        :data-dock-edge="floatingSnap.edge.value"
        :data-dragging="floatingSnap.isDragging.value ? 'true' : 'false'"
        :data-idle="isExpanded ? 'false' : 'true'"
        :data-merge="floatingSnap.mergeProgress.value.toFixed(2)"
        :style="triggerStyle"
        class="ai-island-trigger fixed z-1035 inline-flex items-center border-0 p-0 text-xs font-medium"
        :class="[
          props.variant === 'desktop' ? 'ai-island-trigger--desktop' : 'ai-island-trigger--web',
          floatingSnap.visualEdge.value === 'left' ? 'ai-island-trigger--left' : 'ai-island-trigger--right',
          {
            'ai-island-trigger--dragging': floatingSnap.isDragging.value,
            'ai-island-trigger--expanded': isExpanded,
            'ai-island-trigger--glare': glareActive,
          },
        ]"
        @mouseenter="handleMouseEnter"
        @mouseleave="handleMouseLeave"
        @focus="handleFocus"
        @blur="handleBlur"
        @pointerdown="handleTriggerPointerDown"
        @lostpointercapture="floatingSnap.handleLostPointerCapture"
        @keydown="floatingSnap.handleKeydown"
        @dragstart.prevent
        @click="handleTriggerClick"
      >
        <span class="ai-island-shell">
          <!-- 上下内凹平滑圆弧（按左/右贴边方向精确绘制，随 --ai-merge 从边缘交点连续生长融合） -->
          <svg class="ai-island-fillet ai-island-fillet--top" viewBox="0 0 12 12" aria-hidden="true">
            <path
              :d="floatingSnap.visualEdge.value === 'left'
                ? 'M0 0 L0 12 L12 12 A12 12 0 0 1 0 0 Z'
                : 'M12 0 L12 12 L0 12 A12 12 0 0 0 12 0 Z'"
              fill="var(--ai-island-bg)"
            />
          </svg>
          <svg class="ai-island-fillet ai-island-fillet--bottom" viewBox="0 0 12 12" aria-hidden="true">
            <path
              :d="floatingSnap.visualEdge.value === 'left'
                ? 'M0 12 L0 0 L12 0 A12 12 0 0 0 0 12 Z'
                : 'M12 12 L12 0 L0 0 A12 12 0 0 1 12 12 Z'"
              fill="var(--ai-island-bg)"
            />
          </svg>

          <!-- 丝绸镜面斜掠光层（独立一次性 keyframes，永不中途闪断） -->
          <span class="ai-island-glare" aria-hidden="true" />

          <!-- 内容层：泡泡鲨鱼品牌标志 + 零死区 0fr→1fr 展开文字 -->
          <span class="ai-island-content">
            <AiBrandIcon class="ai-island-icon size-7 shrink-0" />
            <span class="ai-island-label-grid">
              <span class="ai-island-label-inner">
                <span class="ai-island-shiny-text whitespace-nowrap">AI 诊断</span>
              </span>
            </span>
          </span>
        </span>
      </button>

      <div class="sr-only" aria-live="polite">
        {{ floatingSnap.liveAnnouncement.value }}
      </div>

      <!-- 非模态侧边对话面板（不锁主界面交互，可边看控制台/Mod 边排查） -->
      <Transition name="ai-drawer-slide">
        <aside
          v-if="assistant.open.value"
          class="fixed z-1040 overflow-hidden rounded-xl border shadow-2xl"
          :class="[
            props.variant === 'desktop'
              ? 'bottom-4 right-4 top-14 border-[#362E26] bg-[#181512]'
              : 'bottom-4 right-4 top-4 border-border bg-background',
            assistant.expanded.value
              ? 'w-[min(680px,calc(100vw-2rem))]'
              : 'w-[min(440px,calc(100vw-2rem))]',
          ]"
        >
          <AiChatPanel
            :variant="props.variant"
            @close="assistant.closeAiDiagnose()"
            @toggle-expand="assistant.expanded.value = !assistant.expanded.value"
          />
        </aside>
      </Transition>
    </div>
  </Teleport>
</template>

<style scoped>
/* ── 四模式语义主题变量（Desktop 暖炭黑 / Web 浅色 & 深色曜石黑） ── */
.ai-island-trigger--desktop {
  --ai-island-bg: #0b0a09;
  --ai-island-icon: #faf4ec;
  --ai-island-rim: rgba(255, 240, 220, 0.1);
  --ai-island-drag-ring: rgba(245, 179, 107, 0.34);
  --ai-island-drag-glow: rgba(232, 146, 58, 0.22);
  --ai-island-text-base: #d4c8ba;
  --ai-island-text-peak: #fffaf2;
}

.ai-island-trigger--web {
  --ai-island-bg: #141417;
  --ai-island-icon: #ffffff;
  --ai-island-rim: rgba(255, 255, 255, 0.12);
  --ai-island-drag-ring: rgba(255, 255, 255, 0.28);
  --ai-island-drag-glow: rgba(24, 24, 27, 0.34);
  --ai-island-text-base: #cfd3db;
  --ai-island-text-peak: #ffffff;
}

:global(.dark) .ai-island-trigger--web {
  --ai-island-bg: #08080a;
  --ai-island-icon: #ffffff;
  --ai-island-rim: rgba(255, 255, 255, 0.14);
  --ai-island-drag-ring: rgba(255, 255, 255, 0.32);
  --ai-island-drag-glow: rgba(255, 255, 255, 0.14);
  --ai-island-text-base: #c0c4ce;
  --ai-island-text-peak: #ffffff;
}

/* 外层定位壳：零 transition，位置完全由 60/120fps rAF 物理弹簧驱动 */
.ai-island-trigger {
  --ai-merge: 1;
  background: transparent;
  cursor: grab;
  touch-action: none;
  -webkit-user-select: none;
  user-select: none;
  will-change: transform;
}

.ai-island-trigger--dragging {
  cursor: grabbing;
}

.ai-island-trigger:focus-visible .ai-island-shell {
  outline: 2px solid var(--ai-island-icon);
  outline-offset: 2px;
}

/* 内层岛体：几何与圆角随 --ai-merge (0..1) 连续形变，无断层 */
.ai-island-shell {
  position: relative;
  display: inline-flex;
  align-items: center;
  height: calc(38px + 6px * var(--ai-merge));
  padding: 0 11px;
  background: var(--ai-island-bg);
  color: var(--ai-island-icon);
  transform: scale(1);
  transition:
    padding 0.34s cubic-bezier(0.32, 0.72, 0, 1),
    transform 0.22s cubic-bezier(0.22, 1, 0.36, 1),
    box-shadow 0.28s cubic-bezier(0.22, 1, 0.36, 1);
}

/* 右侧面向边缘时的连续圆角（0=完整19px胶囊 → 1=左16px右0px融边） */
.ai-island-trigger--right .ai-island-shell {
  border-top-left-radius: calc(19px - 3px * var(--ai-merge));
  border-bottom-left-radius: calc(19px - 3px * var(--ai-merge));
  border-top-right-radius: calc(19px * (1 - var(--ai-merge)));
  border-bottom-right-radius: calc(19px * (1 - var(--ai-merge)));
  padding: 0 8px 0 10px;
  box-shadow:
    -6px 2px 20px rgba(0, 0, 0, 0.44),
    inset 1px 0 0 var(--ai-island-rim);
}

/* 左侧面向边缘时的连续圆角 */
.ai-island-trigger--left .ai-island-shell {
  border-top-right-radius: calc(19px - 3px * var(--ai-merge));
  border-bottom-right-radius: calc(19px - 3px * var(--ai-merge));
  border-top-left-radius: calc(19px * (1 - var(--ai-merge)));
  border-bottom-left-radius: calc(19px * (1 - var(--ai-merge)));
  padding: 0 10px 0 8px;
  box-shadow:
    6px 2px 20px rgba(0, 0, 0, 0.44),
    inset -1px 0 0 var(--ai-island-rim);
}

/* 悬停 / 聚焦展开内边距 */
.ai-island-trigger--expanded:not(.ai-island-trigger--dragging) .ai-island-shell {
  padding-left: 11px;
  padding-right: 12px;
}

/* 拖拽浮空态 */
.ai-island-trigger--dragging .ai-island-shell {
  padding-left: 11px;
  padding-right: 13px;
  transform: scale(1.035);
  box-shadow:
    0 18px 36px rgba(0, 0, 0, 0.62),
    0 0 0 1px var(--ai-island-drag-ring),
    0 0 22px var(--ai-island-drag-glow);
}

/* ── 上下内凹平滑圆弧（随 --ai-merge 沿贴边角连续生长，零延迟跳变） ── */
.ai-island-fillet {
  position: absolute;
  width: 12px;
  height: 12px;
  pointer-events: none;
  opacity: var(--ai-merge);
}

.ai-island-trigger--right .ai-island-fillet--top {
  right: 0;
  top: -12px;
  transform-origin: 100% 100%;
  transform: scale(calc(0.25 + 0.75 * var(--ai-merge)), calc(0.15 + 0.85 * var(--ai-merge)));
}

.ai-island-trigger--right .ai-island-fillet--bottom {
  right: 0;
  bottom: -12px;
  transform-origin: 100% 0%;
  transform: scale(calc(0.25 + 0.75 * var(--ai-merge)), calc(0.15 + 0.85 * var(--ai-merge)));
}

.ai-island-trigger--left .ai-island-fillet--top {
  left: 0;
  top: -12px;
  transform-origin: 0% 100%;
  transform: scale(calc(0.25 + 0.75 * var(--ai-merge)), calc(0.15 + 0.85 * var(--ai-merge)));
}

.ai-island-trigger--left .ai-island-fillet--bottom {
  left: 0;
  bottom: -12px;
  transform-origin: 0% 0%;
  transform: scale(calc(0.25 + 0.75 * var(--ai-merge)), calc(0.15 + 0.85 * var(--ai-merge)));
}

/* ── 丝绸镜面斜掠光（舒缓匀速滑过，避免起步弹射导致像闪一下） ── */
.ai-island-glare {
  position: absolute;
  inset: 0;
  border-radius: inherit;
  overflow: hidden;
  pointer-events: none;
}

.ai-island-glare::after {
  content: '';
  position: absolute;
  top: -15%;
  bottom: -15%;
  left: 0;
  width: 68%;
  opacity: 0;
  background: linear-gradient(
    90deg,
    transparent 0%,
    rgba(255, 250, 242, 0.04) 28%,
    rgba(255, 250, 242, 0.13) 50%,
    rgba(255, 250, 242, 0.04) 72%,
    transparent 100%
  );
  transform: translate3d(-150%, 0, 0) skewX(-22deg);
}

.ai-island-trigger--glare .ai-island-glare::after {
  animation: aiGlareSweep 1.05s cubic-bezier(0.37, 0, 0.63, 1) forwards;
}

/* ── 内容层 + 零死区 grid-template-columns 展开收拢 ── */
.ai-island-content {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
}

.ai-island-icon {
  color: var(--ai-island-icon);
  transition: transform 0.34s cubic-bezier(0.32, 0.72, 0, 1);
}

.ai-island-trigger--expanded .ai-island-icon,
.ai-island-trigger--dragging .ai-island-icon {
  transform: scale(1.06) translateY(-0.5px);
}

/* 收拢时：文字先柔和淡出（130ms），网格再丝滑收合（300ms） */
.ai-island-label-grid {
  display: grid;
  grid-template-columns: 0fr;
  transition: grid-template-columns 0.3s cubic-bezier(0.32, 0.72, 0, 1) 0.035s;
}

/* 展开时：网格立即敏捷舒展（340ms），无 0px 死区 */
.ai-island-trigger--expanded .ai-island-label-grid,
.ai-island-trigger--dragging .ai-island-label-grid {
  grid-template-columns: 1fr;
  transition: grid-template-columns 0.34s cubic-bezier(0.32, 0.72, 0, 1) 0s;
}

.ai-island-label-inner {
  min-width: 0;
  overflow: hidden;
  display: inline-flex;
  align-items: center;
  opacity: 0;
  transform: translateX(-4px);
  filter: blur(1.5px);
  transition:
    opacity 0.13s ease-out 0s,
    transform 0.18s ease-out 0s,
    filter 0.13s ease-out 0s;
}

.ai-island-trigger--expanded .ai-island-label-inner,
.ai-island-trigger--dragging .ai-island-label-inner {
  opacity: 1;
  transform: translateX(0);
  filter: blur(0);
  transition:
    opacity 0.24s cubic-bezier(0.22, 1, 0.36, 1) 0.045s,
    transform 0.28s cubic-bezier(0.32, 0.72, 0, 1) 0.03s,
    filter 0.22s ease-out 0.045s;
}

.ai-island-shiny-text {
  padding-left: 6px;
  background-image: linear-gradient(
    115deg,
    var(--ai-island-text-base) 0%,
    var(--ai-island-text-base) 38%,
    var(--ai-island-text-peak) 50%,
    var(--ai-island-text-base) 62%,
    var(--ai-island-text-base) 100%
  );
  background-size: 240% 100%;
  background-position: 180% 0;
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  animation: aiShinySweep 4.2s ease-in-out infinite;
}

/* ── 撞边柔和光晕（克制短呼吸） ── */
.ai-island-splash {
  width: 2.5px;
  height: 64px;
  border-radius: 9999px;
  opacity: 0;
}

.ai-island-splash--desktop {
  background: linear-gradient(180deg, transparent, rgba(255, 240, 220, 0.85) 50%, transparent);
  box-shadow: 0 0 12px rgba(232, 146, 58, 0.65);
}

.ai-island-splash--web {
  background: linear-gradient(180deg, transparent, rgba(255, 255, 255, 0.82) 50%, transparent);
  box-shadow: 0 0 10px rgba(148, 163, 184, 0.65);
}

.ai-island-splash--active {
  animation: aiEdgeSplash 0.46s cubic-bezier(0.22, 1, 0.36, 1) forwards;
}

@keyframes aiGlareSweep {
  0% {
    opacity: 0;
    transform: translate3d(-150%, 0, 0) skewX(-22deg);
  }
  15% {
    opacity: 1;
  }
  85% {
    opacity: 1;
  }
  100% {
    opacity: 0;
    transform: translate3d(260%, 0, 0) skewX(-22deg);
  }
}

@keyframes aiShinySweep {
  0% {
    background-position: 180% 0;
  }
  100% {
    background-position: -80% 0;
  }
}

@keyframes aiEdgeSplash {
  0% {
    opacity: 0.78;
    transform: scaleY(0.25);
  }
  42% {
    opacity: 0.65;
    transform: scaleY(1);
  }
  100% {
    opacity: 0;
    transform: scaleY(1.28);
  }
}

@media (prefers-reduced-motion: reduce) {
  .ai-island-shell,
  .ai-island-icon,
  .ai-island-label-grid,
  .ai-island-label-inner {
    transition: none;
  }

  .ai-island-shiny-text,
  .ai-island-splash--active,
  .ai-island-trigger--glare .ai-island-glare::after {
    animation: none;
  }

  .ai-island-shiny-text {
    background: none;
    color: var(--ai-island-text-peak);
  }
}

.ai-drawer-slide-enter-active,
.ai-drawer-slide-leave-active {
  transition: opacity 0.18s ease, transform 0.2s ease;
}

.ai-drawer-slide-enter-from,
.ai-drawer-slide-leave-to {
  opacity: 0;
  transform: translateX(18px);
}
</style>
