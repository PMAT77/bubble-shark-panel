<script setup lang="ts">
import type { DataTableColumns } from 'naive-ui'
import type { ModDownloadQueueDto, ModItemDto } from '@/api/modules/mod'
import type { ModInstalledBatchAction } from '../modBatchActions'
import { MOD_INSTALL_STATUS } from '@/constants/statusDictionary'
import { GripVertical } from 'lucide-vue-next'
import { NAlert, NButton, NCheckbox, NDataTable, NEmpty, NImage, NRate, NTag } from 'naive-ui'
import { computed, h } from 'vue'
import { batchActionLabel } from '../modBatchActions'
import { formatModCheckedAt, isModNameIdentified, modUpdateLabel, modUpdateTooltip, renderModRating } from '../modDisplayHelpers'
import { renderModPreview } from '../modPreview'
import ModEnabledControl from './ModEnabledControl.vue'
import SubscribedModActions from './SubscribedModActions.vue'
import SubscribedModStatus from './SubscribedModStatus.vue'

defineOptions({
  name: 'SubscribedModsTab',
})

const props = defineProps<{
  selectedInstanceId: string
  hasSelectedInstance: boolean
  isMobileMode: boolean
  loading: boolean
  checkingUpdates: boolean
  batchUpdating: boolean
  queueActionPending: boolean
  retryingFailedMods: boolean
  installedMods: ModItemDto[]
  checkedRowKeys: Array<string | number>
  downloadingCount: number
  downloadQueue: ModDownloadQueueDto | null
  queueControl: { action: 'start' | 'pause', label: string, disabled: boolean } | null
  updatableCount: number
  selectedUpdatableCount: number
  lastUpdateCheckedAt: string
  summary: { ready: number, pending: number, failed: number, outdated: number, unidentified: number }
  modCheckHint: string | null
  unsubscribingIds: Set<string>
  isPendingWorkshop: (workshopId: string) => boolean
  pendingDownloadLabel: (workshopId: string) => string
  isModUpdatable: (mod: ModItemDto) => boolean
  canRedownloadMod: (mod: ModItemDto) => boolean
  canDragMod: (mod: ModItemDto) => boolean
  runningBatchAction: ModInstalledBatchAction | null
  batchProgress: { processed: number, total: number } | null
  batchSelectedCounts: Record<ModInstalledBatchAction, number>
  batchBusyIds: ReadonlySet<string>
  batchActionBlocked: boolean
  rowProps: (row: ModItemDto) => Record<string, unknown>
  hasProgressClass: (workshopId: string) => boolean
  bindProgressSurface: (element: unknown) => void
  bindTableRef: (element: unknown) => void
  bindCardsRef: (element: unknown) => void
}>()

const emit = defineEmits<{
  'update:checkedRowKeys': [keys: Array<string | number>]
  batchAction: [action: ModInstalledBatchAction]
  checkUpdates: []
  updateAll: []
  updateSelected: []
  queueAction: [action: 'start' | 'pause']
  retryAllFailed: []
  refresh: []
  toggleMod: [mod: ModItemDto]
  retryMod: [mod: ModItemDto]
  updateMod: [mod: ModItemDto]
  configureMod: [mod: ModItemDto]
  openLocalImport: []
  unsubscribeMod: [mod: ModItemDto]
  togglePin: [mod: ModItemDto]
  openVersionHistory: [mod: ModItemDto]
  openAutoUpdate: []
  detail: [workshopId: string]
  sortKeydown: [event: KeyboardEvent, mod: ModItemDto]
}>()

const { auth: hasPermission } = useAppAuth()

const pendingStatusLabel = '未就绪'
const batchLocked = computed(() => props.batchActionBlocked || props.runningBatchAction !== null)

const emptyDescription = computed(() => {
  if (!props.selectedInstanceId) return '请先选择实例'
  if (props.downloadingCount > 0) return '订阅的 Mod 下载中，完成后会出现在列表里'
  return '暂无已订阅 Mod'
})

const allModsSelected = computed(() =>
  props.installedMods.length > 0 && props.installedMods.every(mod => props.checkedRowKeys.includes(mod.workshopId)),
)

function selectMod(workshopId: string, selected: boolean) {
  if (batchLocked.value) return
  const next = selected
    ? [...new Set([...props.checkedRowKeys, workshopId])]
    : props.checkedRowKeys.filter(key => key !== workshopId)
  emit('update:checkedRowKeys', next)
}

function selectAllMods(selected: boolean) {
  if (batchLocked.value) return
  emit('update:checkedRowKeys', selected ? props.installedMods.map(mod => mod.workshopId) : [])
}

