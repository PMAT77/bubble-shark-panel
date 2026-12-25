<script setup lang="ts">
import type { DataTableColumns } from 'naive-ui'
import {
  NAlert,
  NButton,
  NDataTable,
  NEmpty,
  NInput,
  NInputNumber,
  NModal,
  NSelect,
  NSpace,
  NSwitch,
  NTag,
  NTooltip,
  useDialog,
} from 'naive-ui'
import { computed, h, ref, watch } from 'vue'
import apiShard from '@/api/modules/shard'
import type { ShardSnapshotDto, ShardSnapshotsDto } from '@/api/modules/shard'
import { useWorldMaintenance } from '@/composables/useWorldMaintenance'
import WorldMaintenanceStatus from '@/components/WorldMaintenanceStatus.vue'
import apiMaintenance, { type ManagedMaintenanceOptions } from '@/api/modules/world-maintenance'

defineOptions({
  name: 'WorldMaintenancePanel',
})

const props = defineProps<{ instanceId: string, instanceName: string, running: boolean }>()
const emit = defineEmits<{ refreshed: [], busy: [value: boolean] }>()

const { auth: hasPermission } = useAppAuth()
const canMaintain = computed(() => hasPermission('console:command') || hasPermission('world:rollback') || hasPermission('world:reset'))
const { operation, activeKey, submitting, busy, backupBefore, submit, continueWithoutBackup, recheck } = useWorldMaintenance(() => props.instanceId, canMaintain)

const snapshots = ref<ShardSnapshotsDto | null>(null)
const managed = ref<ManagedMaintenanceOptions | null>(null)
const optionsLoaded = ref(false)
const refreshing = ref(false)
const loadError = ref('')
const steps = ref<number | null>(1)
const resetVisible = ref(false)
const confirmName = ref('')
const resetWorld = ref('')
const dialog = useDialog()

const available = computed(() => snapshots.value?.snapshots.filter(item => item.rollbackSteps !== null) ?? [])
const targetForStep = (n: number) => available.value.find(item => item.rollbackSteps === n)
const isLoading = (key: string) => activeKey.value === key && (submitting.value || operation.value?.state === 'running')
const savedTime = (time: string) => new Date(time).toLocaleString('zh-CN', { hour12: false })

let loadVersion = 0
async function refreshSnapshots() {
  if (!props.instanceId || (!hasPermission('world:read') && !hasPermission('world:reset'))) return
  const id = props.instanceId
  const version = ++loadVersion
  refreshing.value = true
  loadError.value = ''
  try {
    const { data } = await apiMaintenance.options(id)
    const legacy = data === null && hasPermission('world:read') ? (await apiShard.getShardSnapshots(id, 'master')).data : null
    if (version !== loadVersion) return
    managed.value = data
    snapshots.value = legacy
    optionsLoaded.value = true
  }
  catch {
    if (version === loadVersion) {
      optionsLoaded.value = false
      loadError.value = '读取世界与存档点失败，请刷新后重试。'
    }
  }
  finally {
    if (version === loadVersion) refreshing.value = false
  }
}

type ManagedPoint = ManagedMaintenanceOptions['points'][number]
const enabledWorlds = computed(() => managed.value?.worlds.filter(world => world.enabled) ?? [])
const worldName = (id: string) => managed.value?.worlds.find(world => world.id === id)?.displayName ?? id

function confirmPoint(point: ManagedPoint) {
  const primary = point.worlds.find(world => world.worldId === point.primaryWorldId)
  if (!primary || !props.running || point.unavailableReason || busy.value) return
  dialog.warning({
    title: '回档整个房间',
    content: () => h('div', { class: 'space-y-2 text-sm' }, [
      h('p', `恢复到 ${savedTime(point.savedAt)}。此后进度将丢失，在线玩家可能断开连接。`),
      h('ul', point.worlds.map(world => h('li', `${worldName(world.worldId)} · 快照 #${world.snapshotId}`))),
      h('p', backupBefore.value ? '执行前会创建安全备份。如果只有部分世界完成回档，可用它恢复整个房间。' : '本次不创建安全备份。回档可能只在部分世界生效。'),
    ]),
    positiveText: '回到此存档点',
    negativeText: '取消',
    onPositiveClick: () => submit({ action: 'rollback', pointId: point.id, sessionId: primary.sessionId, snapshotId: primary.snapshotId }, point.id),
  })
}

