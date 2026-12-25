<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import {
  type ChristmasBubbleOrigin,
  type ChristmasDropEvent,
  onChristmasBubbles,
  onChristmasDrop,
  prefersReducedMotion,
  setupChristmasEggRuntime,
} from '@/composables/useChristmasEgg'
import { pickChristmasBlessing } from '../../../shared/christmas-egg'
import {
  type ChristmasBubbleItem,
  type ChristmasDropItem,
  type ChristmasSparkleItem,
  createChristmasBubbles,
  createChristmasDropWave,
  createGiftSparkles,
} from './christmas-svg'

defineOptions({
  name: 'AppChristmasOverlay',
})

const MAX_ACTIVE_DROPS = 90
const SPARKLE_TTL_MS = 680
const BUBBLE_TTL_MS = 1480

const activeDrops = ref<ChristmasDropItem[]>([])
const activeSparkles = ref<ChristmasSparkleItem[]>([])
const activeBubbles = ref<ChristmasBubbleItem[]>([])

let lastBlessingId: string | null = null
let cleanupRuntime: (() => void) | null = null
let unsubscribeDrop: (() => void) | null = null
let unsubscribeBubble: (() => void) | null = null
const activeTimers = new Set<number>()

function scheduleCleanup(delayMs: number, fn: () => void) {
  const timer = window.setTimeout(() => {
    activeTimers.delete(timer)
    fn()
  }, delayMs)
  activeTimers.add(timer)
}

function showBlessingToast(title: string, message: string, isGolden: boolean) {
  if (isGolden) {
    faToast.success(title, {
      description: message,
      duration: 5000,
    })
    return
  }
  faToast(title, {
    description: message,
    duration: 4200,
  })
}

function handleDropEvent(event: ChristmasDropEvent) {
  if (prefersReducedMotion()) {
    const blessing = pickChristmasBlessing({ lastId: lastBlessingId })
    lastBlessingId = blessing.id
    const title = event.source === 'konami'
      ? '🎄 暴风雪秘籍已触发'
      : event.source === 'xmas'
        ? '🎄 xmas 秘籍已触发'
        : event.source === 'logo' || event.source === 'shell'
          ? '🦈 泡泡鲨祝你圣诞快乐'
          : blessing.title
    showBlessingToast(title, blessing.message, blessing.isGolden)
    return
  }

  if (event.source === 'konami') {
    faToast.success('🎄 Konami 秘籍触发 · 圣诞暴风雪来袭！', {
      description: '点中带微光的礼物盒还能拆开祝福哦',
      duration: 3200,
    })
  }
  else if (event.source === 'xmas') {
    faToast('🎄 暗号正确 · 圣诞礼雨已送达', {
      duration: 2600,
    })
  }

  const { batchId, items, maxFinishMs } = createChristmasDropWave(event.intensity)
  const merged = [...activeDrops.value, ...items]
  activeDrops.value = merged.length > MAX_ACTIVE_DROPS
    ? merged.slice(merged.length - MAX_ACTIVE_DROPS)
    : merged

  scheduleCleanup(maxFinishMs + 220, () => {
    activeDrops.value = activeDrops.value.filter(item => item.batchId !== batchId)
  })
}

function handleBubbleEvent(origin: ChristmasBubbleOrigin) {
  if (prefersReducedMotion()) return
  const batch = createChristmasBubbles(origin.x, origin.y)
  const ids = new Set(batch.map(item => item.id))
  activeBubbles.value = [...activeBubbles.value, ...batch]
  scheduleCleanup(BUBBLE_TTL_MS, () => {
    activeBubbles.value = activeBubbles.value.filter(item => !ids.has(item.id))
  })
}

