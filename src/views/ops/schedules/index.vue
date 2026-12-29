<script setup lang="ts">
/** 当前账号的权限判定；按钮级隐藏用，后端仍是唯一的安全边界 */
const { auth: hasPermission } = useAppAuth()

import type { DataTableColumns, FormRules, SelectOption } from 'naive-ui'
import type { ScheduleCreateRequest, ScheduleTaskItem } from '@/api/modules/schedule'
import type { InstanceSummaryItem } from '@/api/modules/instance'
import { NButton, NDataTable, NEmpty, NForm, NFormItem, NInput, NInputNumber, NModal, NSelect, NSpace, NSwitch, NTag, NTime, NTimePicker, NTooltip, useDialog } from 'naive-ui'
import { computed, h, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import apiSchedule from '@/api/modules/schedule'
import apiInstance from '@/api/modules/instance'
import { suppressScheduleRunNotificationOnce } from '@/composables/useScheduleRunNotifier'
import { useLatestRequest } from '@/composables/useLatestRequest'
import { usePollingTask } from '@/composables/usePollingTask'

defineOptions({
  name: 'OpsSchedules',
})

const props = withDefaults(defineProps<{
  lockedInstanceId?: string
  hideDbSnapshots?: boolean
  embedded?: boolean
}>(), {
  lockedInstanceId: undefined,
  hideDbSnapshots: false,
  embedded: false,
})

const dialog = useDialog()
const appSettingsStore = useAppSettingsStore()
const route = useRoute()
const router = useRouter()

const effectiveLockedInstanceId = computed(() => props.lockedInstanceId?.trim() || '')
const isInstanceLocked = computed(() => Boolean(effectiveLockedInstanceId.value))
const rows = ref<ScheduleTaskItem[]>([])
const instances = ref<InstanceSummaryItem[]>([])
const isMobileMode = computed(() => appSettingsStore.mode === 'mobile')

const { pending: loading, execute: loadLatest, cancel: cancelLoad } = useLatestRequest()
let active = false

const kindMeta: Record<ScheduleTaskItem['kind'], { label: string, type: 'default' | 'info' | 'warning' | 'error' | 'success' }> = {
  restart: { label: '定时重启', type: 'warning' },
  backup: { label: '定时备份', type: 'info' },
  update: { label: '定时更新', type: 'default' },
  db_snapshot: { label: '面板快照', type: 'success' },
}

const runStatusMeta: Record<NonNullable<ScheduleTaskItem['lastRunStatus']>, { label: string, type: 'default' | 'info' | 'warning' | 'error' | 'success' }> = {
  running: { label: '执行中', type: 'info' },
  ok: { label: '成功', type: 'success' },
  failed: { label: '失败', type: 'error' },
  skipped: { label: '跳过', type: 'warning' },
}

function describeSchedule(task: ScheduleTaskItem): string {
  if (task.scheduleType === 'interval') {
    return `每 ${task.scheduleValue} 小时`
  }
  const tzLabel = task.scheduleTimezone === 'server' ? '服务器时区' : '北京时间'
  return `每日 ${task.scheduleValue}（${tzLabel}）`
}

function instanceName(instanceId: string): string {
  if (instanceId === 'panel-db') {
    return '面板数据库'
  }
  return instances.value.find(item => item.id === instanceId)?.name ?? instanceId
}

const instanceOptions = computed<SelectOption[]>(() => {
  return instances.value.map(item => ({
    label: item.name,
    value: item.id,
  }))
})

/** 从通知「查看任务」跳转过来时要定位的任务：短暂高亮并滚动到可视区 */
const highlightedTaskId = ref<string | null>(null)
let highlightTimer: number | undefined

function highlightTaskRow(taskId: string) {
  highlightedTaskId.value = taskId
  if (highlightTimer !== undefined) {
    window.clearTimeout(highlightTimer)
  }
  // 等表格应用高亮 class 后再滚动到该行
  nextTick(() => {
    document.querySelector('.schedule-row-highlight')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  })
  highlightTimer = window.setTimeout(() => {
    highlightedTaskId.value = null
  }, 4000)
}

/** 消费 ?taskId= 定位参数；消费后从地址栏移除，避免刷新时重复高亮 */
function focusTaskFromQuery() {
  const taskId = typeof route.query.taskId === 'string' ? route.query.taskId : ''
  if (!taskId) {
    return
  }
  highlightTaskRow(taskId)
  const nextQuery = { ...route.query }
  delete nextQuery.taskId
  void router.replace({ path: route.path, query: nextQuery })
}

function scheduleRowClassName(row: ScheduleTaskItem): string {
  return row.id === highlightedTaskId.value ? 'schedule-row-highlight' : ''
}

function filterLoadedSchedules(list: ScheduleTaskItem[]): ScheduleTaskItem[] {
  return list.filter((item) => {
    if (props.hideDbSnapshots && item.kind === 'db_snapshot') {
      return false
    }
    if (effectiveLockedInstanceId.value && item.instanceId !== effectiveLockedInstanceId.value) {
      return false
    }
    return true
  })
}

function triggerLoad() {
  if (!active || document.visibilityState === 'hidden' || !hasPermission('schedule:read')) return
  runPoller.stop()
  const targetInstanceId = effectiveLockedInstanceId.value || undefined
  // 列表就绪后再定位（行必须已经渲染才能滚动）
  void loadLatest(async (signal) => {
    const [scheduleResponse, instanceResponse] = await Promise.all([
      apiSchedule.getScheduleList(targetInstanceId, { signal }),
      apiInstance.getInstanceOptions(undefined, { signal }).catch(() => ({ data: [] as InstanceSummaryItem[] })),
    ])
    signal.throwIfAborted()
    return {
      rows: filterLoadedSchedules(scheduleResponse.data ?? []),
      instances: instanceResponse.data ?? [],
    }
  }).then((result) => {
    if (!result || !active || document.visibilityState === 'hidden') return
    rows.value = result.rows
    instances.value = result.instances
    focusTaskFromQuery()
  }).catch(() => { /* 请求错误由 API 层提示；取消不修改已有列表。 */ }).finally(syncRunPoller)
}

/** 存在执行中的任务时按 5s 刷新列表，让「执行中」自动滚动到终态 */
const hasRunningTask = computed(() => rows.value.some(row => row.lastRunStatus === 'running'))
const runPoller = usePollingTask(async (signal) => {
  const targetInstanceId = effectiveLockedInstanceId.value || undefined
  const response = await apiSchedule.getScheduleList(targetInstanceId, { signal })
  signal.throwIfAborted()
  rows.value = filterLoadedSchedules(response.data ?? [])
}, { intervalMs: 5000, immediate: false, pauseWhenHidden: true })

function syncRunPoller() {
  if (active && !loading.value && document.visibilityState !== 'hidden' && hasPermission('schedule:read') && hasRunningTask.value) {
    runPoller.start()
  }
  else {
    runPoller.stop()
  }
}

watch(hasRunningTask, syncRunPoller)

function activate() {
  if (active) return
  active = true
  triggerLoad()
}

function deactivate() {
  active = false
  runPoller.stop()
  cancelLoad()
}

function onVisibilityChange() {
  if (document.visibilityState === 'hidden') {
    runPoller.stop()
    cancelLoad()
  }
  else triggerLoad()
}

onMounted(() => {
  document.addEventListener('visibilitychange', onVisibilityChange)
  activate()
})
onActivated(activate)
onDeactivated(deactivate)

watch(() => hasPermission('schedule:read'), (allowed) => {
  if (allowed) triggerLoad()
  else {
    runPoller.stop()
    cancelLoad()
  }
}, { flush: 'sync' })

watch(effectiveLockedInstanceId, () => {
  rows.value = []
  triggerLoad()
})

// 已在计划任务页时再次点击通知（路由不变化）也要重新定位
watch(() => route.query.taskId, (taskId) => {
  if (typeof taskId === 'string' && taskId) {
    triggerLoad()
  }
})

onBeforeUnmount(() => {
  deactivate()
  document.removeEventListener('visibilitychange', onVisibilityChange)
  if (highlightTimer !== undefined) {
    window.clearTimeout(highlightTimer)
  }
})

// ---------------------------------------------------------------------------
// 创建 / 编辑
// ---------------------------------------------------------------------------

const editorVisible = ref(false)
const editorIsEdit = ref(false)
const editorTaskId = ref('')
const editorInstanceId = ref<string | null>(null)
const editorKind = ref<ScheduleTaskItem['kind']>('backup')
const editorScheduleType = ref<ScheduleTaskItem['scheduleType']>('daily')
const editorScheduleTimezone = ref<NonNullable<ScheduleCreateRequest['scheduleTimezone']>>('beijing')
const editorIntervalHours = ref<number | null>(24)
const editorDailyTimeTs = ref<number | null>(null)

/** HH:mm 字符串 → 当天该时刻的时间戳（供时间选择器回显） */
function parseHHmmToTs(value: string): number {
  const [hourPart, minutePart] = value.split(':')
  const date = new Date()
  date.setHours(Number.parseInt(hourPart ?? '0', 10) || 0, Number.parseInt(minutePart ?? '0', 10) || 0, 0, 0)
  return date.getTime()
}

/** 时间戳 → HH:mm 字符串（提交给后端的格式） */
function formatTsToHHmm(ts: number): string {
  const date = new Date(ts)
  const hour = String(date.getHours()).padStart(2, '0')
  const minute = String(date.getMinutes()).padStart(2, '0')
  return hour + ':' + minute
}

const baseKindOptions: SelectOption[] = [
  { label: '定时备份（实例存档）', value: 'backup' },
  { label: '定时重启', value: 'restart' },
  { label: '定时更新', value: 'update' },
  { label: '面板数据库快照（全局）', value: 'db_snapshot' },
]

const kindOptions = computed<SelectOption[]>(() =>
  props.hideDbSnapshots || isInstanceLocked.value || !hasPermission('settings:write')
    ? baseKindOptions.filter(opt => opt.value !== 'db_snapshot')
    : baseKindOptions,
)

const scheduleTypeOptions: SelectOption[] = [
  { label: '每日固定时刻', value: 'daily' },
  { label: '每 N 小时', value: 'interval' },
]

const scheduleTimezoneOptions: SelectOption[] = [
  { label: '北京时间（默认）', value: 'beijing' },
  { label: '服务器所在时区', value: 'server' },
]

const editorRules: FormRules = {
  instanceId: [{ required: true, message: '请选择目标实例', trigger: ['blur', 'change'], type: 'string' }],
}

function openCreateDialog() {
  editorIsEdit.value = false
  editorTaskId.value = ''
  editorInstanceId.value = effectiveLockedInstanceId.value || instances.value[0]?.id || null
  editorKind.value = 'backup'
  editorScheduleType.value = 'daily'
  editorScheduleTimezone.value = 'beijing'
  editorIntervalHours.value = 24
  editorDailyTimeTs.value = parseHHmmToTs('04:30')
  editorVisible.value = true
}

function openEditDialog(task: ScheduleTaskItem) {
  editorIsEdit.value = true
  editorTaskId.value = task.id
  editorInstanceId.value = task.instanceId
  editorKind.value = task.kind
  editorScheduleType.value = task.scheduleType
  editorScheduleTimezone.value = task.scheduleTimezone ?? 'beijing'
  editorIntervalHours.value = Number.parseInt(task.scheduleValue, 10) || 24
  editorDailyTimeTs.value = parseHHmmToTs(task.scheduleValue)
  editorVisible.value = true
}

function resolveScheduleValue(): string | null {
  if (editorScheduleType.value === 'interval') {
    const hours = editorIntervalHours.value
    if (!Number.isInteger(hours) || (hours ?? 0) < 1 || (hours ?? 0) > 168) {
      return null
    }
    return String(hours)
  }
  if (editorDailyTimeTs.value === null) {
    return null
  }
  return formatTsToHHmm(editorDailyTimeTs.value)
}

async function submitEditor() {
  const scheduleValue = resolveScheduleValue()
  if (!scheduleValue) {
    faToast.error(editorScheduleType.value === 'interval' ? '间隔需为 1-168 的整数小时' : '请选择每日执行时刻')
    return
  }
  if (editorIsEdit.value) {
    const response = await apiSchedule.updateScheduleTask({
      taskId: editorTaskId.value,
      scheduleType: editorScheduleType.value,
      scheduleValue,
      scheduleTimezone: editorScheduleTimezone.value,
    })
    if (response.data.isSuccess) {
      faToast.success('计划任务已更新')
      editorVisible.value = false
      triggerLoad()
    }
    return
  }
  if (!editorInstanceId.value) {
    faToast.error('请选择目标实例')
    return
  }
  const response = await apiSchedule.createScheduleTask({
    instanceId: editorInstanceId.value,
    kind: editorKind.value,
    scheduleType: editorScheduleType.value,
    scheduleValue,
    scheduleTimezone: editorScheduleTimezone.value,
  })
  if (response.data.isSuccess) {
    faToast.success('计划任务已创建')
    editorVisible.value = false
    triggerLoad()
  }
}

// ---------------------------------------------------------------------------
// 行操作
// ---------------------------------------------------------------------------

async function toggleEnabled(task: ScheduleTaskItem, enabled: boolean) {
  if (enabled && task.kind === 'update') {
    dialog.warning({
      title: '启用定时更新',
      content: `将按计划停止「${instanceName(task.instanceId)}」、更新服务端并启动；累计失败 3 次后保持停止并停用任务。`,
      positiveText: '启用', negativeText: '取消', onPositiveClick: () => applyEnabled(task, enabled),
    })
    return
  }
  await applyEnabled(task, enabled)
}

async function applyEnabled(task: ScheduleTaskItem, enabled: boolean) {
  try {
    const response = await apiSchedule.updateScheduleTask({ taskId: task.id, enabled })
    if (response.data.isSuccess) {
      task.enabled = enabled
      faToast.success(enabled ? '任务已启用' : '任务已停用')
      triggerLoad()
    }
  }
  catch {
    faToast.error('操作失败，请稍后重试')
  }
}

function runNow(task: ScheduleTaskItem) {
  dialog.warning({
    title: '立即执行',
    content: task.kind === 'update'
      ? `将立即停止「${instanceName(task.instanceId)}」、更新服务端并启动；累计失败 3 次后保持停止并停用任务。`
      : `确定立即执行「${kindMeta[task.kind].label}」？`,
    positiveText: '执行',
    negativeText: '取消',
    onPositiveClick: async () => {
      // 定时更新异步受理，页面轮询终态；仅抑制触发提示，最终失败仍通知。
      task.lastRunStatus = 'running'
      task.lastRunMessage = '执行中…'
      suppressScheduleRunNotificationOnce(task.id)
      try {
        const response = await apiSchedule.runScheduleTaskNow({ taskId: task.id })
        faToast[response.data.message?.startsWith('skipped') ? 'warning' : 'success'](response.data.message ?? '已触发执行')
      }
      catch {
        faToast.error('执行失败，请稍后重试')
      }
      triggerLoad()
    },
  })
}

function removeTask(task: ScheduleTaskItem) {
  dialog.error({
    title: '删除计划任务',
    content: `确定删除「${kindMeta[task.kind].label}（${describeSchedule(task)}）」？删除后不再执行。`,
    positiveText: '删除',
    negativeText: '取消',
    onPositiveClick: async () => {
      try {
        const response = await apiSchedule.deleteScheduleTask({ taskId: task.id })
        if (response.data.isSuccess) {
          faToast.success('已删除')
          triggerLoad()
        }
      }
      catch {
        faToast.error('删除失败，请稍后重试')
      }
    },
  })
}

// ---------------------------------------------------------------------------
// 表格
// ---------------------------------------------------------------------------

const columns = computed<DataTableColumns<ScheduleTaskItem>>(() => {
  const base: DataTableColumns<ScheduleTaskItem> = [
    {
      title: '任务',
      key: 'kind',
      width: 110,
      render: row => h(NTag, { type: kindMeta[row.kind].type, size: 'small', bordered: false }, { default: () => kindMeta[row.kind].label }),
    },
    ...(isInstanceLocked.value
      ? []
      : [{
          title: '目标',
          key: 'instanceId',
          minWidth: 140,
          render: (row: ScheduleTaskItem) => instanceName(row.instanceId),
        }]),
    {
      title: '调度',
      key: 'schedule',
      width: 180,
      render: row => describeSchedule(row),
    },
    {
      title: '状态',
      key: 'enabled',
      width: 90,
      render: (row) => {
        const canMutateRow = hasPermission('schedule:write') && (row.kind !== 'db_snapshot' || hasPermission('settings:write'))
        return h(NSwitch, {
          value: row.enabled,
          size: 'small',
          disabled: row.lastRunStatus === 'running' || !canMutateRow,
          onUpdateValue: (value: boolean) => toggleEnabled(row, value),
        })
      },
    },
    {
      title: '执行状态',
      key: 'lastRunStatus',
      minWidth: 220,
      render: (row) => {
        if (!row.lastRunStatus) {
          return h('span', { class: 'text-xs opacity-60' }, '尚未执行')
        }
        const meta = runStatusMeta[row.lastRunStatus]
        if (row.kind === 'update') {
          return h('div', { class: 'space-y-1' }, [
            h(NTag, { type: meta.type, size: 'small', bordered: false }, { default: () => meta.label }),
            h('div', { class: 'text-sm whitespace-normal break-words' }, row.lastRunMessage ?? ''),
          ])
        }
        return h(NTooltip, null, {
          trigger: () => h(NTag, { type: meta.type, size: 'small', bordered: false }, { default: () => meta.label }),
          default: () => row.lastRunMessage ?? '',
        })
      },
    },
    {
      title: '最近执行时间',
      key: 'lastRunAt',
      width: 170,
      render: row => (row.lastRunAt ? h(NTime, { time: new Date(row.lastRunAt), type: 'datetime' }) : '—'),
    },
    {
      title: '下次执行',
      key: 'nextRunAt',
      width: 170,
      render: row => (row.enabled && row.nextRunAt
        ? h(NTime, { time: new Date(row.nextRunAt), type: 'datetime' })
        : '—'),
    },
    {
      title: '操作',
      key: 'actions',
      width: 200,
      render: (row) => {
        /**
         * 按权限**构建**按钮数组，而不是渲染出来再禁用：
         * 任务归属的实例看不到时，这些按钮本来也不该出现。
         */
        const actions: ReturnType<typeof h>[] = []
        const canMutateRow = hasPermission('schedule:write') && (row.kind !== 'db_snapshot' || hasPermission('settings:write'))
        if (canMutateRow) {
          actions.push(h(NButton, { size: 'small', secondary: true, disabled: !row.enabled || row.lastRunStatus === 'running', onClick: () => runNow(row) }, { default: () => '立即执行' }))
          actions.push(h(NButton, { size: 'small', secondary: true, disabled: row.lastRunStatus === 'running', onClick: () => openEditDialog(row) }, { default: () => '编辑' }))
          actions.push(h(NButton, { size: 'small', secondary: true, type: 'error', disabled: row.lastRunStatus === 'running', onClick: () => removeTask(row) }, { default: () => '删除' }))
        }
        return h(NSpace, { size: 8, wrap: false }, { default: () => actions })
      },
    },
  ]
  return base
})
</script>

<template>
  <FaPageMain :class="['gap-4', { '!m-0': embedded }]" main-class="flex flex-col gap-4">
    <div v-if="!embedded">
      <h1 class="m-0 text-lg font-semibold">
        计划任务
      </h1>
      <p class="mt-1 text-sm text-muted-foreground">
        错过的任务不会补跑。
      </p>
    </div>

    <div class="flex flex-wrap items-center justify-start gap-3"> 
      <NButton type="primary" @click="openCreateDialog" v-if="hasPermission('schedule:write')">
        新建任务
      </NButton>
    </div>

    <NDataTable
      :columns="columns"
      :data="rows"
      :loading="loading"
      :scroll-x="isMobileMode ? 1100 : (isInstanceLocked ? 900 : 1040)"
      :pagination="false"
      :row-class-name="scheduleRowClassName"
      size="small"
    >
      <template #empty>
        <NEmpty size="large" />
      </template>
    </NDataTable>

    <NModal
      v-model:show="editorVisible"
      preset="card"
      :title="editorIsEdit ? '编辑计划任务' : '新建计划任务'"
      class="w-[480px] max-w-[92vw]"
      :mask-closable="false"
    >
      <NForm
        :model="{}"
        :rules="editorRules"
        label-placement="top"
        @submit.prevent="submitEditor"
      >
        <NFormItem label="任务类型">
          <NSelect v-model:value="editorKind" :options="kindOptions" :disabled="editorIsEdit" />
        </NFormItem>
        <NFormItem v-if="editorKind !== 'db_snapshot'" label="目标实例" path="instanceId">
          <NSelect
            v-model:value="editorInstanceId"
            :options="instanceOptions"
            :disabled="editorIsEdit || isInstanceLocked"
            filterable
            placeholder="选择实例"
          />
        </NFormItem>
        <NFormItem v-else label="目标">
          <NInput value="面板数据库（全局）" disabled />
        </NFormItem>
        <NFormItem label="调度方式">
          <NSelect v-model:value="editorScheduleType" :options="scheduleTypeOptions" />
        </NFormItem>
        <NFormItem v-if="editorScheduleType === 'daily'" label="时区">
          <NSelect v-model:value="editorScheduleTimezone" :options="scheduleTimezoneOptions" />
        </NFormItem>
        <NFormItem v-if="editorScheduleType === 'interval'" label="间隔（小时，1-168）">
          <NInputNumber v-model:value="editorIntervalHours" :min="1" :max="168" :step="1" class="w-full" />
        </NFormItem>
        <NFormItem v-else :label="editorScheduleTimezone === 'beijing' ? '每日时刻（北京时间）' : '每日时刻（服务器时区）'">
          <NTimePicker
            v-model:value="editorDailyTimeTs"
            format="HH:mm"
            :minute-step="5"
            class="w-full"
          />
        </NFormItem>
        <div v-if="editorKind === 'backup'" class="mb-3 text-xs opacity-50">
          运行中会先让世界保存一次。
        </div>
        <div v-if="editorKind === 'update'" class="mb-3 text-sm">
          到点后停止实例，更新完成后自动启动。原本停止的实例也会启动；累计失败 3 次后保持停止并停用任务，通过页面和已启用的通知渠道告警。
        </div>
        <NSpace justify="end">
          <NButton @click="editorVisible = false">
            取消
          </NButton>
          <NButton type="primary" @click="submitEditor">
            {{ editorIsEdit ? '保存' : '创建' }}
          </NButton>
        </NSpace>
      </NForm>
    </NModal>
  </FaPageMain>
</template>

<style scoped>
:deep(.schedule-row-highlight td) {
  animation: schedule-row-flash 1s ease-in-out 4;
}

@keyframes schedule-row-flash {
  0%,
  100% {
    background-color: transparent;
  }

  50% {
    background-color: rgb(32 128 240 / 18%);
  }
}
</style>