function confirmRollback(n: number, key: string) {
  const selected = targetForStep(n)
  if (!selected || busy.value) return
  const target: ShardSnapshotDto = { ...selected }
  dialog.warning({
    title: `确认整个房间回档 ${n} 步？`,
    content: () => h('div', { class: 'space-y-3 text-sm' }, [
      h('p', `目标：${target.worldDay === null ? '游戏天数未知' : `第 ${target.worldDay} 天`}，${savedTime(target.savedAt)}，存档点 #${target.snapshotId}。`),
      h('p', '地上和已配置洞穴一起回档，此后的进度会丢失，玩家连接可能中断。'),
      h('p', backupBefore.value ? '执行前备份已保存的存档；尚未保存的进度不包含在备份中。' : '本次不创建安全备份。'),
    ]),
    positiveText: '回到此存档点',
    negativeText: '取消',
    onPositiveClick: () => submit({ action: 'rollback', sessionId: target.sessionId, cavesSessionId: target.cavesSessionId, snapshotId: target.snapshotId }, key),
  })
}

function openReset() {
  confirmName.value = ''
  resetWorld.value = ''
  resetVisible.value = true
}

async function resetRoom() {
  if (confirmName.value.trim() !== props.instanceName.trim() || busy.value) return
  resetVisible.value = false
  await submit({ action: 'reset', confirmName: confirmName.value.trim(), ...(resetWorld.value ? { worldId: resetWorld.value } : {}) }, 'reset')
}

const legacyColumns = computed<DataTableColumns<ShardSnapshotDto>>(() => {
  const cols: DataTableColumns<ShardSnapshotDto> = [
    {
      title: '回档步数',
      key: 'rollbackSteps',
      width: 120,
      render: (row) => {
        if (row.rollbackSteps === null) {
          return h(NTag, { size: 'small', bordered: false }, { default: () => '不可回档' })
        }
        return h(NTag, { size: 'small', type: 'info', bordered: false }, { default: () => `回档 ${row.rollbackSteps} 步` })
      },
    },
    {
      title: '快照编号',
      key: 'snapshotId',
      width: 110,
      render: row => h('span', { class: 'font-mono text-xs text-muted-foreground' }, `#${row.snapshotId}`),
    },
    {
      title: '游戏天数',
      key: 'worldDay',
      width: 110,
      render: row => row.worldDay === null ? '—' : `第 ${row.worldDay} 天`,
    },
    {
      title: '保存时间',
      key: 'savedAt',
      minWidth: 180,
      render: row => h('span', { class: 'font-mono tabular-nums text-xs' }, savedTime(row.savedAt)),
    },
  ]

  if (snapshots.value?.cavesConfigured) {
    cols.push({
      title: '洞穴快照',
      key: 'cavesAvailable',
      width: 120,
      render: (row) => {
        const tag = h(
          NTag,
          { size: 'small', type: row.cavesAvailable ? 'success' : 'warning', bordered: false },
          { default: () => row.cavesAvailable ? '可用' : '缺失' },
        )
        if (!row.unavailableReason) return tag
        return h(NTooltip, null, {
          trigger: () => tag,
          default: () => row.unavailableReason,
        })
      },
    })
  }

  if (hasPermission('world:rollback')) {
    cols.push({
      title: '操作',
      key: 'actions',
      width: 120,
      align: 'right',
      render: (row) => {
        const canRollbackRow = props.running && !busy.value && row.rollbackSteps !== null
        return h(
          NButton,
          {
            size: 'small',
            quaternary: true,
            type: 'warning',
            disabled: !canRollbackRow,
            loading: row.rollbackSteps !== null && isLoading(`row-${row.id}`),
            onClick: () => {
              if (row.rollbackSteps !== null) {
                confirmRollback(row.rollbackSteps, `row-${row.id}`)
              }
            },
          },
          { default: () => '回档至此' },
        )
      },
    })
  }

  return cols
})

