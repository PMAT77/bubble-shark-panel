<script setup lang="ts">
import { ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import AppStartupRecovery from '@/components/AppStartupRecovery.vue'
import { resetEnsureDynamicRoutes } from '@/router/ensure-dynamic-routes'
import { resolveStartupRedirect } from '@/router/startup-recovery'

defineOptions({
  name: 'StartupRecovery',
})

const route = useRoute()
const router = useRouter()
const appSettingsStore = useAppSettingsStore()
const retrying = ref(false)

async function retry() {
  if (retrying.value) return
  retrying.value = true
  resetEnsureDynamicRoutes()
  try {
    const target = resolveStartupRedirect(route.query.redirect)
      ?? appSettingsStore.settings.app.home.fullPath
    await router.replace(target)
  }
  finally {
    retrying.value = false
  }
}
</script>

<template>
  <AppStartupRecovery :retrying="retrying" @retry="retry" />
</template>
