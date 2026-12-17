<script setup lang="ts">
import type { DataTableColumns, PaginationProps } from 'naive-ui'
import type { SteamModListMeta, SteamModListQueryResultItem, SteamModSort } from '@/api/modules/mod'
import AdminListToolbar from '@/components/AdminListToolbar.vue'
import { NAlert, NButton, NCheckbox, NDataTable, NEmpty, NImage, NPagination, NRate, NSelect, NTag } from 'naive-ui'
import { computed, h } from 'vue'
import { renderModRating, resolveMarketRowStatus, resolveSteamOfflineHint } from '../modDisplayHelpers'
import { renderModPreview } from '../modPreview'

defineOptions({
  name: 'ModMarketTab',
})

const props = defineProps<{
  hasSelectedInstance: boolean
  isMobileMode: boolean
  loading: boolean
  loadError: string | null
  meta: SteamModListMeta | null
  metaText: string
  connectionTitle: string
  connectionDescription: string
  emptyDescription: string
  sourceUrl: string
  pagingSummary: string
  mods: SteamModListQueryResultItem[]
  keyword: string
  sort: SteamModSort
  trendDays: number
  page: number
  resolvedPageCount: number
  pagination: PaginationProps
  unsubscribingIds: Set<string>
  isPendingWorkshop: (workshopId: string) => boolean
  pendingDownloadLabel: (workshopId: string) => string
  checkedRowKeys: Array<string | number>
  batchMutationRunning: boolean
  batchActionLocked: boolean
  batchBusyIds: ReadonlySet<string>
  batchSelectedCount: number
  batchProgress: { processed: number, total: number } | null
  isRowSelectable: (row: SteamModListQueryResultItem) => boolean
}>()

const emit = defineEmits<{
  'update:keyword': [value: string]
  'update:sort': [value: SteamModSort]
  'update:trendDays': [value: number]
  'update:checkedRowKeys': [keys: Array<string | number>]
  search: [resetPage: boolean]
  reset: []
  pageChange: [page: number]
  openProxyHelp: []
  install: [row: SteamModListQueryResultItem]
  retry: [row: SteamModListQueryResultItem]
  unsubscribe: [row: SteamModListQueryResultItem]
  detail: [workshopId: string]
  runBatchSubscribe: []
}>()

const { auth: hasPermission } = useAppAuth()

const isTrendSort = computed(() => props.sort === 'trend')
const hasKeyword = computed(() => Boolean(props.keyword.trim()))
const selectableRows = computed(() => props.mods.filter(row => props.isRowSelectable(row)))
const allRowsSelected = computed(() =>
  selectableRows.value.length > 0 && selectableRows.value.every(row => props.checkedRowKeys.includes(row.workshopId)),
)
const someRowsSelected = computed(() =>
  props.checkedRowKeys.length > 0 && !allRowsSelected.value,
)

const sortOptions = computed(() => [
  { label: '最热门', value: 'trend' as const },
  { label: '最新', value: 'mostrecent' as const },
  { label: '相关性', value: 'relevance' as const, disabled: !hasKeyword.value },
  { label: '最多订阅', value: 'totaluniquesubscribers' as const },
])

const trendDaysOptions = [
  { label: '今天', value: 1 },
  { label: '一周', value: 7 },
  { label: '30 天', value: 30 },
  { label: '三个月', value: 90 },
  { label: '半年', value: 180 },
  { label: '一年', value: 365 },
  { label: '有史以来', value: -1 },
]

function resolveStatus(row: SteamModListQueryResultItem) {
  return resolveMarketRowStatus(row, props.isPendingWorkshop)
}

function canSelect(row: SteamModListQueryResultItem): boolean {
  return !props.batchActionLocked
    && !props.batchBusyIds.has(row.workshopId)
    && props.isRowSelectable(row)
}

function selectRow(workshopId: string, selected: boolean) {
  if (props.batchActionLocked) return
  const next = selected
    ? [...new Set([...props.checkedRowKeys, workshopId])]
    : props.checkedRowKeys.filter(key => key !== workshopId)
  emit('update:checkedRowKeys', next)
}

function selectAllRows(selected: boolean) {
  if (props.batchActionLocked) return
  emit('update:checkedRowKeys', selected ? selectableRows.value.map(row => row.workshopId) : [])
}