const managedColumns = computed<DataTableColumns<ManagedPoint>>(() => {
  const cols: DataTableColumns<ManagedPoint> = [
    {
      title: '保存时间',
      key: 'savedAt',
      width: 190,
      render: row => h('span', { class: 'font-mono tabular-nums text-xs' }, savedTime(row.savedAt)),
    },
    {
      title: '包含世界',
      key: 'worlds',
      minWidth: 220,
      render: row => h(
        'div',
        { class: 'flex flex-wrap gap-1.5' },
        row.worlds.map(world => h(
          NTag,
          { key: `${row.id}:${world.worldId}`, size: 'small', bordered: false },
          { default: () => `${worldName(world.worldId)} #${world.snapshotId}` },
        )),
      ),
    },
    {
      title: '状态',
      key: 'status',
      width: 160,
      render: row => row.unavailableReason
        ? h(NTag, { size: 'small', type: 'warning', bordered: false }, { default: () => row.unavailableReason })
        : h(NTag, { size: 'small', type: 'success', bordered: false }, { default: () => '可整房间回档' }),
    },
  ]

  if (hasPermission('world:rollback')) {
    cols.push({
      title: '操作',
      key: 'actions',
      width: 120,
      align: 'right',
      render: row => h(
        NButton,
        {
          size: 'small',
          quaternary: true,
          type: 'warning',
          disabled: !props.running || busy.value || Boolean(row.unavailableReason),
          loading: isLoading(row.id),
          onClick: () => confirmPoint(row),
        },
        { default: () => '回档至此' },
      ),
    })
  }

  return cols
})

