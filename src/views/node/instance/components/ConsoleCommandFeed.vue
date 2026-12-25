<script setup lang="ts">
import type { ConsoleExecuteWorldResultDto } from '@/api/modules/instance'
import { NButton, NCollapse, NCollapseItem, NTag, NTooltip } from 'naive-ui'
import { computed, nextTick, ref, watch } from 'vue'
import type { ConsoleFavoriteItem } from '../consoleCommands'
import type { ConsoleCommandHistoryRecord } from '../consoleHistoryStorage'
import { formatDateTime } from '../utils'

defineOptions({
  name: 'ConsoleCommandFeed',
})

const props = defineProps<{
  records: readonly ConsoleCommandHistoryRecord[]
  running: boolean
  favorites: readonly ConsoleFavoriteItem[]
}>()

const emit = defineEmits<{
  clear: []
  refill: [record: ConsoleCommandHistoryRecord]
  rerun: [record: ConsoleCommandHistoryRecord]
  favoriteRecord: [record: ConsoleCommandHistoryRecord]
}>()

const { auth: hasPermission } = useAppAuth()
const canCommand = computed(() => hasPermission('console:command'))

const viewportRef = ref<HTMLElement | null>(null)

function isRecordFavorited(record: ConsoleCommandHistoryRecord): boolean {
  if (record.commandId) {
    return props.favorites.some(fav => fav.kind === 'builtin' && fav.commandId === record.commandId)
  }
  return props.favorites.some(fav => fav.kind === 'custom' && fav.command === record.command)
}

function statusMeta(result: ConsoleExecuteWorldResultDto): { label: string, type: 'success' | 'error' | 'warning' | 'info' | 'default' } {
  switch (result.status) {
    case 'ok':
      return { label: '执行成功', type: 'success' }
    case 'error':
      return { label: '执行失败', type: 'error' }
    case 'timeout':
      return { label: '未收到回执', type: 'warning' }
    case 'sent':
    default:
      return { label: '已发送', type: 'info' }
  }
}

function scrollToBottom() {
  void nextTick(() => {
    const el = viewportRef.value
    if (el) {
      el.scrollTop = el.scrollHeight
    }
  })
}

watch(
  () => `${props.records.length}:${props.records.at(-1)?.id ?? ''}:${props.records.at(-1)?.pending ? 1 : 0}`,
  () => scrollToBottom(),
)

defineExpose({
  scrollToBottom,
})
</script>