function statusLabel(row: SteamModListQueryResultItem): string {
  const status = resolveStatus(row)
  if (status === 'pending') return props.pendingDownloadLabel(row.workshopId)
  if (status === 'failed') return '下载失败'
  if (status === 'ready') return '已订阅'
  return '未订阅'
}

function statusType(row: SteamModListQueryResultItem): 'default' | 'success' | 'warning' | 'error' {
  const status = resolveStatus(row)
  if (status === 'pending') return 'warning'
  if (status === 'failed') return 'error'
  if (status === 'ready') return 'success'
  return 'default'
}

function actionLabel(row: SteamModListQueryResultItem): string {
  const status = resolveStatus(row)
  if (row.installed || status === 'ready') return '取消订阅'
  if (props.isPendingWorkshop(row.workshopId)) return props.pendingDownloadLabel(row.workshopId)
  if (status === 'pending') return '下载'
  return status === 'failed' ? '重试' : '订阅'
}

function isUnsubscribeAction(row: SteamModListQueryResultItem): boolean {
  const status = resolveStatus(row)
  return Boolean(row.installed || status === 'ready')
}

function unsubscribeDisabled(row: SteamModListQueryResultItem): boolean {
  return !props.hasSelectedInstance
    || props.batchActionLocked
    || props.batchBusyIds.has(row.workshopId)
    || props.unsubscribingIds.has(row.workshopId)
    || props.isPendingWorkshop(row.workshopId)
}

function actionDisabled(row: SteamModListQueryResultItem): boolean {
  if (props.batchActionLocked || props.batchBusyIds.has(row.workshopId)) {
    return true
  }
  if (unsubscribeDisabled(row)) {
    return true
  }
  if (!isUnsubscribeAction(row) && row.blacklisted) {
    return true
  }
  return false
}

function handleAction(row: SteamModListQueryResultItem) {
  if (actionDisabled(row)) return
  const status = resolveStatus(row)
  if (row.installed || status === 'ready') {
    emit('unsubscribe', row)
    return
  }
  if (row.blacklisted) {
    return
  }
  if (status === 'failed' || status === 'pending') {
    emit('retry', row)
    return
  }
  emit('install', row)
}

function renderStatusTag(row: SteamModListQueryResultItem) {
  const status = resolveStatus(row)
  const baseTag = !status
    ? h(NTag, { size: 'small', bordered: false, type: 'default' }, { default: () => '未订阅' })
    : status === 'pending'
      ? h(NTag, { size: 'small', bordered: false, type: 'warning' }, { default: () => props.pendingDownloadLabel(row.workshopId) })
      : status === 'failed'
        ? h(NTag, { size: 'small', bordered: false, type: 'error' }, { default: () => '已订阅 · 下载失败' })
        : h(NTag, { size: 'small', bordered: false, type: 'success' }, { default: () => '已订阅' })
  if (!row.blacklisted) {
    return baseTag
  }
  const blacklistTag = h(
    NTag,
    {
      size: 'small',
      bordered: false,
      type: 'error',
      title: row.blacklistReason ? `禁用原因：${row.blacklistReason}` : '全局黑名单已禁用',
    },
    { default: () => '全局禁用' },
  )
  return h('div', { class: 'flex flex-wrap items-center gap-1' }, [blacklistTag, baseTag])
}

