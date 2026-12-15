<script setup lang="ts">
import type { DataTableColumns } from 'naive-ui'
import {
  NAlert,
  NButton,
  NCheckbox,
  NDataTable,
  NEmpty,
  NForm,
  NFormItem,
  NInput,
  NModal,
  NPopconfirm,
  NSpace,
  NTag,
  useMessage,
} from 'naive-ui'
import { computed, h, onMounted, ref } from 'vue'
import apiMod, { type GlobalModBlacklistAffectedInstanceDto, type GlobalModBlacklistEntryDto } from '@/api/modules/mod'
import { formatModDateTime, extractWorkshopId } from '@/views/games/dst/mod/modDisplayHelpers'

const props = withDefaults(defineProps<{
  compact?: boolean
}>(), {
  compact: false,
})

const emit = defineEmits<{
  changed: []
}>()

const { auth: hasPermission } = useAppAuth()
const message = useMessage()

const loading = ref(false)
const submitting = ref(false)
const items = ref<GlobalModBlacklistEntryDto[]>([])
const keyword = ref('')
const loadError = ref('')
const runningAffected = ref<GlobalModBlacklistAffectedInstanceDto[]>([])

const addModalOpen = ref(false)
const addWorkshopInput = ref('')
const addModName = ref('')
const addReason = ref('')
const addDisableExisting = ref(true)

const batchModalOpen = ref(false)
const batchText = ref('')
const batchReason = ref('')
const batchDisableExisting = ref(true)

const editModalOpen = ref(false)
const editTarget = ref<GlobalModBlacklistEntryDto | null>(null)
const editModName = ref('')
const editReason = ref('')

const canWrite = computed(() => hasPermission('settings:write'))

const filteredItems = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  if (!q) {
    return items.value
  }
  return items.value.filter(item =>
    item.workshopId.includes(q)
    || (item.modName ?? '').toLowerCase().includes(q)
    || item.reason.toLowerCase().includes(q)
    || item.createdBy.toLowerCase().includes(q),
  )
})

const parsedAddWorkshopId = computed(() => extractWorkshopId(addWorkshopInput.value) ?? '')

const parsedBatchEntries = computed(() => {
  const seen = new Set<string>()
  const entries: Array<{ workshopId: string, modName?: string }> = []
  for (const rawLine of batchText.value.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) {
      continue
    }
    const workshopId = extractWorkshopId(line)
    if (!workshopId || seen.has(workshopId)) {
      continue
    }
    seen.add(workshopId)
    entries.push({ workshopId })
  }
  return entries
})

function extractErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message
  }
  if (error && typeof error === 'object' && 'error' in error && typeof (error as { error?: unknown }).error === 'string') {
    return (error as { error: string }).error || fallback
  }
  return fallback
}

async function loadBlacklist(): Promise<void> {
  loading.value = true
  loadError.value = ''
  try {
    const res = await apiMod.getGlobalModBlacklist()
    items.value = res.data.items
  }
  catch (error) {
    loadError.value = extractErrorMessage(error, '加载全局 Mod 黑名单失败')
  }
  finally {
    loading.value = false
  }
}

function recordAffectedRunning(affected: GlobalModBlacklistAffectedInstanceDto[]): void {
  const runningDisabled = affected.filter(inst => inst.running && inst.disabled)
  runningAffected.value = runningDisabled
  const disabledCount = affected.filter(inst => inst.disabled).length
  if (runningDisabled.length > 0) {
    message.warning(`已加入全局黑名单并停用 ${disabledCount} 个实例的配置；运行中实例需重启后生效`)
  }
  else if (disabledCount > 0) {
    message.success(`已加入全局黑名单并自动停用 ${disabledCount} 个实例`)
  }
  else {
    message.success('已加入全局 Mod 黑名单')
  }
}

async function handleAddSubmit(): Promise<void> {
  if (!canWrite.value || !parsedAddWorkshopId.value) {
    return
  }
  submitting.value = true
  try {
    const res = await apiMod.addGlobalModBlacklist({
      workshopId: parsedAddWorkshopId.value,
      modName: addModName.value.trim() || undefined,
      reason: addReason.value.trim(),
      disableExisting: addDisableExisting.value,
    })
    addModalOpen.value = false
    addWorkshopInput.value = ''
    addModName.value = ''
    addReason.value = ''
    recordAffectedRunning(res.data.affectedInstances)
    await loadBlacklist()
    emit('changed')
  }
  catch (error) {
    message.error(extractErrorMessage(error, '添加全局黑名单失败'))
  }
  finally {
    submitting.value = false
  }
}