watch(() => props.instanceId, () => {
  optionsLoaded.value = false
  snapshots.value = null
  managed.value = null
  resetVisible.value = false
}, { flush: 'sync' })
watch(() => [props.instanceId, props.running], () => void refreshSnapshots(), { immediate: true })
watch(busy, value => emit('busy', value), { immediate: true })
watch(() => operation.value?.state, (state, previous) => {
  if (state && ['completed', 'failed', 'unknown', 'cancelled'].includes(state) && previous && state !== previous) {
    void refreshSnapshots()
    emit('refreshed')
  }
})
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-2.5">
        <NButton
          v-if="hasPermission('console:command')"
          type="primary"
          strong
          secondary
          :disabled="!running || busy"
          :loading="isLoading('save')"
          @click="submit({ action: 'save' }, 'save')"
        >
          <template #icon>
            <FaIcon name="i-lucide:save" class="size-4" />
          </template>
          保存存档
        </NButton>

        <div
          v-if="optionsLoaded && !managed && hasPermission('world:rollback')"
          class="flex items-center gap-1.5 rounded-md border border-border bg-background/40 px-2 py-1"
        >
          <NInputNumber
            v-model:value="steps"
            :input-props="{ 'aria-label': '回档步数' }"
            :min="1"
            :max="Math.max(1, available.length)"
            :precision="0"
            size="small"
            class="w-28"
            :disabled="busy || !available.length"
          />
          <span class="text-xs text-muted-foreground">步</span>
          <NButton
            size="small"
            secondary
            :disabled="!running || busy || !steps || !targetForStep(steps)"
            :loading="isLoading('rollback-custom')"
            @click="confirmRollback(steps || 1, 'rollback-custom')"
          >
            <template #icon>
              <FaIcon name="i-lucide:rotate-ccw" class="size-3.5" />
            </template>
            自定义回档
          </NButton>
        </div>

        <NButton :loading="refreshing" :disabled="refreshing" @click="refreshSnapshots">
          <template #icon>
            <FaIcon name="i-lucide:refresh-cw" class="size-4" />
          </template>
          刷新
        </NButton>

        <label
          v-if="hasPermission('world:rollback') || hasPermission('world:reset')"
          class="inline-flex items-center gap-2 text-xs text-muted-foreground select-none cursor-pointer"
        >
          <NSwitch v-model:value="backupBefore" size="small" :disabled="busy" />
          <span>执行前自动创建安全备份</span>
        </label>
      </div>

      <NTooltip v-if="hasPermission('world:reset')" :disabled="!(managed && running)">
        <template #trigger>
          <NButton
            type="warning"
            strong
            secondary
            :disabled="!optionsLoaded || busy || (!!managed && running)"
            :loading="isLoading('reset')"
            @click="openReset"
          >
            <template #icon>
              <FaIcon name="i-lucide:triangle-alert" class="size-4" />
            </template>
            {{ managed ? '重新生成世界' : '重新生成整个房间' }}
          </NButton>
        </template>
        重新生成前请先停服
      </NTooltip>
    </div>

    <WorldMaintenanceStatus :operation="operation" :submitting="submitting" @continue="continueWithoutBackup" @verify="recheck" />

    <div v-if="hasPermission('world:read') || hasPermission('world:reset')" class="flex flex-col gap-2.5">
      <div v-if="loadError" class="space-y-3" role="alert">
        <NAlert type="error" title="加载失败">
          {{ loadError }}
        </NAlert>
        <NButton size="small" @click="refreshSnapshots">
          重试
        </NButton>
      </div>

      <template v-else-if="managed && hasPermission('world:read')">
        <div class="text-xs text-muted-foreground">
          整房间存档点 · 共 {{ managed.points.length }} 个记录
        </div>
        <NDataTable
          :columns="managedColumns"
          :data="managed.points"
          :loading="refreshing"
          :scroll-x="680"
          :row-key="(row: ManagedPoint) => row.id"
        >
          <template #empty>
            <NEmpty size="large" description="保存存档后，可在这里选择整房间回档点" />
          </template>
        </NDataTable>
      </template>

      <template v-else-if="snapshots && hasPermission('world:read')">
        <div class="text-xs text-muted-foreground">
          共保留 {{ snapshots.snapshots.length }} 个游戏快照，最多可整房间回档 {{ available.length }} 步
        </div>
        <NDataTable
          :columns="legacyColumns"
          :data="snapshots.snapshots"
          :loading="refreshing"
          :scroll-x="snapshots.cavesConfigured ? 720 : 600"
          :row-key="(row: ShardSnapshotDto) => row.id"
        >
          <template #empty>
            <NEmpty size="large" description="暂无游戏存档点，保存存档后会在此显示" />
          </template>
        </NDataTable>
      </template>
    </div>

    <NModal v-model:show="resetVisible" preset="card" title="重新生成世界" class="max-w-lg" :mask-closable="false">
      <div class="space-y-3.5 text-sm">
        <template v-if="managed">
          <div class="space-y-1.5">
            <label for="maintenance-reset-world" class="block text-xs font-medium text-muted-foreground">重新生成范围</label>
            <NSelect
              v-model:value="resetWorld"
              :input-props="{ id: 'maintenance-reset-world', 'aria-label': '重新生成范围' }"
              :options="[{ value: '', label: '全部启用世界' }, ...enabledWorlds.map(world => ({ value: world.id, label: world.displayName }))]"
            />
          </div>
          <div class="space-y-1.5">
            <p class="m-0">清空所选世界的旧地图，按当前配置重新开档。</p>
            <p class="m-0 text-rose-500 dark:text-rose-300">现有建筑、物品、角色进度与旧存档点将被清空，在线玩家会断开连接。</p>
          </div>
        </template>
        <div v-else class="space-y-1.5">
          <p class="m-0">清空<span class="font-medium text-foreground">「{{ instanceName }}」</span>的地上与洞穴，按当前配置重新开档。</p>
          <p class="m-0 text-rose-500 dark:text-rose-300">现有建筑、物品、角色进度与旧存档点将被清空，在线玩家会断开连接。</p>
        </div>

        <div
          class="flex items-center gap-1.5 text-[13px]"
          :class="backupBefore ? 'text-muted-foreground' : 'text-amber-500 dark:text-amber-400'"
        >
          <FaIcon
            :name="backupBefore ? 'i-lucide:shield-check' : 'i-lucide:circle-alert'"
            class="size-4 shrink-0"
            :class="backupBefore ? 'text-emerald-500 dark:text-emerald-400' : 'text-amber-500 dark:text-amber-400'"
          />
          <span>{{ backupBefore ? '执行前会自动备份当前存档（备份失败将中止）' : '已关闭自动备份，清空后无法恢复' }}</span>
        </div>

        <div class="space-y-1.5 border-t border-border/60 pt-3">
          <label for="room-reset-confirm" class="block text-sm text-muted-foreground">
            输入<span class="font-medium text-foreground">「{{ instanceName }}」</span>以确认
          </label>
          <NInput
            v-model:value="confirmName"
            :input-props="{ id: 'room-reset-confirm' }"
            :placeholder="instanceName ? `输入 ${instanceName}` : '输入名称'"
          />
        </div>
        <NSpace justify="end" class="pt-1">
          <NButton @click="resetVisible = false">取消</NButton>
          <NButton type="error" :disabled="busy || !instanceName || confirmName.trim() !== instanceName.trim()" @click="resetRoom">确认重新生成</NButton>
        </NSpace>
      </div>
    </NModal>
  </div>
</template>
