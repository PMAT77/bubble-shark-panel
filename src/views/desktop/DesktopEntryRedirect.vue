<script setup lang="ts">
import { NSpin } from 'naive-ui'
import { onMounted, ref } from 'vue'
import apiInstance, { type InstanceItem } from '@/api/modules/instance'
import AppStartupRecovery from '@/components/AppStartupRecovery.vue'
import { persistLastActiveInstanceId, readLastActiveInstanceId } from './desktop-preferences'
import { DESKTOP_PATHS, desktopWorldLocation } from './desktop-routes'

defineOptions({
  name: 'DesktopEntryRedirect',
})

const router = useRouter()
const failed = ref(false)
const retrying = ref(false)

async function load(retry = false) {
  if (retrying.value) return
  retrying.value = retry
  try {
    const [listRes, rememberedId] = await Promise.all([
      apiInstance.getInstanceList(undefined, { timeout: 15_000, suppressErrorToast: true }),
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
  }
  catch (error) {
    if (useAppAccountStore().isLogin) {
      failed.value = true
    }
    else if (import.meta.env.DEV) {
      console.error('[desktop] failed to open workbench:', error)
    }
  }
  finally {
    retrying.value = false
  }
}

onMounted(() => {
  void load()
})
</script>

<template>
  <AppStartupRecovery v-if="failed" :retrying="retrying" @retry="load(true)" />
  <div v-else class="flex h-full w-full items-center justify-center bg-[#141210] text-[#F3EDE6]">
    <div class="flex flex-col items-center gap-3">
      <NSpin size="large" />
      <span class="text-xs text-[#A99E93]">正在打开桌面工作台…</span>
    </div>
  </div>
</template>
