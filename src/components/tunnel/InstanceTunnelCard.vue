<script setup lang="ts">
import { NButton, NTag } from 'naive-ui'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { InstanceTunnelInfo } from '../../../shared/contracts/tunnel'
import apiTunnel from '@/api/modules/tunnel'
import { copyTextToClipboard } from '@/utils/copyToClipboard'

defineOptions({
  name: 'InstanceTunnelCard',
})

const props = withDefaults(defineProps<{
  instanceId: string
  variant?: 'desktop' | 'web'
}>(), {
  variant: 'desktop',
})

const emit = defineEmits<{
  (e: 'open-workbench'): void
  (e: 'open-share'): void
}>()

const { auth: hasPermission } = useAppAuth()
const isDesktop = computed(() => props.variant === 'desktop')

const info = ref<InstanceTunnelInfo | null>(null)
let timer: ReturnType<typeof setInterval> | null = null

const exposedEndpoints = computed(() =>
  (info.value?.endpoints ?? []).filter(ep => ep.exposure !== 'internal'),
)

async function loadInfo() {
  if (!props.instanceId || !hasPermission('tunnel:read')) {
    info.value = null
    return
  }
  try {
    const res = await apiTunnel.getTunnelInstanceInfo(props.instanceId)
    info.value = res.data
  }
  catch {
    // 静默降级：插件未就绪或无权限时不污染实例概览
    info.value = null
  }
}

async function copyDirect() {
  const target = info.value?.directCommand || info.value?.directAddress
  if (!target) return
  const ok = await copyTextToClipboard(target)
  if (ok) faToast.success('异地组网直连信息已复制')
  else faToast.error('复制失败，请手动复制')
}

watch(() => props.instanceId, () => {
  void loadInfo()
})

onMounted(() => {
  void loadInfo()
  timer = setInterval(() => {
    if (!document.hidden && info.value?.pluginEnabled) {
      void loadInfo()
    }
  }, 15_000)
})

onBeforeUnmount(() => {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
})
</script>

<template>
  <div
    v-if="info?.pluginEnabled"
    class="rounded-xl border px-4 py-3"
    :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
  >
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex flex-wrap items-center gap-2">
        <span
          class="h-2 w-2 rounded-full"
          :class="info.tunnelRunning ? 'bg-[#55C77A]' : 'bg-[#6D645B]'"
        />
        <span class="text-xs font-semibold">外网联机</span>
        <NTag size="tiny" :bordered="false" :type="info.tunnelRunning ? 'success' : 'default'">
          {{ info.tunnelRunning ? (info.virtualIp || '已连接') : '未启动' }}
        </NTag>
      </div>

      <div class="flex items-center gap-1.5">
        <NButton
          v-if="info.directCommand || info.directAddress"
          size="tiny"
          secondary
          @click="copyDirect"
        >
          复制直连
        </NButton>
        <NButton
          v-if="info.tunnelRunning && info.tunnelRole === 'host'"
          size="tiny"
          type="primary"
          @click="emit('open-share')"
        >
          邀请好友
        </NButton>
        <NButton size="tiny" quaternary @click="emit('open-workbench')">
          联机面板
        </NButton>
      </div>
    </div>

    <div v-if="exposedEndpoints.length > 0" class="mt-2.5 flex flex-wrap gap-1.5">
      <div
        v-for="ep in exposedEndpoints"
        :key="ep.id"
        class="inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px]"
        :class="isDesktop ? 'border-[#29231D] bg-[#141210]' : 'border-border/70 bg-muted/30'"
      >
        <span
          class="h-1.5 w-1.5 rounded-full"
          :class="ep.listening ? 'bg-[#55C77A]' : 'bg-[#6D645B]'"
        />
        <span class="opacity-80">{{ ep.label }}</span>
        <code class="font-mono opacity-65">{{ ep.protocol.toUpperCase() }} {{ ep.port }}</code>
      </div>
    </div>
  </div>
</template>
