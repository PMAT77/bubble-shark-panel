<script setup lang="ts">
import { computed, inject } from 'vue'
import TunnelWorkbench from '@/components/tunnel/TunnelWorkbench.vue'
import { DESKTOP_WORKBENCH_INSTANCES_KEY } from './desktop-preferences'
import { DESKTOP_PATHS, desktopWorldLocation } from './desktop-routes'

defineOptions({
  name: 'DesktopTunnelPage',
})

const route = useRoute()
const router = useRouter()
const desktopInstances = inject(DESKTOP_WORKBENCH_INSTANCES_KEY, null)

const initialMode = computed<'host' | 'join'>(() =>
  route.query.mode === 'join' ? 'join' : 'host',
)

const installPaths = computed(() =>
  (desktopInstances?.value ?? [])
    .map(item => item.installPath)
    .filter((p): p is string => Boolean(p)),
)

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
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h1 class="m-0 text-lg font-semibold text-[#FAF4EE]">
          联机开黑
        </h1>
        <p class="m-0 mt-0.5 text-xs text-[#9E9388]">
          无需公网 IP，使用 12 位房间码建立点对点加密私网
        </p>
      </div>
    </div>

    <TunnelWorkbench
      variant="desktop"
      :initial-mode="initialMode"
      :install-paths="installPaths"
      @open-ai="handleOpenAi"
    />
  </div>
</template>