function subscribedStatusLabel(row: ModItemDto): string {
  if (row.installStatus === 'pending' || props.isPendingWorkshop(row.workshopId)) {
    return props.pendingDownloadLabel(row.workshopId)
  }
  if (row.installStatus === 'failed') {
    return MOD_INSTALL_STATUS.failed.label
  }
  return MOD_INSTALL_STATUS.ready.label
}

function subscribedStatusType(row: ModItemDto): 'success' | 'warning' | 'error' {
  if (props.downloadQueue?.items.some(item => item.workshopId === row.workshopId && item.phase === 'failed')) return 'error'
  if (row.installStatus === 'pending' || props.isPendingWorkshop(row.workshopId)) return 'warning'
  return row.installStatus === 'failed' ? 'error' : 'success'
}

function statusProps(row: ModItemDto) {
  return {
    name: row.name,
    label: subscribedStatusLabel(row),
    tone: subscribedStatusType(row),
    version: modUpdateLabel(row),
    versionHint: modUpdateTooltip(row),
  }
}

function enabledProps(row: ModItemDto) {
  return {
    name: row.name,
    ready: row.installStatus === 'ready',
    enabled: row.enabled,
    disabled: !props.hasSelectedInstance || props.batchBusyIds.has(row.workshopId) || batchLocked.value || props.isPendingWorkshop(row.workshopId) || props.unsubscribingIds.has(row.workshopId) || Boolean(row.blacklisted),
    loading: props.unsubscribingIds.has(row.workshopId),
    blacklisted: row.blacklisted,
    blacklistReason: row.blacklistReason,
    onToggle: () => emit('toggleMod', row),
  }
}

function actionsProps(row: ModItemDto) {
  return {
    name: row.name,
    status: row.installStatus,
    disabled: !props.hasSelectedInstance || props.batchBusyIds.has(row.workshopId) || batchLocked.value,
    pending: props.isPendingWorkshop(row.workshopId),
    unsubscribing: props.unsubscribingIds.has(row.workshopId),
    updatable: props.isModUpdatable(row),
    redownloadable: props.canRedownloadMod(row),
    blacklisted: row.blacklisted,
    pinned: row.pinned,
    onRetry: () => emit('retryMod', row),
    onUpdate: () => emit('updateMod', row),
    onConfigure: () => emit('configureMod', row),
    onImport: () => emit('openLocalImport'),
    onUnsubscribe: () => emit('unsubscribeMod', row),
    onTogglePin: () => emit('togglePin', row),
    onHistory: () => emit('openVersionHistory', row),
    onDetail: () => emit('detail', row.workshopId),
  }
}

const columns: DataTableColumns<ModItemDto> = [
  { type: 'selection', width: 40, disabled: () => batchLocked.value },
  {
    title: '顺序',
    key: 'loadOrder',
    width: 56,
    render: row => hasPermission('mod:toggle')
      ? h('button', {
          type: 'button',
          class: 'mod-sort-handle',
          disabled: !props.canDragMod(row),
          'aria-label': `调整 ${row.name} 的加载顺序`,
          title: '拖动调整加载顺序，也可使用上下方向键',
          onKeydown: (event: KeyboardEvent) => emit('sortKeydown', event, row),
        }, [h(GripVertical, { size: 16, 'aria-hidden': true })])
      : String(row.loadOrder + 1),
  },
  {
    title: 'Mod',
    key: 'name',
    minWidth: 260,
    render: row => h('div', { class: 'flex min-w-0 items-start gap-3' }, [
      row.previewImage ? renderModPreview(row.previewImage) : null,
      h('div', { class: 'min-w-0 space-y-1' }, [
        h('span', { class: 'block break-words font-medium' }, row.name),
        ...(!isModNameIdentified(row) ? [h(NTag, { size: 'tiny', bordered: false, type: 'warning' }, { default: () => '未识别名称' })] : []),
        ...(row.pinned ? [h(NTag, { size: 'tiny', bordered: false, type: 'info', title: '已锁定当前版本，自动更新时跳过' }, { default: () => '已钉版' })] : []),
        ...(row.blacklisted ? [h(NTag, { size: 'tiny', bordered: false, type: 'error', title: row.blacklistReason ? `禁用原因：${row.blacklistReason}` : '全局黑名单已禁用' }, { default: () => row.blacklistReason ? `全局禁用：${row.blacklistReason}` : '全局禁用' })] : []),
        h('span', { class: 'block text-xs text-muted-foreground font-mono' }, `ID ${row.workshopId}`),
        ...(row.rating != null ? [renderModRating(row.rating)] : []),
      ]),
    ]),
  },
  { title: '状态', key: 'status', width: 200, render: row => h(SubscribedModStatus, statusProps(row)) },
  { title: '启用', key: 'enabled', width: 90, render: row => h(ModEnabledControl, enabledProps(row)) },
  { title: '操作', key: 'actions', width: 210, render: row => h(SubscribedModActions, actionsProps(row)) },
]
</script>

