<script setup lang="ts">
import { NButton } from 'naive-ui'
import { isDesktopShell } from '@/utils/desktop-bridge'

defineOptions({
  name: 'DesktopToolbarStartSlot',
})

const router = useRouter()
const desktopMode = isDesktopShell()
</script>

<template>
  <div v-if="desktopMode" class="flex items-center mr-2">
    <NButton size="small" secondary @click="router.push('/desktop')">
      <template #icon>
        <FaIcon name="i-lucide:flame" />
      </template>
      返回桌面工作台
    </NButton>
  </div>
</template>
