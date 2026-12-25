<script setup lang="ts">
import { NAlert, NButton, NModal, NSpin, useMessage } from 'naive-ui'
import { computed, ref, watch } from 'vue'
import apiPlugin from '@/api/modules/plugin'
import { copyTextToClipboard } from '@/utils/copyToClipboard'

defineOptions({
  name: 'PluginLogsModal',
})

const props = defineProps<{
  show: boolean
  pluginId: string | null
  pluginName?: string
}>()

const emit = defineEmits<{
  (event: 'update:show', value: boolean): void
}>()

const message = useMessage()
const loading = ref(false)
const logPath = ref('')
const lines = ref<string[]>([])
const errorMessage = ref<string | null>(null)

const content = computed(() => lines.value.join('\n'))

async function loadLogs() {
  if (!props.pluginId) return
  loading.value = true
  errorMessage.value = null
  try {
    const res = await apiPlugin.getLogs(props.pluginId, 200)
    logPath.value = res.data.logPath
    lines.value = res.data.lines
  }
  catch (err) {
    errorMessage.value = (err as { error?: string })?.error ?? (err instanceof Error ? err.message : '读取插件日志失败')
  }
  finally {
    loading.value = false
  }
}

async function copyLogs() {
  if (!content.value) return
  const ok = await copyTextToClipboard(content.value)
  if (ok) message.success('日志已复制')
  else message.error('复制失败，请手动选中复制')
}

watch(
  () => [props.show, props.pluginId] as const,
  ([show, id]) => {
    if (show && id) {
      void loadLogs()
    }
  },
)
</script>

<template>
  <NModal
    :show="show"
    preset="card"
    class="max-w-3xl"
    :title="`运行日志 · ${pluginName || pluginId || ''}`"
    @update:show="val => emit('update:show', val)"
  >
    <div class="space-y-2 text-xs">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="font-mono text-muted-foreground break-all">{{ logPath || '—' }}</span>
        <div class="flex items-center gap-2 shrink-0">
          <NButton size="tiny" :disabled="!content" @click="copyLogs">
            复制
          </NButton>
          <NButton size="tiny" secondary :loading="loading" @click="loadLogs">
            刷新
          </NButton>
        </div>
      </div>

      <NAlert v-if="errorMessage" type="error" :bordered="false">
        {{ errorMessage }}
      </NAlert>

      <NSpin :show="loading">
        <pre class="max-h-96 overflow-auto rounded-md border border-border bg-black/20 p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all">{{ content || '暂无日志输出。' }}</pre>
      </NSpin>
    </div>
  </NModal>
</template>
