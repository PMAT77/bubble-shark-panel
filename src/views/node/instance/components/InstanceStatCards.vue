<script setup lang="ts">
import type { InstanceStatus, InstanceStatusCounts } from '@/api/modules/instance'
import { NStatistic } from 'naive-ui'

defineOptions({
  name: 'InstanceStatCards',
})

defineProps<{
  counts: InstanceStatusCounts
  activeFilter: 'all' | InstanceStatus
}>()

const emit = defineEmits<{
  select: [filter: 'all' | InstanceStatus]
}>()

const STAT_CARDS = [
  { key: 'total' as const, label: '全部', filter: 'all' as const },
  { key: 'pendingInstall' as const, label: '未安装', filter: 'pending_install' as const },
  { key: 'installing' as const, label: '安装中', filter: 'installing' as const },
  { key: 'running' as const, label: '运行中', filter: 'running' as const },
  { key: 'stopped' as const, label: '已停止', filter: 'stopped' as const },
  { key: 'error' as const, label: '异常', filter: 'error' as const },
] as const
</script>

<template>
  <div class="gap-3 grid grid-cols-3 md:grid-cols-6">
    <button
      v-for="card in STAT_CARDS"
      :key="card.key"
      type="button"
      class="p-3 rounded-md bg-muted/40 text-left transition-colors hover:bg-muted/70 cursor-pointer"
      :class="{ 'ring-2 ring-primary/60': activeFilter === card.filter }"
      :title="`只看「${card.label}」实例`"
      @click="emit('select', card.filter)"
    >
      <NStatistic :label="card.label" tabular-nums>
        <template #default>
          <span
            class="text-lg font-semibold"
            :class="{
              'text-emerald-600 dark:text-emerald-400': card.key === 'running',
              'text-sky-600 dark:text-sky-400': card.key === 'installing',
              'text-slate-600 dark:text-slate-300': card.key === 'stopped' || card.key === 'pendingInstall',
              'text-red-600 dark:text-red-400': card.key === 'error',
            }"
          >
            {{ counts[card.key] }}
          </span>
        </template>
      </NStatistic>
    </button>
  </div>
</template>
