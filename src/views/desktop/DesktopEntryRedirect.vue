<script setup lang="ts">
import { NSpin } from 'naive-ui'
import { onMounted } from 'vue'
import apiInstance, { type InstanceItem } from '@/api/modules/instance'
import { persistLastActiveInstanceId, readLastActiveInstanceId } from './desktop-preferences'
import { DESKTOP_PATHS, desktopWorldLocation } from './desktop-routes'

defineOptions({
  name: 'DesktopEntryRedirect',
})

const router = useRouter()

onMounted(async () => {
  const [listRes, rememberedId] = await Promise.all([
    apiInstance.getInstanceList().catch(() => ({ data: [] as InstanceItem[] })),
    readLastActiveInstanceId(),
  ])
  const list = (listRes.data ?? []) as InstanceItem[]
  if (list.length === 0) {
    let skipped = false
    try {
      skipped = sessionStorage.getItem('bspDesktopSkippedWizard') === '1'
    }
    catch {
      skipped = false
    }
    await router.replace(skipped ? DESKTOP_PATHS.gallery : DESKTOP_PATHS.setup)
    return
  }

  const matched = rememberedId ? list.find(item => item.id === rememberedId) : undefined
  const target = matched ?? list[0]!
  if (!matched || rememberedId !== target.id) {
    await persistLastActiveInstanceId(target.id)
  }
  await router.replace(desktopWorldLocation(target.id, 'overview'))
})
</script>

<template>
  <div class="flex h-full w-full items-center justify-center bg-[#141210] text-[#F3EDE6]">
    <div class="flex flex-col items-center gap-3">
      <NSpin size="large" />
      <span class="text-xs text-[#A99E93]">正在打开桌面工作台…</span>
    </div>
  </div>
</template>