<template>
  <div class="flex flex-col gap-2">
    <div class="flex items-center justify-between gap-2 text-xs text-muted-foreground">
      <span>执行记录（本机保存最近 {{ records.length }} / 50 条）</span>
      <div class="flex items-center gap-2">
        <NButton
          v-if="records.length > 0"
          quaternary
          size="tiny"
          @click="emit('clear')"
        >
          清空记录
        </NButton>
      </div>
    </div>

    <div
      ref="viewportRef"
      class="h-[min(46vh,440px)] overflow-y-auto rounded-lg border border-border bg-background/40 p-3"
    >
      <div
        v-if="records.length === 0"
        class="flex h-full flex-col items-center justify-center gap-1.5 px-4 py-8 text-center"
      >
        <p class="m-0 text-sm font-medium text-foreground">
          还没有执行记录
        </p>
        <p class="m-0 text-xs text-muted-foreground">
          输入 <code class="rounded bg-muted px-1 py-0.5 font-mono">/</code> 搜索中文指令，或点下方常用快捷操作
        </p>
      </div>

      <div v-else class="space-y-2.5">
        <div
          v-for="record in records"
          :key="record.id"
          class="rounded-lg border border-border bg-card px-3 py-2.5"
        >
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex flex-wrap items-center gap-2">
                <span class="break-words text-sm font-medium text-foreground dst-emoji-text">
                  {{ record.title }}
                </span>
                <NTag size="tiny" :bordered="false">
                  {{ record.targetLabel }}
                </NTag>
              </div>
              <div class="text-[11px] text-muted-foreground">
                {{ formatDateTime(record.at) }}
              </div>
            </div>
            <div class="flex shrink-0 items-center gap-1">
              <NTooltip>
                <template #trigger>
                  <NButton
                    quaternary
                    circle
                    size="tiny"
                    aria-label="填入输入框"
                    @click="emit('refill', record)"
                  >
                    <FaIcon name="i-lucide:corner-down-left" class="size-3.5" />
                  </NButton>
                </template>
                填入输入框
              </NTooltip>
              <NTooltip v-if="canCommand">
                <template #trigger>
                  <NButton
                    quaternary
                    circle
                    size="tiny"
                    aria-label="再次执行"
                    :disabled="!running || record.pending"
                    @click="emit('rerun', record)"
                  >
                    <FaIcon name="i-lucide:rotate-cw" class="size-3.5" />
                  </NButton>
                </template>
                再次执行
              </NTooltip>
              <NTooltip>
                <template #trigger>
                  <NButton
                    quaternary
                    circle
                    size="tiny"
                    :aria-label="isRecordFavorited(record) ? '已收藏' : '收藏到我的常用'"
                    @click="emit('favoriteRecord', record)"
                  >
                    <FaIcon
                      :name="isRecordFavorited(record) ? 'i-ri:star-fill' : 'i-ri:star-line'"
                      class="size-3.5"
                      :class="isRecordFavorited(record) ? 'text-amber-500' : ''"
                    />
                  </NButton>
                </template>
                {{ isRecordFavorited(record) ? '已收藏' : '收藏到我的常用' }}
              </NTooltip>
            </div>
          </div>

          <div class="mt-2 space-y-1.5">
            <div
              v-if="record.pending"
              class="flex items-center gap-2 rounded-md bg-muted/50 px-2.5 py-1.5 text-xs"
            >
              <NTag size="tiny" type="info" :bordered="false">
                执行中
              </NTag>
              <span class="text-muted-foreground">正在等待游戏回执…</span>
            </div>
            <div
              v-for="item in record.results"
              :key="`${record.id}:${item.worldId}`"
              class="flex flex-wrap items-start gap-2 rounded-md px-2.5 py-1.5 text-xs"
              :class="item.status === 'error' ? 'bg-rose-500/10' : item.status === 'timeout' ? 'bg-amber-500/10' : 'bg-muted/40'"
            >
              <NTag size="tiny" :type="statusMeta(item).type" :bordered="false" class="shrink-0">
                {{ statusMeta(item).label }}
              </NTag>
              <span class="shrink-0 font-medium text-muted-foreground">
                [{{ item.worldName }}]
              </span>
              <span
                class="min-w-0 flex-1 whitespace-pre-wrap break-words dst-emoji-text"
                :class="item.status === 'error' ? 'text-rose-500 dark:text-rose-300' : 'text-foreground'"
              >
                {{ item.friendlyMessage }}
              </span>
              <span class="shrink-0 font-mono text-[11px] text-muted-foreground">
                {{ item.durationMs }}ms
              </span>
            </div>
          </div>

          <NCollapse class="mt-2" display-directive="show">
            <NCollapseItem title="查看代码与原始输出" :name="record.id">
              <div class="space-y-2 rounded-md bg-zinc-950 p-2.5 font-mono text-[11px] leading-5 text-zinc-200">
                <div>
                  <div class="mb-0.5 text-zinc-500">发送指令</div>
                  <div class="whitespace-pre-wrap break-all dst-emoji-mono">{{ record.command }}</div>
                </div>
                <template v-for="item in record.results" :key="`raw:${record.id}:${item.worldId}`">
                  <div v-if="item.output || item.rawError" class="border-t border-zinc-800 pt-1.5">
                    <div class="mb-0.5 text-zinc-500">[{{ item.worldName }}] {{ item.rawError ? '原始错误' : '原始输出' }}</div>
                    <div
                      class="whitespace-pre-wrap break-all dst-emoji-mono"
                      :class="item.rawError ? 'text-rose-300' : 'text-zinc-100'"
                    >
                      {{ item.rawError || item.output }}
                    </div>
                  </div>
                </template>
              </div>
            </NCollapseItem>
          </NCollapse>
        </div>
      </div>
    </div>
  </div>
</template>