const marketColumns = computed<DataTableColumns<SteamModListQueryResultItem>>(() => [
  {
    type: 'selection',
    width: 40,
    disabled: row => !canSelect(row),
  },
  {
    title: 'Mod',
    key: 'title',
    minWidth: 280,
    render: row => h('div', { class: 'flex min-w-0 items-start gap-3' }, [
      row.previewImage ? renderModPreview(row.previewImage) : null,
      h('div', { class: 'min-w-0 space-y-1' }, [
        h('span', { class: 'block break-words font-medium' }, row.title),
        h('span', { class: 'block font-mono text-xs text-muted-foreground' }, `ID ${row.workshopId}`),
        ...(row.rating != null ? [renderModRating(row.rating)] : []),
      ]),
    ]),
  },
  {
    title: '状态',
    key: 'subscribeStatus',
    width: 140,
    render: row => renderStatusTag(row),
  },
  {
    title: '操作',
    key: 'actions',
    width: 260,
    render: row => h('div', { class: 'flex items-center gap-3' }, [
      ...(hasPermission('mod:install')
        ? [h(
            NButton,
            {
              size: 'tiny',
              type: row.subscribeStatus === 'failed' ? 'primary' : (row.installed ? 'default' : 'primary'),
              disabled: actionDisabled(row),
              loading: props.unsubscribingIds.has(row.workshopId),
              class: 'min-w-[4.5rem]',
              onClick: () => handleAction(row),
            },
            { default: () => actionLabel(row) },
          )]
        : []),
      ...(resolveStatus(row) === 'failed' && hasPermission('mod:install')
        ? [h(NButton, {
            size: 'tiny',
            disabled: unsubscribeDisabled(row),
            loading: props.unsubscribingIds.has(row.workshopId),
            onClick: () => emit('unsubscribe', row),
          }, { default: () => '取消订阅' })]
        : []),
      h(
        NButton,
        {
          size: 'tiny',
          text: true,
          disabled: !props.hasSelectedInstance,
          onClick: () => emit('detail', row.workshopId),
        },
        { default: () => '详情' },
      ),
    ]),
  },
])
</script>