function handleGiftClick(item: ChristmasDropItem, event: MouseEvent) {
  event.stopPropagation()
  activeDrops.value = activeDrops.value.filter(entry => entry.id !== item.id)

  const target = event.currentTarget as HTMLElement | null
  let x = event.clientX
  let y = event.clientY
  if (target && (!x || !y)) {
    const rect = target.getBoundingClientRect()
    x = rect.left + rect.width / 2
    y = rect.top + rect.height / 2
  }

  if (!prefersReducedMotion()) {
    const sparkles = createGiftSparkles(x, y)
    const ids = new Set(sparkles.map(entry => entry.id))
    activeSparkles.value = [...activeSparkles.value, ...sparkles]
    scheduleCleanup(SPARKLE_TTL_MS, () => {
      activeSparkles.value = activeSparkles.value.filter(entry => !ids.has(entry.id))
    })
  }

  const blessing = pickChristmasBlessing({ lastId: lastBlessingId })
  lastBlessingId = blessing.id
  showBlessingToast(blessing.title, blessing.message, blessing.isGolden)
}

function getDropStyle(item: ChristmasDropItem): Record<string, string> {
  return {
    left: `${item.xPercent}%`,
    width: `${item.sizePx}px`,
    height: `${item.sizePx}px`,
    '--xmas-duration': `${item.durationMs}ms`,
    '--xmas-delay': `${item.delayMs}ms`,
    '--xmas-drift': `${item.driftPx}px`,
    '--xmas-rot-start': `${item.startRotateDeg}deg`,
    '--xmas-rot-end': `${item.endRotateDeg}deg`,
  }
}

onMounted(() => {
  unsubscribeDrop = onChristmasDrop(handleDropEvent)
  unsubscribeBubble = onChristmasBubbles(handleBubbleEvent)
  cleanupRuntime = setupChristmasEggRuntime()
})