async function handleBatchSubmit(): Promise<void> {
  if (!canWrite.value || parsedBatchEntries.value.length === 0) {
    return
  }
  submitting.value = true
  try {
    const res = await apiMod.batchAddGlobalModBlacklist({
      entries: parsedBatchEntries.value,
      reason: batchReason.value.trim(),
      disableExisting: batchDisableExisting.value,
    })
    batchModalOpen.value = false
    batchText.value = ''
    batchReason.value = ''
    recordAffectedRunning(res.data.affectedInstances)
    await loadBlacklist()
    emit('changed')
  }
  catch (error) {
    message.error(extractErrorMessage(error, '批量加入黑名单失败'))
  }
  finally {
    submitting.value = false
  }
}

function openEditModal(entry: GlobalModBlacklistEntryDto): void {
  editTarget.value = entry
  editModName.value = entry.modName ?? ''
  editReason.value = entry.reason
  editModalOpen.value = true
}

async function handleEditSubmit(): Promise<void> {
  if (!canWrite.value || !editTarget.value) {
    return
  }
  submitting.value = true
  try {
    await apiMod.updateGlobalModBlacklist(editTarget.value.workshopId, {
      modName: editModName.value.trim() || null,
      reason: editReason.value.trim(),
    })
    editModalOpen.value = false
    editTarget.value = null
    message.success('已更新禁用原因')
    await loadBlacklist()
    emit('changed')
  }
  catch (error) {
    message.error(extractErrorMessage(error, '更新失败'))
  }
  finally {
    submitting.value = false
  }
}

async function handleDelete(workshopId: string): Promise<void> {
  if (!canWrite.value) {
    return
  }
  try {
    await apiMod.deleteGlobalModBlacklist(workshopId)
    message.success(`已将 ${workshopId} 移出黑名单`)
    await loadBlacklist()
    emit('changed')
  }
  catch (error) {
    message.error(extractErrorMessage(error, '移除失败'))
  }
}

const columns = computed<DataTableColumns<GlobalModBlacklistEntryDto>>(() => [
  {
    title: '创意工坊 ID',
    key: 'workshopId',
    width: 140,
    render: row => h(NTag, { size: 'small', bordered: false, type: 'error', class: 'font-mono' }, { default: () => row.workshopId }),
  },
  {
    title: 'Mod 名称',
    key: 'modName',
    minWidth: props.compact ? 140 : 180,
    render: row => row.modName ? row.modName : h('span', { class: 'text-muted-foreground' }, `workshop-${row.workshopId}`),
  },
  {
    title: '禁用原因',
    key: 'reason',
    minWidth: props.compact ? 160 : 220,
    render: row => row.reason ? row.reason : h('span', { class: 'text-muted-foreground' }, '-'),
  },
  ...(!props.compact
    ? [
        {
          title: '添加人',
          key: 'createdBy',
          width: 120,
          render: (row: GlobalModBlacklistEntryDto) => row.createdBy || '-',
        },
        {
          title: '更新时间',
          key: 'updatedAt',
          width: 170,
          render: (row: GlobalModBlacklistEntryDto) => formatModDateTime(row.updatedAt),
        },
      ]
    : []),
  ...(canWrite.value
    ? [{
        title: '操作',
        key: 'actions',
        width: 140,
        render: (row: GlobalModBlacklistEntryDto) => h(NSpace, { size: 'small' }, {
          default: () => [
            h(
              NButton,
              { size: 'tiny', secondary: true, onClick: () => openEditModal(row) },
              { default: () => '编辑' },
            ),
            h(
              NPopconfirm,
              {
                positiveText: '移出',
                negativeText: '取消',
                onPositiveClick: () => handleDelete(row.workshopId),
              },
              {
                trigger: () => h(NButton, { size: 'tiny', type: 'error', tertiary: true }, { default: () => '移除' }),
                default: () => `确认将 ${row.modName || row.workshopId} 移出全局黑名单？`,
              },
            ),
          ],
        }),
      }]
    : []),
])

onMounted(() => {
  void loadBlacklist()
})
</script>

