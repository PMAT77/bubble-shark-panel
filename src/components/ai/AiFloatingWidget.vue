<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, watch } from 'vue'
import { useAiAssistant } from '@/composables/useAiAssistant'
import AiChatPanel from './AiChatPanel.vue'

defineOptions({
  name: 'AiFloatingWidget',
})

const props = withDefaults(defineProps<{
  variant?: 'web' | 'desktop'
}>(), {
  variant: 'web',
})

const { auth: hasPermission } = useAppAuth()
const appAccountStore = useAppAccountStore()
const route = useRoute()
const assistant = useAiAssistant()

const visible = computed(() => appAccountStore.isLogin && hasPermission('ai:diagnose'))

function syncFromRoute() {
  const paramId = typeof route.params.instanceId === 'string' ? route.params.instanceId : ''
  const queryId = typeof route.query.instanceId === 'string' ? route.query.instanceId : ''
  const resolved = paramId.trim() || queryId.trim()
  if (resolved) {
    assistant.syncRouteInstanceId(resolved)
  }
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && assistant.open.value) {
    assistant.closeAiDiagnose()
  }
}

watch(() => [route.params.instanceId, route.query.instanceId], syncFromRoute, { immediate: true })

onMounted(() => {
  window.addEventListener('keydown', handleKeydown)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeydown)
})
</script>

<template>
  <Teleport to="body">
    <div v-if="visible">
      <!-- 右下角悬浮按钮（Web 错开 AppBackToTop，Desktop 对齐暖炭黑琥珀橙风格） -->
      <button
        v-show="!assistant.open.value"
        type="button"
        aria-label="打开 AI 日志诊断"
        class="fixed z-1035 flex cursor-pointer items-center gap-2 rounded-full border px-3.5 py-2.5 text-xs font-medium shadow-lg transition-all duration-200 hover:-translate-y-0.5"
        :class="props.variant === 'desktop'
          ? 'bottom-5 right-5 border-[#E8923A]/50 bg-[#221C16] text-[#F5B36B] hover:border-[#E8923A] hover:bg-[#2C231A]'
          : 'bottom-20 right-6 border-primary/40 bg-primary text-primary-foreground hover:opacity-95'"
        @click="assistant.toggleAiDiagnose()"
      >
        <FaIcon name="ri:sparkling-2-line" class="size-4" />
        <span>AI 诊断</span>
      </button>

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