onBeforeUnmount(() => {
  unsubscribeDrop?.()
  unsubscribeBubble?.()
  cleanupRuntime?.()
  for (const timer of activeTimers) {
    window.clearTimeout(timer)
  }
  activeTimers.clear()
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="activeDrops.length > 0 || activeSparkles.length > 0 || activeBubbles.length > 0"
      class="christmas-overlay"
      aria-live="off"
    >
      <!-- 掉落元素层 -->
      <div
        v-for="item in activeDrops"
        :key="item.id"
        class="christmas-drop"
        :style="getDropStyle(item)"
        :data-kind="item.kind"
      >
        <button
          v-if="item.kind === 'gift' && item.interactive"
          type="button"
          class="christmas-gift-btn"
          :class="{ 'is-golden': item.goldenGlow }"
          aria-label="拆开圣诞礼物盒"
          title="点我拆开圣诞礼物"
          @click="handleGiftClick(item, $event)"
        >
          <svg viewBox="0 0 40 40" class="christmas-svg" aria-hidden="true">
            <rect x="6" y="16" width="28" height="20" rx="3" :fill="item.variant === 2 ? '#D99B26' : item.variant === 1 ? '#2F8F5B' : '#C93838'" stroke="#1C1410" stroke-width="1.4" />
            <rect x="4" y="11" width="32" height="7" rx="2" :fill="item.variant === 2 ? '#F5C453' : item.variant === 1 ? '#3EA86D' : '#DE4848'" stroke="#1C1410" stroke-width="1.4" />
            <rect x="17.5" y="11" width="5" height="25" :fill="item.variant === 1 ? '#FFF4DE' : '#F6C85F'" />
            <path d="M20 11 C15 4, 8 7, 13 11 Z M20 11 C25 4, 32 7, 27 11 Z" :fill="item.variant === 1 ? '#FFF4DE' : '#F6C85F'" stroke="#1C1410" stroke-width="1.1" stroke-linejoin="round" />
            <circle cx="20" cy="11" r="2.2" :fill="item.variant === 2 ? '#FFF4DE' : '#E8923A'" stroke="#1C1410" stroke-width="1" />
          </svg>
        </button>

        <svg v-else-if="item.kind === 'tree'" viewBox="0 0 40 44" class="christmas-svg" aria-hidden="true">
          <rect x="16.5" y="34" width="7" height="7" rx="1.2" fill="#7A4F30" stroke="#1C1410" stroke-width="1.2" />
          <polygon points="20,6 9,20 31,20" :fill="item.variant === 1 ? '#2D8A56' : '#267347'" stroke="#142B1D" stroke-width="1.2" stroke-linejoin="round" />
          <polygon points="20,13 6,28 34,28" :fill="item.variant === 1 ? '#33995F' : '#2C8251'" stroke="#142B1D" stroke-width="1.2" stroke-linejoin="round" />
          <polygon points="20,20 4,35 36,35" :fill="item.variant === 1 ? '#267A4B' : '#216941'" stroke="#142B1D" stroke-width="1.2" stroke-linejoin="round" />
          <polygon points="20,1.5 21.8,5.6 26.2,6 22.8,8.8 23.8,13 20,10.7 16.2,13 17.2,8.8 13.8,6 18.2,5.6" fill="#F8CF65" stroke="#8C6214" stroke-width="0.9" stroke-linejoin="round" />
          <circle cx="15" cy="24" r="1.9" fill="#EF6B6B" />
          <circle cx="24" cy="23" r="1.8" fill="#F6C85F" />
          <circle cx="12" cy="31.5" r="1.9" fill="#7CC7F5" />
          <circle cx="22" cy="31" r="2" fill="#EF6B6B" />
          <circle cx="28.5" cy="32" r="1.7" fill="#FFF3D1" />
        </svg>

        <svg v-else-if="item.kind === 'hat'" viewBox="0 0 42 36" class="christmas-svg" aria-hidden="true">
          <path d="M8 25 C9 12, 20 5, 31 11 C34 13, 35 16, 35 19 L29 19 C28 15, 25 14, 22 15 C27 18, 30 22, 30 25 Z" :fill="item.variant === 1 ? '#D94343' : '#C63131'" stroke="#3A1010" stroke-width="1.3" stroke-linejoin="round" />
          <rect x="5" y="23.5" width="27" height="7" rx="3.5" fill="#F8F3EC" stroke="#6E5F52" stroke-width="1.1" />
          <circle cx="35.5" cy="20" r="4" fill="#F8F3EC" stroke="#6E5F52" stroke-width="1.1" />
          <path d="M12 18 C14 14, 17 12, 20 11.5" fill="none" stroke="#F8A3A3" stroke-width="1.5" stroke-linecap="round" stroke-opacity="0.7" />
        </svg>

        <svg v-else-if="item.kind === 'gift'" viewBox="0 0 40 40" class="christmas-svg" aria-hidden="true">
          <rect x="6" y="16" width="28" height="20" rx="3" :fill="item.variant === 1 ? '#2F8F5B' : '#C93838'" stroke="#1C1410" stroke-width="1.4" />
          <rect x="4" y="11" width="32" height="7" rx="2" :fill="item.variant === 1 ? '#3EA86D' : '#DE4848'" stroke="#1C1410" stroke-width="1.4" />
          <rect x="17.5" y="11" width="5" height="25" :fill="item.variant === 1 ? '#FFF4DE' : '#F6C85F'" />
          <path d="M20 11 C15 4, 8 7, 13 11 Z M20 11 C25 4, 32 7, 27 11 Z" :fill="item.variant === 1 ? '#FFF4DE' : '#F6C85F'" stroke="#1C1410" stroke-width="1.1" stroke-linejoin="round" />
        </svg>

        <svg v-else viewBox="0 0 24 24" class="christmas-svg christmas-snow-svg" aria-hidden="true">
          <path d="M12 2V22M2 12H22M4.9 4.9L19.1 19.1M19.1 4.9L4.9 19.1" stroke="#E8F4FF" stroke-width="1.6" stroke-linecap="round" />
          <circle cx="12" cy="12" r="2.2" fill="#FFFFFF" fill-opacity="0.9" />
        </svg>
      </div>

      <!-- 拆礼盒星屑层 -->
      <span
        v-for="spark in activeSparkles"
        :key="spark.id"
        class="christmas-sparkle"
        :style="{
          left: `${spark.x}px`,
          top: `${spark.y}px`,
          width: `${spark.size}px`,
          height: `${spark.size}px`,
          backgroundColor: spark.color,
          '--spark-dx': `${spark.dx}px`,
          '--spark-dy': `${spark.dy}px`,
        }"
        aria-hidden="true"
      />

      <!-- 鲨鱼圣诞泡泡层 -->
      <span
        v-for="bubble in activeBubbles"
        :key="bubble.id"
        class="christmas-bubble"
        :style="{
          left: `${bubble.x}px`,
          top: `${bubble.y}px`,
          width: `${bubble.size}px`,
          height: `${bubble.size}px`,
          borderColor: bubble.color,
          '--bubble-dx': `${bubble.dx}px`,
          '--bubble-dy': `${bubble.dy}px`,
          '--bubble-delay': `${bubble.delayMs}ms`,
        }"
        aria-hidden="true"
      />
    </div>
  </Teleport>
