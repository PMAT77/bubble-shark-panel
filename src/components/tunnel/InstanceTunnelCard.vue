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
  (e: 'open-workbench', channel: 'easytier' | 'frp'): void
  (e: 'open-share'): void
}>()

const { auth: hasPermission } = useAppAuth()
const isDesktop = computed(() => props.variant === 'desktop')

const info = ref<InstanceTunnelInfo | null>(null)
let timer: ReturnType<typeof setInterval> | null = null

const exposedEndpoints = computed(() =>
  (info.value?.endpoints ?? []).filter(ep => ep.exposure !== 'internal'),
)

const easytierChannel = computed(() => {
  const ch = info.value?.channels?.easytier
  if (ch) return ch
  if (!info.value?.pluginEnabled) return null
  return {
    enabled: info.value.pluginEnabled,
    running: info.value.tunnelRunning,
    role: info.value.tunnelRole,
    mode: info.value.tunnelMode,
    virtualIp: info.value.virtualIp,
    directAddress: info.value.directAddress,
    directCommand: info.value.directCommand,
  }
})

const frpChannel = computed(() => info.value?.channels?.frp ?? null)

const isCardVisible = computed(() =>
  Boolean(info.value?.anyPluginEnabled || info.value?.pluginEnabled || easytierChannel.value?.enabled || frpChannel.value?.enabled),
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
    info.value = null
  }
}

async function copyDirect(target: string | null | undefined, label: string) {
  if (!target) return
  const ok = await copyTextToClipboard(target)
  if (ok) faToast.success(`${label}已复制`)
  else faToast.error('复制失败，请手动复制')
}

watch(() => props.instanceId, () => {
  void loadInfo()
})

onMounted(() => {
  void loadInfo()
  timer = setInterval(() => {
    if (!document.hidden && isCardVisible.value) {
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
    v-if="isCardVisible"
    class="space-y-2.5 rounded-xl border px-4 py-3"
    :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
  >
    <div class="flex items-center gap-2 text-xs font-semibold">
      <span>外网联机</span>
    </div>

    <!-- EasyTier 通道行 -->
    <div
      v-if="easytierChannel?.enabled"
      class="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2"
      :class="isDesktop ? 'border-[#29231D] bg-[#141210]' : 'border-border/70 bg-muted/20'"
    >
      <div class="flex flex-wrap items-center gap-2">
        <span
          class="h-2 w-2 rounded-full"
          :class="easytierChannel.running ? 'bg-[#55C77A]' : 'bg-[#6D645B]'"
        />
        <span class="text-xs font-medium">异地组网（EasyTier）</span>
        <NTag size="tiny" :bordered="false" :type="easytierChannel.running ? 'success' : 'default'">
          {{ easytierChannel.running ? (easytierChannel.virtualIp || '已连接') : '未启动' }}
        </NTag>
      </div>

      <div class="flex items-center gap-1.5">
        <NButton
          v-if="easytierChannel.directCommand || easytierChannel.directAddress"
          size="tiny"
          secondary
          @click="copyDirect(easytierChannel.directCommand || easytierChannel.directAddress, '异地组网直连信息')"
        >
          复制直连
        </NButton>
        <NButton
          v-if="easytierChannel.running && easytierChannel.role === 'host'"
          size="tiny"
          type="primary"
          @click="emit('open-share')"
        >
          邀请好友
        </NButton>
        <NButton size="tiny" quaternary @click="emit('open-workbench', 'easytier')">
          联机面板
        </NButton>
      </div>
    </div>

    <!-- FRP 通道行 -->
    <div
      v-if="frpChannel?.enabled"
      class="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2"
      :class="isDesktop ? 'border-[#29231D] bg-[#141210]' : 'border-border/70 bg-muted/20'"
    >
      <div class="flex flex-wrap items-center gap-2">
        <span
          class="h-2 w-2 rounded-full"
          :class="frpChannel.running && frpChannel.mapped ? 'bg-[#55C77A]' : (frpChannel.running ? 'bg-[#E8923A]' : 'bg-[#6D645B]')"
        />
        <span class="text-xs font-medium">内网穿透（FRP）</span>
        <NTag
          size="tiny"
          :bordered="false"
          :type="frpChannel.running && frpChannel.healthyCount === frpChannel.totalCount && frpChannel.totalCount > 0 ? 'success' : 'default'"
        >
          {{ !frpChannel.mapped
            ? '未映射'
            : (frpChannel.running
              ? `${frpChannel.healthyCount}/${frpChannel.totalCount} 在线`
              : '未启动') }}
        </NTag>
        <NTag v-if="frpChannel.portParityWarning" size="tiny" :bordered="false" type="warning">
          内外端口不一致
        </NTag>
      </div>

      <div class="flex items-center gap-1.5">
        <NButton
          v-if="frpChannel.directCommand || frpChannel.directAddress"
          size="tiny"
          secondary
          @click="copyDirect(frpChannel.directCommand || frpChannel.directAddress, 'FRP 公网直连指令')"
        >
          复制直连
        </NButton>
        <NButton size="tiny" quaternary @click="emit('open-workbench', 'frp')">
          穿透面板
        </NButton>
      </div>
    </div>

    <div v-if="exposedEndpoints.length > 0" class="flex flex-wrap gap-1.5">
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
