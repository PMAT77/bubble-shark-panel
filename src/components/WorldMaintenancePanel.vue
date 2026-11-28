<script setup lang="ts">
import { computed, h, ref, watch } from 'vue'
import { NButton, NCheckbox, NInput, NInputNumber, NModal, NSelect, NSpace, useDialog } from 'naive-ui'
import apiShard from '@/api/modules/shard'
import type { ShardSnapshotsDto, ShardSnapshotDto } from '@/api/modules/shard'
import { useWorldMaintenance } from '@/composables/useWorldMaintenance'
import WorldMaintenanceStatus from '@/components/WorldMaintenanceStatus.vue'
import apiMaintenance, { type ManagedMaintenanceOptions } from '@/api/modules/world-maintenance'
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
  catch { if (version === loadVersion) { optionsLoaded.value = false; loadError.value = '读取世界与存档点失败，请刷新后重试。' } }
  finally { if (version === loadVersion) refreshing.value = false }
}
let loadVersion = 0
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
  // 固定确认时的目标对象；刷新列表或自动保存都不会把确认目标偷偷换成另一个。
  const target: ShardSnapshotDto = { ...selected }
  dialog.warning({ title: `确认整个房间回档 ${n} 步？`,
    content: () => h('div', { class: 'space-y-3 text-sm' }, [
      h('p', `目标：${target.worldDay === null ? '游戏天数未知' : `第 ${target.worldDay} 天`}，${savedTime(target.savedAt)}，存档点 #${target.snapshotId}。`),
      h('p', '地上和已配置洞穴一起回档，此后的进度会丢失，玩家连接可能中断。'),
      h('p', backupBefore.value ? '执行前备份已保存的存档；尚未保存的进度不包含在备份中。' : '本次不创建安全备份。'),
    ]),
    positiveText: '回到此存档点', negativeText: '取消',
    onPositiveClick: () => submit({ action: 'rollback', sessionId: target.sessionId, cavesSessionId: target.cavesSessionId, snapshotId: target.snapshotId }, key) })
}
function openReset() { confirmName.value = ''; resetWorld.value = ''; resetVisible.value = true }
async function resetRoom() {
  if (confirmName.value.trim() !== props.instanceName.trim() || busy.value) return
  resetVisible.value = false
  await submit({ action: 'reset', confirmName: confirmName.value.trim(), ...(resetWorld.value ? { worldId: resetWorld.value } : {}) }, 'reset')
}
watch(() => props.instanceId, () => { optionsLoaded.value = false; snapshots.value = null; managed.value = null; resetVisible.value = false }, { flush: 'sync' })
watch(() => [props.instanceId, props.running], () => void refreshSnapshots(), { immediate: true })
watch(busy, value => emit('busy', value), { immediate: true })
watch(() => operation.value?.state, (state, previous) => {
  if (state && ['completed', 'failed', 'unknown', 'cancelled'].includes(state) && previous && state !== previous) {
    void refreshSnapshots(); emit('refreshed')
  }
})
</script>
<template>
  <div class="space-y-3">
    <NSpace wrap>
      <NButton v-if="hasPermission('console:command')" size="small" :disabled="!running || busy" :loading="isLoading('save')" @click="submit({ action: 'save' }, 'save')">保存存档</NButton>
      <template v-if="optionsLoaded && !managed && hasPermission('world:rollback')">
        <NButton v-for="n in [1, 2, 3]" :key="n" size="small" :disabled="!running || busy || !targetForStep(n)" :loading="isLoading(`rollback-${n}`)" @click="confirmRollback(n, `rollback-${n}`)">回档 {{ n }} 步</NButton>
      </template>
      <NButton v-if="hasPermission('world:reset')" size="small" type="warning" secondary :disabled="!optionsLoaded || busy || (!!managed && running)" :loading="isLoading('reset')" @click="openReset">{{ managed ? '重新生成世界' : '重新生成整个房间' }}</NButton>
      <span v-if="managed && running && hasPermission('world:reset')" class="text-sm text-muted-foreground">重新生成前请先停服</span>
    </NSpace>
    <div v-if="optionsLoaded && !managed && hasPermission('world:rollback')" class="flex flex-wrap items-center gap-2">
      <NInputNumber v-model:value="steps" :input-props="{ 'aria-label': '回档步数' }" :min="1" :max="Math.max(1, available.length)" :precision="0" size="small" class="w-32" :disabled="busy || !available.length" />
      <span class="text-xs">步</span>
      <NButton size="small" :disabled="!running || busy || !steps || !targetForStep(steps)" :loading="isLoading('rollback-custom')" @click="confirmRollback(steps || 1, 'rollback-custom')">自定义回档</NButton>
    </div>
    <NCheckbox v-if="hasPermission('world:rollback') || hasPermission('world:reset')" v-model:checked="backupBefore" :disabled="busy">执行前自动创建安全备份</NCheckbox>
    <div v-if="hasPermission('world:read') || hasPermission('world:reset')" class="space-y-2">
      <div class="flex flex-wrap gap-2 items-center text-xs">
        <span v-if="managed && hasPermission('world:read')">整房间存档点</span>
        <span v-else-if="snapshots">已保留 {{ snapshots.snapshots.length }} 个游戏快照，可整房间回档 {{ available.length }} 步。</span>
        <NButton size="tiny" :loading="refreshing" :disabled="refreshing" @click="refreshSnapshots">刷新存档点</NButton>
      </div>
      <p v-if="loadError" class="text-sm text-destructive" role="alert">{{ loadError }}</p>
      <template v-else-if="managed && hasPermission('world:read')">
        <p v-if="!managed.points.length" class="text-sm text-muted-foreground">保存存档后，可在这里选择整房间回档点。</p>
        <ol v-else class="max-h-56 overflow-y-auto space-y-1 text-sm">
          <li v-for="point in managed.points" :key="point.id" class="flex flex-wrap items-center justify-between gap-2 rounded border border-border p-2">
            <span>{{ savedTime(point.savedAt) }} · {{ point.unavailableReason ?? `${point.worlds.length} 个世界` }}</span>
            <NButton v-if="hasPermission('world:rollback')" size="small" :disabled="!running || busy || !!point.unavailableReason" :loading="isLoading(point.id)" @click="confirmPoint(point)">回档</NButton>
          </li>
        </ol>
      </template>
      <ol v-else-if="snapshots?.snapshots.length" class="max-h-56 overflow-y-auto space-y-1 text-xs">
        <li v-for="item in snapshots.snapshots" :key="item.id" class="rounded border border-border p-2">
          <span>{{ item.rollbackSteps === null ? '不可整房间回档' : `回档 ${item.rollbackSteps} 步` }} · #{{ item.snapshotId }} · {{ item.worldDay === null ? '游戏天数未知' : `第 ${item.worldDay} 天` }} · {{ savedTime(item.savedAt) }}</span>
          <span v-if="snapshots.cavesConfigured"> · 洞穴对应快照{{ item.cavesAvailable ? '可用' : '缺失' }}</span>
          <p v-if="item.unavailableReason" class="text-muted-foreground mt-1">{{ item.unavailableReason }}</p>
        </li>
      </ol>
    </div>
    <WorldMaintenanceStatus :operation="operation" :submitting="submitting" @continue="continueWithoutBackup" @verify="recheck" />
    <NModal v-model:show="resetVisible" preset="card" title="重新生成世界" class="max-w-lg" :mask-closable="false">
      <template v-if="managed">
        <label for="maintenance-reset-world" class="block text-sm mb-2">重新生成范围</label>
        <NSelect v-model:value="resetWorld" :input-props="{ id: 'maintenance-reset-world', 'aria-label': '重新生成范围' }" class="mb-3"
          :options="[{ value: '', label: '全部启用世界' }, ...enabledWorlds.map(world => ({ value: world.id, label: world.displayName }))]" />
        <p class="text-sm mb-3">使用已保存的生成配置与种子。确认后启动实例并重新生成所选世界。</p>
      </template>
      <p v-else class="text-sm mb-3">将重新生成「{{ instanceName }}」的地上和洞穴，使用已保存的生成配置与种子。</p>
      <p class="text-sm mb-3">旧地图、建筑、物品、玩家进度和旧存档点将被删除，玩家连接可能中断。</p>
      <p class="text-sm mb-3">{{ backupBefore ? '执行前备份整个房间，备份失败时暂停。' : '本次不创建安全备份。' }} 相同种子不能恢复玩家进度，地图还受预设、Mod 与版本影响。</p>
      <label for="room-reset-confirm" class="block text-sm mb-2">输入实例名称「{{ instanceName }}」以确认</label>
      <NInput v-model:value="confirmName" :input-props="{ id: 'room-reset-confirm' }" placeholder="实例名称" />
      <NSpace justify="end" class="mt-4">
        <NButton @click="resetVisible = false">取消</NButton>
        <NButton type="error" :disabled="busy || !instanceName || confirmName.trim() !== instanceName.trim()" @click="resetRoom">确认重新生成</NButton>
      </NSpace>
    </NModal>
  </div>
</template>