</template>

<style scoped>
.christmas-overlay {
  position: fixed;
  inset: 0;
  z-index: 1200;
  pointer-events: none;
  overflow: hidden;
}

.christmas-drop {
  position: fixed;
  top: -56px;
  pointer-events: none;
  will-change: transform, opacity;
  opacity: 0;
}

.christmas-svg {
  display: block;
  width: 100%;
  height: 100%;
  filter: drop-shadow(0 4px 8px rgba(0, 0, 0, 0.25));
}

.christmas-snow-svg {
  opacity: 0.78;
  filter: none;
}

.christmas-gift-btn {
  display: block;
  width: 100%;
  height: 100%;
  padding: 0;
  border: none;
  background: transparent;
  pointer-events: auto;
  cursor: pointer;
  transition: transform 0.16s ease;
}

.christmas-gift-btn:hover {
  transform: scale(1.14);
}

.christmas-gift-btn.is-golden .christmas-svg {
  filter: drop-shadow(0 0 8px rgba(248, 207, 101, 0.85)) drop-shadow(0 4px 8px rgba(0, 0, 0, 0.28));
}

.christmas-gift-btn:focus-visible {
  outline: 2px solid #f5c453;
  outline-offset: 2px;
  border-radius: 6px;
}

.christmas-sparkle {
  position: fixed;
  border-radius: 50%;
  pointer-events: none;
  opacity: 0;
  transform: translate(-50%, -50%);
}

.christmas-bubble {
  position: fixed;
  border-radius: 50%;
  border: 2px solid;
  background: radial-gradient(circle at 32% 30%, rgba(255, 255, 255, 0.78), rgba(255, 255, 255, 0.12) 65%);
  pointer-events: none;
  opacity: 0;
  transform: translate(-50%, -50%);
}

@media (prefers-reduced-motion: no-preference) {
  .christmas-drop {
    animation: christmas-fall var(--xmas-duration, 3200ms) cubic-bezier(0.28, 0.08, 0.56, 1) var(--xmas-delay, 0ms) forwards;
  }

  .christmas-sparkle {
    animation: christmas-sparkle-pop 620ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
  }

  .christmas-bubble {
    animation: christmas-bubble-float 1320ms cubic-bezier(0.22, 1, 0.36, 1) var(--bubble-delay, 0ms) forwards;
  }
}

@keyframes christmas-fall {
  0% {
    opacity: 0;
    transform: translate3d(0, 0, 0) rotate(var(--xmas-rot-start, 0deg));
  }
  10% {
    opacity: 1;
  }
  84% {
    opacity: 1;
  }
  100% {
    opacity: 0;
    transform: translate3d(var(--xmas-drift, 0px), calc(100vh + 104px), 0) rotate(var(--xmas-rot-end, 45deg));
  }
}

@keyframes christmas-sparkle-pop {
  0% {
    opacity: 1;
    transform: translate(-50%, -50%) scale(0.7);
  }
  100% {
    opacity: 0;
    transform: translate(calc(-50% + var(--spark-dx, 0px)), calc(-50% + var(--spark-dy, 0px))) scale(0.15);
  }
}

@keyframes christmas-bubble-float {
  0% {
    opacity: 0;
    transform: translate(-50%, -50%) scale(0.4);
  }
  20% {
    opacity: 0.92;
  }
  100% {
    opacity: 0;
    transform: translate(calc(-50% + var(--bubble-dx, 32px)), calc(-50% + var(--bubble-dy, -72px))) scale(1.15);
  }
}
</style>
