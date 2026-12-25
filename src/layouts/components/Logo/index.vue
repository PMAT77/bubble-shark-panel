<script setup lang="ts">
import { useChristmasEgg } from '@/composables/useChristmasEgg'
import { APP_TITLE } from '@/utils/app-title'

defineOptions({
  name: 'Logo',
})

withDefaults(
  defineProps<{
    showLogo?: boolean
    showTitle?: boolean
  }>(),
  {
    showLogo: true,
    showTitle: true,
  },
)

const appSettingsStore = useAppSettingsStore()
const { registerChristmasLogoTap } = useChristmasEgg()

const title = ref(APP_TITLE)
const hatBounceKey = ref(0)

const to = computed(() => appSettingsStore.settings.app.home.enable ? appSettingsStore.settings.app.home.fullPath : '')

function handleLogoClick(event: MouseEvent) {
  const res = registerChristmasLogoTap(event)
  if (res.triggered) {
    event.preventDefault()
    hatBounceKey.value += 1
  }
}
</script>

<template>
  <RouterLink :to class="text-primary px-3 no-underline flex-center gap-2 h-[var(--g-sidebar-logo-height)] w-inherit" :class="{ 'cursor-default': !appSettingsStore.settings.app.home.enable }" :title="title" @click="handleLogoClick">
    <AppLogoMark v-if="showLogo" class="logo" :hat-bounce-key="hatBounceKey" />
    <span v-if="showTitle" class="font-bold block truncate">{{ title }}</span>
  </RouterLink>
</template>