<template>
  <div class="min-w-0 space-y-3">
    <NAlert v-if="connectionTitle" :title="connectionTitle" type="warning" :bordered="false" role="status">
      <p v-if="loadError">{{ loadError }}</p>
      <p v-else-if="meta?.offline && mods.length > 0">{{ resolveSteamOfflineHint(meta) }}</p>
      <p v-else>{{ connectionDescription || '暂时无法读取市场，可重试或查看连接帮助。' }}</p>
      <div class="mt-2 flex flex-wrap gap-2">
        <NButton size="small" :loading="loading" :disabled="!hasSelectedInstance || batchActionLocked" @click="emit('search', false)">
          重试
        </NButton>
        <NButton size="small" @click="emit('openProxyHelp')">
          代理配置说明
        </NButton>
      </div>
    </NAlert>

    <AdminListToolbar
      :keyword="keyword"
      keyword-placeholder="按名称搜索 Mod"
      :search-loading="loading"
      :disable-search-loading="loading"
      :reset-disabled="!keyword && sort === 'trend' && trendDays === 7"
      :disabled="batchActionLocked"
      @update:keyword="emit('update:keyword', $event)"
      @search="emit('search', true)"
      @reset="emit('reset')"
    >
      <template #filters>
        <NSelect
          :value="sort"
          class="w-36"
          :options="sortOptions"
          :disabled="batchActionLocked"
          aria-label="市场排序"
          @update:value="emit('update:sort', $event)"
        />
        <NSelect
          :value="trendDays"
          class="w-36"
          :disabled="!isTrendSort || batchActionLocked"
          :options="trendDaysOptions"
          aria-label="热度时间范围"
          @update:value="emit('update:trendDays', $event)"
        />
      </template>
      <template #actions>
        <NButton size="small" :loading="loading" :disabled="!hasSelectedInstance || batchActionLocked" @click="emit('search', false)">
          刷新列表
        </NButton>
      </template>
    </AdminListToolbar>

    <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      <span v-if="pagingSummary">{{ pagingSummary }}</span>
      <span v-if="metaText">{{ metaText }}</span>
      <span v-if="sourceUrl">数据来源：<a :href="sourceUrl" target="_blank" rel="noopener noreferrer" class="underline">Steam Workshop</a></span>
    </div>

    <div
      v-if="hasPermission('mod:install') && (checkedRowKeys.length > 0 || batchMutationRunning)"
      class="flex flex-wrap items-center gap-2"
      role="group"
      aria-label="批量订阅"
    >
      <span v-if="batchMutationRunning && batchProgress" role="status" class="text-sm text-muted-foreground">
        正在批量订阅… {{ batchProgress.processed }} / {{ batchProgress.total }}
      </span>
      <span v-else class="text-sm text-muted-foreground">已选 {{ checkedRowKeys.length }} 项</span>
      <NButton
        size="small"
        type="primary"
        secondary
        :loading="batchMutationRunning"
        :disabled="batchMutationRunning || batchActionLocked || batchSelectedCount === 0"
        @click="emit('runBatchSubscribe')"
      >
        {{ batchMutationRunning ? '批量订阅中…' : `批量订阅 (${batchSelectedCount})` }}
      </NButton>
    </div>

    <NDataTable
      v-if="!isMobileMode && (!connectionTitle || mods.length > 0)"
      :bordered="false"
      :single-line="false"
      :columns="marketColumns"
      :data="mods"
      :loading="loading"
      :pagination="pagination"
      :row-key="(row: SteamModListQueryResultItem) => row.workshopId"
      :checked-row-keys="checkedRowKeys"
      class="dst-mod-table"
      max-height="max(320px, calc(var(--g-main-content-height) - 300px))"
      remote
      @update:checked-row-keys="emit('update:checkedRowKeys', $event)"
    >
      <template #empty>
        <NEmpty size="large" :description="emptyDescription" />
      </template>
    </NDataTable>

    <div v-else-if="isMobileMode" class="space-y-3" :aria-busy="loading">
      <div v-if="mods.length && hasPermission('mod:install')" class="flex items-center gap-3">
        <NCheckbox
          :checked="allRowsSelected"
          :indeterminate="someRowsSelected"
          :disabled="batchActionLocked || selectableRows.length === 0"
          @update:checked="selectAllRows"
        >
          全选
        </NCheckbox>
        <span v-if="checkedRowKeys.length" class="text-sm text-muted-foreground">已选 {{ checkedRowKeys.length }} 项</span>
      </div>
      <NEmpty v-if="!loading && mods.length === 0 && !connectionTitle" size="small" :description="emptyDescription" />
      <p v-if="loading && mods.length === 0" role="status" class="py-6 text-center text-sm text-muted-foreground">
        正在加载市场…
      </p>
      <article v-for="mod in mods" :key="mod.workshopId" class="min-w-0 rounded-lg border border-border bg-card p-3 space-y-3">
        <div class="flex gap-3">
          <NCheckbox
            v-if="hasPermission('mod:install')"
            :checked="checkedRowKeys.includes(mod.workshopId)"
            :disabled="!canSelect(mod)"
            :aria-label="'选择 ' + mod.title"
            class="mt-1 shrink-0"
            @update:checked="selectRow(mod.workshopId, $event)"
          />
          <NImage
            v-if="mod.previewImage"
            :src="mod.previewImage"
            width="56"
            height="56"
            object-fit="cover"
            :alt="mod.title"
            lazy
            class="shrink-0 rounded"
          />
          <div class="min-w-0 flex-1">
            <h2 class="break-words text-sm font-medium">{{ mod.title }}</h2>
            <p class="mt-1 font-mono text-xs text-muted-foreground">ID {{ mod.workshopId }}</p>
            <NRate v-if="mod.rating != null" class="mt-1" readonly allow-half size="small" :value="mod.rating" />
          </div>
          <div class="flex flex-col items-end gap-1">
            <NTag
              v-if="mod.blacklisted"
              size="small"
              :bordered="false"
              type="error"
              :title="mod.blacklistReason ? `禁用原因：${mod.blacklistReason}` : '全局黑名单已禁用'"
            >
              全局禁用
            </NTag>
            <NTag size="small" :bordered="false" :type="statusType(mod)">{{ statusLabel(mod) }}</NTag>
          </div>
        </div>
        <div class="flex flex-wrap gap-2">
          <NButton
            v-if="hasPermission('mod:install')"
            size="small"
            type="primary"
            secondary
            :loading="unsubscribingIds.has(mod.workshopId)"
            :disabled="actionDisabled(mod)"
            @click="handleAction(mod)"
          >
            {{ actionLabel(mod) }}
          </NButton>
          <NButton
            v-if="resolveStatus(mod) === 'failed' && hasPermission('mod:install')"
            size="small"
            :loading="unsubscribingIds.has(mod.workshopId)"
            :disabled="unsubscribeDisabled(mod)"
            @click="emit('unsubscribe', mod)"
          >
            取消订阅
          </NButton>
          <NButton size="small" :disabled="!hasSelectedInstance" @click="emit('detail', mod.workshopId)">
            详情
          </NButton>
        </div>
      </article>
      <NPagination
        v-if="resolvedPageCount > 1"
        :page="page"
        :page-count="resolvedPageCount"
        :disabled="loading || batchActionLocked"
        simple
        class="justify-center py-2"
        @update:page="emit('pageChange', $event)"
      />
    </div>
  </div>
</template>