<template>
  <div :ref="bindProgressSurface" class="task-progress-surface min-w-0 space-y-3">
    <div class="flex flex-wrap items-center gap-2">
      <NButton size="small" :loading="checkingUpdates" :disabled="!hasSelectedInstance || installedMods.length === 0 || batchLocked" @click="emit('checkUpdates')">
        检查更新
      </NButton>
      <NButton v-if="hasSelectedInstance" size="small" secondary :disabled="batchLocked" @click="emit('openAutoUpdate')">
        自动更新设置
      </NButton>
      <NButton
        v-if="hasPermission('mod:install') && updatableCount > 0"
        size="small"
        type="primary"
        secondary
        :loading="batchUpdating"
        :disabled="batchLocked"
        @click="emit('updateAll')"
      >
        全部更新 ({{ updatableCount }})
      </NButton>
      <NButton
        v-if="checkedRowKeys.length > 0 && hasPermission('mod:install')"
        size="small"
        secondary
        :loading="batchUpdating"
        :disabled="batchLocked || selectedUpdatableCount === 0"
        @click="emit('updateSelected')"
      >
        更新选中 ({{ selectedUpdatableCount }})
      </NButton>
      <template v-if="checkedRowKeys.length > 0">
        <NButton
          v-if="hasPermission('mod:install')"
          size="small"
          type="error"
          secondary
          :loading="runningBatchAction === 'unsubscribe'"
          :disabled="batchLocked || batchSelectedCounts.unsubscribe === 0"
          @click="emit('batchAction', 'unsubscribe')"
        >
          批量取消订阅 ({{ batchSelectedCounts.unsubscribe }})
        </NButton>
        <NButton
          v-if="hasPermission('mod:toggle')"
          size="small"
          secondary
          :loading="runningBatchAction === 'enable'"
          :disabled="batchLocked || batchSelectedCounts.enable === 0"
          @click="emit('batchAction', 'enable')"
        >
          批量启用 ({{ batchSelectedCounts.enable }})
        </NButton>
        <NButton
          v-if="hasPermission('mod:toggle')"
          size="small"
          secondary
          :loading="runningBatchAction === 'disable'"
          :disabled="batchLocked || batchSelectedCounts.disable === 0"
          @click="emit('batchAction', 'disable')"
        >
          批量停用 ({{ batchSelectedCounts.disable }})
        </NButton>
      </template>
      <NButton
        v-if="queueControl && hasPermission('mod:install')"
        size="small"
        :type="queueControl.action === 'start' ? 'primary' : 'default'"
        secondary
        :loading="queueActionPending || queueControl.disabled"
        :disabled="batchLocked || queueActionPending || queueControl.disabled"
        :aria-label="queueControl.label"
        @click="emit('queueAction', queueControl.action)"
      >
        {{ queueControl.label }}
      </NButton>
      <NButton
        v-if="(downloadQueue?.retryableFailedCount ?? 0) > 0 && hasPermission('mod:install')"
        size="small"
        type="warning"
        secondary
        :loading="retryingFailedMods"
        :disabled="batchLocked"
        @click="emit('retryAllFailed')"
      >
        重试全部失败 ({{ downloadQueue?.retryableFailedCount ?? 0 }})
      </NButton>
      <NButton size="small" class="ml-auto" :disabled="!hasSelectedInstance || batchLocked" :loading="loading" @click="emit('refresh')">
        刷新
      </NButton>
    </div>

    <div class="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground" role="status">
      <span v-if="runningBatchAction && batchProgress" class="font-medium text-foreground">
        正在{{ batchActionLabel(runningBatchAction) }}… {{ batchProgress.processed }} / {{ batchProgress.total }}
      </span>
      <span>
        就绪 {{ summary.ready }}
        <template v-if="summary.pending"> · {{ pendingStatusLabel }} {{ summary.pending }}</template>
        <template v-if="summary.failed"> · 失败 {{ summary.failed }}</template>
      </span>
      <span v-if="lastUpdateCheckedAt">上次检查 {{ formatModCheckedAt(lastUpdateCheckedAt) }}</span>
      <span class="text-sm">开关与加载顺序的改动需重启实例后生效。</span>
    </div>
    <p v-if="modCheckHint" class="text-sm text-muted-foreground">{{ modCheckHint }}</p>
    <NAlert v-if="downloadQueue?.warnings.length" type="warning" :bordered="false">
      <p v-for="warning in downloadQueue.warnings" :key="warning">{{ warning }}</p>
    </NAlert>

    <NDataTable
      v-if="!isMobileMode"
      :key="'subscribed-' + selectedInstanceId"
      :ref="bindTableRef"
      :bordered="false"
      :single-line="false"
      :columns="columns"
      :data="installedMods"
      :loading="loading"
      :pagination="false"
      :row-key="(row: ModItemDto) => row.workshopId"
      :row-props="rowProps"
      :checked-row-keys="checkedRowKeys"
      class="dst-mod-table"
      max-height="max(320px, calc(var(--g-main-content-height) - 300px))"
      @update:checked-row-keys="emit('update:checkedRowKeys', $event)"
    >
      <template #empty>
        <NEmpty size="large" :description="emptyDescription" />
      </template>
    </NDataTable>

    <div v-else :aria-busy="loading">
      <div v-if="installedMods.length" class="mb-3 flex items-center gap-3">
        <NCheckbox :checked="allModsSelected" :indeterminate="checkedRowKeys.length > 0 && !allModsSelected" :disabled="batchLocked" @update:checked="selectAllMods">
          全选
        </NCheckbox>
        <span v-if="checkedRowKeys.length" class="text-sm text-muted-foreground">已选 {{ checkedRowKeys.length }} 项</span>
      </div>
      <NEmpty v-if="!loading && installedMods.length === 0" size="small" :description="emptyDescription" />
      <p v-if="loading && installedMods.length === 0" role="status" class="py-6 text-center text-sm text-muted-foreground">
        正在加载 Mod…
      </p>
      <div :ref="bindCardsRef" class="space-y-3">
        <article
          v-for="mod in installedMods"
          :key="mod.workshopId"
          v-bind="rowProps(mod)"
          :class="{ 'task-progress-card': hasProgressClass(mod.workshopId) }"
          :data-mod-id="mod.workshopId"
          class="min-w-0 rounded-lg border border-border bg-card p-3 space-y-3"
        >
          <div class="flex items-start gap-3">
            <NCheckbox
              :checked="checkedRowKeys.includes(mod.workshopId)"
              :disabled="batchLocked"
              :aria-label="'选择 ' + mod.name"
              @update:checked="selectMod(mod.workshopId, $event)"
            />
            <NImage
              v-if="mod.previewImage"
              :src="mod.previewImage"
              width="56"
              height="56"
              object-fit="cover"
              :alt="mod.name"
              lazy
              class="shrink-0 rounded"
            />
            <div class="min-w-0 flex-1">
              <h2 class="break-words text-sm font-medium">{{ mod.name }}</h2>
              <NTag v-if="!isModNameIdentified(mod)" size="tiny" :bordered="false" type="warning">未识别名称</NTag>
              <NTag v-if="mod.pinned" size="tiny" :bordered="false" type="info">已钉版</NTag>
              <NTag v-if="mod.blacklisted" size="tiny" :bordered="false" type="error" :title="mod.blacklistReason || '全局黑名单已禁用'">
                {{ mod.blacklistReason ? `全局禁用：${mod.blacklistReason}` : '全局禁用' }}
              </NTag>
              <p class="mt-1 break-all font-mono text-xs text-muted-foreground">ID {{ mod.workshopId }}</p>
              <NRate v-if="mod.rating != null" class="mt-1" readonly allow-half size="small" :value="mod.rating" />
            </div>
          </div>
          <div class="flex items-start justify-between gap-3">
            <SubscribedModStatus v-bind="statusProps(mod)" />
            <ModEnabledControl v-bind="enabledProps(mod)" />
          </div>
          <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
            <SubscribedModActions v-bind="actionsProps(mod)" />
            <button
              v-if="hasPermission('mod:toggle')"
              type="button"
              class="mod-sort-handle ml-auto"
              :disabled="!canDragMod(mod)"
              :aria-label="'调整 ' + mod.name + ' 的加载顺序'"
              title="拖动调整加载顺序，也可使用上下方向键"
              @keydown="emit('sortKeydown', $event, mod)"
            >
              <GripVertical :size="18" aria-hidden="true" /><span class="text-xs">顺序</span>
            </button>
          </div>
        </article>
      </div>
    </div>
  </div>
</template>