<template>
  <div class="space-y-3">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <NInput
        v-model:value="keyword"
        clearable
        placeholder="搜索工坊 ID、Mod 名称或禁用原因"
        class="max-w-xs"
      />
      <div class="flex flex-wrap items-center gap-2">
        <NButton size="small" :loading="loading" @click="loadBlacklist">
          刷新
        </NButton>
        <template v-if="canWrite">
          <NButton size="small" secondary @click="batchModalOpen = true">
            批量添加
          </NButton>
          <NButton size="small" type="primary" @click="addModalOpen = true">
            添加禁用 Mod
          </NButton>
        </template>
      </div>
    </div>

    <NAlert v-if="loadError" type="error" closable @close="loadError = ''">
      {{ loadError }}
    </NAlert>

    <NAlert
      v-if="runningAffected.length > 0"
      type="warning"
      closable
      @close="runningAffected = []"
    >
      以下运行中实例已自动停用该 Mod 配置，需重启实例后停止加载：
      {{ runningAffected.map(item => item.instanceName).join('、') }}
    </NAlert>

    <NDataTable
      :bordered="false"
      :single-line="false"
      :columns="columns"
      :data="filteredItems"
      :loading="loading"
      :row-key="(row: GlobalModBlacklistEntryDto) => row.workshopId"
      size="small"
    >
      <template #empty>
        <NEmpty description="暂无全局禁用的 Mod" />
      </template>
    </NDataTable>

    <NModal v-model:show="addModalOpen" preset="card" title="添加全局禁用 Mod" class="max-w-md w-[92vw]">
      <NForm label-placement="top" :disabled="submitting">
        <NFormItem label="创意工坊 ID 或链接" required>
          <NInput
            v-model:value="addWorkshopInput"
            placeholder="例如 351325790 或 Steam 创意工坊 URL"
          />
          <template #feedback>
            <span v-if="addWorkshopInput.trim() && !parsedAddWorkshopId" class="text-error">
              未能识别纯数字创意工坊 ID
            </span>
            <span v-else-if="parsedAddWorkshopId" class="font-mono text-xs text-muted-foreground">
              识别 ID：{{ parsedAddWorkshopId }}
            </span>
          </template>
        </NFormItem>
        <NFormItem label="Mod 名称（可选）">
          <NInput v-model:value="addModName" placeholder="留空时自动尝试从已有实例读取" />
        </NFormItem>
        <NFormItem label="禁用原因">
          <NInput
            v-model:value="addReason"
            type="textarea"
            :rows="2"
            placeholder="例如：导致崩溃、与社区服框架冲突"
          />
        </NFormItem>
        <NCheckbox v-model:checked="addDisableExisting">
          自动停用所有实例中已启用的该 Mod（不重启运行中服务器）
        </NCheckbox>
      </NForm>
      <template #footer>
        <div class="flex justify-end gap-2">
          <NButton @click="addModalOpen = false">
            取消
          </NButton>
          <NButton
            type="primary"
            :loading="submitting"
            :disabled="!parsedAddWorkshopId"
            @click="handleAddSubmit"
          >
            确认添加
          </NButton>
        </div>
      </template>
    </NModal>

    <NModal v-model:show="batchModalOpen" preset="card" title="批量添加全局禁用 Mod" class="max-w-lg w-[92vw]">
      <NForm label-placement="top" :disabled="submitting">
        <NFormItem label="创意工坊 ID 或链接列表（每行一个）" required>
          <NInput
            v-model:value="batchText"
            type="textarea"
            :rows="5"
            placeholder="351325790&#10;https://steamcommunity.com/sharedfiles/filedetails/?id=378160973"
          />
          <template #feedback>
            已识别 {{ parsedBatchEntries.length }} 个有效工坊 ID
          </template>
        </NFormItem>
        <NFormItem label="统一禁用原因（可选）">
          <NInput v-model:value="batchReason" placeholder="例如：高危崩溃 Mod" />
        </NFormItem>
        <NCheckbox v-model:checked="batchDisableExisting">
          自动停用所有实例中已启用的上述 Mod（不重启运行中服务器）
        </NCheckbox>
      </NForm>
      <template #footer>
        <div class="flex justify-end gap-2">
          <NButton @click="batchModalOpen = false">
            取消
          </NButton>
          <NButton
            type="primary"
            :loading="submitting"
            :disabled="parsedBatchEntries.length === 0"
            @click="handleBatchSubmit"
          >
            批量添加 ({{ parsedBatchEntries.length }})
          </NButton>
        </div>
      </template>
    </NModal>

    <NModal v-model:show="editModalOpen" preset="card" title="编辑黑名单备注" class="max-w-md w-[92vw]">
      <NForm label-placement="top" :disabled="submitting">
        <NFormItem label="Mod 名称">
          <NInput v-model:value="editModName" placeholder="可选名称" />
        </NFormItem>
        <NFormItem label="禁用原因">
          <NInput v-model:value="editReason" type="textarea" :rows="3" />
        </NFormItem>
      </NForm>
      <template #footer>
        <div class="flex justify-end gap-2">
          <NButton @click="editModalOpen = false">
            取消
          </NButton>
          <NButton type="primary" :loading="submitting" @click="handleEditSubmit">
            保存
          </NButton>
        </div>
      </template>
    </NModal>
  </div>
</template>
