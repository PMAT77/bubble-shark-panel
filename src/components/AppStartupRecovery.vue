<script setup lang="ts">
import { NButton } from 'naive-ui'

defineOptions({
  name: 'AppStartupRecovery',
})

defineProps<{
  retrying?: boolean
}>()

defineEmits<{
  retry: []
}>()
</script>

<template>
  <main class="startup-recovery" role="alert" aria-live="polite">
    <div class="startup-recovery__content">
      <h1>暂时无法加载工作台</h1>
      <p>登录状态已保留。请检查网络或服务是否可用，然后重试。</p>
      <NButton
        type="primary"
        size="large"
        :loading="retrying"
        :disabled="retrying"
        @click="$emit('retry')"
      >
        重试
      </NButton>
    </div>
  </main>
</template>

<style scoped>
.startup-recovery {
  display: flex;
  width: 100%;
  min-height: 100vh;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background-color: oklch(var(--background));
  color: oklch(var(--foreground));
}

.startup-recovery__content {
  display: flex;
  max-width: 360px;
  flex-direction: column;
  align-items: center;
  text-align: center;
}

.startup-recovery h1 {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
}

.startup-recovery p {
  margin: 12px 0 20px;
  font-size: 14px;
  line-height: 1.6;
  opacity: 0.65;
}
</style>
