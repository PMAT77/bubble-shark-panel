<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue'
import FrpWorkbench from '@/components/tunnel/FrpWorkbench.vue'
import TunnelWorkbench from '@/components/tunnel/TunnelWorkbench.vue'
import { DESKTOP_WORKBENCH_INSTANCES_KEY } from './desktop-preferences'
import { DESKTOP_PATHS, desktopWorldLocation } from './desktop-routes'

defineOptions({
  name: 'DesktopTunnelPage',
})

const route = useRoute()
const router = useRouter()
const desktopInstances = inject(DESKTOP_WORKBENCH_INSTANCES_KEY, null)

const activeTab = ref<'easytier' | 'frp'>(route.query.tab === 'frp' ? 'frp' : 'easytier')

watch(() => route.query.tab, (next) => {
  if (next === 'frp' || next === 'easytier') {
    activeTab.value = next
  }
})

const initialMode = computed<'host' | 'join'>(() =>
  route.query.mode === 'join' ? 'join' : 'host',
)

const installPaths = computed(() =>
  (desktopInstances?.value ?? [])
    .map(item => item.installPath)
    .filter((p): p is string => Boolean(p)),
)

function selectTab(tab: 'easytier' | 'frp') {
  activeTab.value = tab
  void router.replace({ query: { ...route.query, tab } })
}

function handleOpenAi() {
  const running = desktopInstances?.value.find(item => item.status === 'running') ?? desktopInstances?.value[0]
  if (running) {
    void router.push(desktopWorldLocation(running.id, 'console'))
    return
  }
  void router.push(DESKTOP_PATHS.gallery)
}
</script>

<template>
  <div class="mx-auto max-w-5xl space-y-4 pb-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 class="m-0 text-lg font-semibold text-[#FAF4EE]">
          联机开黑
        </h1>
        <p class="m-0 mt-0.5 text-xs text-[#9E9388]">
          {{ activeTab === 'frp'
            ? '基于标准开源 fatedier/frp，朋友免装软件公网直连'
            : '无需公网 IP，使用 12 位房间码建立点对点加密私网' }}
        </p>
      </div>

      <div class="inline-flex rounded-xl border border-[#2E2720] bg-[#181512] p-1">
        <button
          type="button"
          class="cursor-pointer rounded-lg px-3.5 py-1.5 text-xs font-medium transition-colors"
          :class="activeTab === 'easytier'
            ? 'bg-[#E8923A] text-[#1A120A] font-semibold'
            : 'text-[#A99E93] hover:text-[#FAF4EE]'"
          @click="selectTab('easytier')"
        >
          异地组网 (EasyTier)
        </button>
        <button
          type="button"
          class="cursor-pointer rounded-lg px-3.5 py-1.5 text-xs font-medium transition-colors"
          :class="activeTab === 'frp'
            ? 'bg-[#E8923A] text-[#1A120A] font-semibold'
            : 'text-[#A99E93] hover:text-[#FAF4EE]'"
          @click="selectTab('frp')"
        >
          内网穿透 (FRP)
        </button>
      </div>
    </div>

    <TunnelWorkbench
      v-if="activeTab === 'easytier'"
      variant="desktop"
      :initial-mode="initialMode"
      :install-paths="installPaths"
      @open-ai="handleOpenAi"
    />

    <FrpWorkbench
      v-else
      variant="desktop"
      :install-paths="installPaths"
    />
  </div>
</template>
