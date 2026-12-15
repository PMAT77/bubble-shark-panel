<script setup lang="ts">
import { NEmpty, NModal, NSpin } from 'naive-ui'

defineOptions({
  name: 'ConsoleLogHistoryModal',
})

defineProps<{
  show: boolean
  loading: boolean
  available: boolean
  content: string
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
}>()
</script>

<template>
  <NModal
    :show="show"
    preset="card"
    title="历史日志"
    class="max-w-4xl"
    @update:show="emit('update:show', $event)"
  >
    <p class="mb-3 text-xs text-muted-foreground">
      来自落盘日志文件（面板重启前的记录也在），最多显示末尾 500 行；需要完整内容请用「下载日志」。
    </p>
    <NSpin :show="loading">
      <NEmpty
        v-if="!loading && !available"
        size="small"
        description="还没有历史日志，实例启动过一次后才会生成"
      />
      <pre
        v-else
        class="dst-emoji-mono max-h-[min(60vh,560px)] overflow-auto whitespace-pre-wrap break-all rounded-md border border-border p-3 text-xs"
      >{{ content }}</pre>
    </NSpin>
  </NModal>
</template>
