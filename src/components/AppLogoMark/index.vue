<script setup lang="ts">
import { ref, watch } from 'vue'
import logoImage from '@/assets/images/logo.png'
import { useChristmasEgg } from '@/composables/useChristmasEgg'

defineOptions({
  name: 'AppLogoMark',
})

const props = withDefaults(
  defineProps<{
    /** Tailwind 尺寸类，如 `h-[30px] w-[35px]` */
    sizeClass?: string
    /** 是否在圣诞窗口期内显示迷你圣诞帽 */
    festive?: boolean
    /** 变化时触发一次帽子 Q 弹动画 */
    hatBounceKey?: number
  }>(),
  {
    sizeClass: 'h-[30px] w-[35px]',
    festive: true,
    hatBounceKey: 0,
  },
)

const { isChristmasSeason } = useChristmasEgg()
const isHatBouncing = ref(false)
let bounceTimer: number | null = null

watch(() => props.hatBounceKey, (next, prev) => {
  if (!next || next === prev || !props.festive || !isChristmasSeason.value) {
    return
  }
  isHatBouncing.value = false
  if (bounceTimer !== null) {
    window.clearTimeout(bounceTimer)
  }
  requestAnimationFrame(() => {
    isHatBouncing.value = true
    bounceTimer = window.setTimeout(() => {
      isHatBouncing.value = false
      bounceTimer = null
    }, 520)
  })
})
</script>

<template>
  <span
    class="relative inline-flex shrink-0 items-center justify-center overflow-visible"
    :class="sizeClass"
    :style="{ '--brand-logo': `url(${logoImage})` }"
    aria-hidden="true"
  >
    <span class="brand-logo h-full w-full" />
    <svg
      v-if="props.festive && isChristmasSeason"
      viewBox="0 0 36 30"
      class="brand-santa-hat"
      :class="{ 'is-bouncing': isHatBouncing }"
      aria-hidden="true"
    >
      <path
        d="M5 21 C6 10, 16 4, 26 9 C29 10.5, 30 13, 30 15.5 L24.5 15.5 C23.5 12.5, 21 11.5, 18.5 12.5 C23 15, 25.5 18, 25.5 21 Z"
        fill="#D63B3B"
        stroke="#3A1010"
        stroke-width="1.3"
        stroke-linejoin="round"
      />
      <rect x="2.5" y="19.5" width="24" height="6" rx="3" fill="#FAF6F0" stroke="#6E5F52" stroke-width="1.1" />
      <circle cx="30.5" cy="16" r="3.4" fill="#FAF6F0" stroke="#6E5F52" stroke-width="1.1" />
    </svg>
  </span>
</template>

<style scoped>
.brand-logo {
  background-color: oklch(var(--foreground));
  -webkit-mask: var(--brand-logo) center / contain no-repeat;
  mask: var(--brand-logo) center / contain no-repeat;
}

.brand-santa-hat {
  position: absolute;
  top: -28%;
  left: 26%;
  width: 60%;
  height: 60%;
  pointer-events: none;
  transform: rotate(12deg);
  transform-origin: center bottom;
  filter: drop-shadow(0 2px 3px rgba(0, 0, 0, 0.25));
}

@media (prefers-reduced-motion: no-preference) {
  .brand-santa-hat.is-bouncing {
    animation: santa-hat-bounce 480ms cubic-bezier(0.22, 1.4, 0.36, 1);
  }
}

@keyframes santa-hat-bounce {
  0% {
    transform: rotate(12deg) translateY(0) scale(1);
  }
  35% {
    transform: rotate(-10deg) translateY(-4px) scale(1.16);
  }
  65% {
    transform: rotate(18deg) translateY(1px) scale(0.95);
  }
  100% {
    transform: rotate(12deg) translateY(0) scale(1);
  }
}
</style>
