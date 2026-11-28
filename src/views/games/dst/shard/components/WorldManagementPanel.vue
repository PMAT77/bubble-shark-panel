<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NAlert, NButton, NCard, NFormItem, NInput, NModal, NSelect, useDialog, useMessage } from 'naive-ui'
import type { WorldChange, WorldPortalList } from '../../../../../../shared/contracts/world-management'
import type { WorldRegistryDto } from '../../../../../../shared/contracts/world'
import apiWorld from '@/api/modules/world-config'
import apiInstance from '@/api/modules/instance'
import { apiErrorMessage } from '@/utils/apiErrorMessage'
import { createRequestId } from '@/utils/requestId'
import WorldPortalPanel from './WorldPortalPanel.vue'
import { worldNameLabel } from '../worldNameLabel'

const props = defineProps<{ registry: WorldRegistryDto, status?: string, dirty: boolean }>()
const emit = defineEmits<{ changed: [] }>()
const { auth: hasPermission } = useAppAuth()
const dialog = useDialog()
const message = useMessage()
const busy = ref(false)
const adding = ref(false)
const error = ref('')
const name = ref('')
const kind = ref<'surface' | 'caves'>('surface')
const preset = ref<Extract<WorldChange, { action: 'add' }>['input']['preset']>('SURVIVAL_TOGETHER')
const seed = ref('')
const requestId = ref('')
const cavePresets = [{ label: '洞穴', value: 'DST_CAVE' }, { label: '洞穴加强', value: 'DST_CAVE_PLUS' }, { label: '永恒黑暗', value: 'COMPLETE_DARKNESS' }]
const presets = computed(() => kind.value === 'surface' ? [{ label: '默认地上', value: 'SURVIVAL_TOGETHER' }] : cavePresets)
const stopped = computed(() => props.status === 'stopped' || props.status === 'error')
const writable = computed(() => hasPermission('world:write') && stopped.value && !props.dirty && !busy.value)
const managed = computed(() => props.registry.source === 'manifest')
const inventory = ref<WorldPortalList>()
watch(kind, value => { preset.value = value === 'surface' ? 'SURVIVAL_TOGETHER' : 'DST_CAVE' })
function openAdd() {
  requestId.value = createRequestId()
  name.value = ''; seed.value = ''; kind.value = 'surface'; adding.value = true; error.value = ''
}
async function change(action: WorldChange) {
  if (!writable.value) return false
  busy.value = true; error.value = ''
  try {
    await apiWorld.change(action)
    adding.value = false; emit('changed'); message.success('世界清单已保存')
    return true
  } catch (cause) { error.value = apiErrorMessage(cause, '世界操作失败'); return false }
  finally { busy.value = false }
}
function add() {
  return change({ action: 'add', input: { instanceId: props.registry.instanceId, requestId: requestId.value, kind: kind.value,
    preset: preset.value, displayName: name.value.trim(), seed: seed.value.trim() || null } })
}
async function adopt(directory: string) {
  if (!writable.value) return
  const input = { instanceId: props.registry.instanceId, directory }
  busy.value = true; error.value = ''
  try { await apiWorld.previewAdoption(input) }
  catch (cause) { error.value = apiErrorMessage(cause, '接管检查失败'); return }
  finally { busy.value = false }
  dialog.warning({ title: '接管已有世界', content: `备份整个房间后，将目录 ${directory} 中的存档纳入本实例，下次启动时加载。`,
    positiveText: '备份并接管', negativeText: '取消', onPositiveClick: () => change({ action: 'adopt', input }) })
}

function affectedRoutes(target: string, list: WorldPortalList): string {
  const primary = props.registry.worlds.find(item => item.role === 'master')?.id
  const routes = list.worlds.flatMap(local => (local.snapshot?.portals ?? []).flatMap(portal => {
    const peer = list.worlds.find(world => world.snapshot?.gameId === portal.destination)
    return peer ? [{ from: local.worldId, to: peer.worldId, label: `${worldNameLabel(local)} #${portal.id} → ${worldNameLabel(peer)}` }] : []
  }))
  function reachable(excluded?: string) {
    const seen = new Set<string>()
    const queue = primary ? [primary] : []
    while (queue.length) {
      const id = queue.pop()!
      if (id === excluded || seen.has(id)) continue
      seen.add(id)
      for (const route of routes) if (route.from === id && !seen.has(route.to)) queue.push(route.to)
    }
    return seen
  }
  const before = reachable()
  const after = reachable(target)
  const isolated = list.worlds.filter(world => world.worldId !== target && before.has(world.worldId) && !after.has(world.worldId))
  const direct = routes.filter(route => route.from === target || route.to === target).map(route => route.label)
  return [direct.length ? '涉及 ' + direct.join('、') : '当前没有记录到关联入口',
    isolated.length ? '从主世界将无法到达 ' + isolated.map(worldNameLabel).join('、') : '',
    list.worlds.some(world => !world.snapshot) ? '部分世界尚无入口记录' : ''].filter(Boolean).join('。')
}
async function toggle(world: WorldRegistryDto['worlds'][number]) {
  if (!writable.value) return
  const input = { instanceId: props.registry.instanceId, worldId: world.id, enabled: !world.enabled }
  if (input.enabled) { await change({ action: 'enabled', input }); return }
  busy.value = true
  let impact = '入口状态待核实'
  try { inventory.value = (await apiWorld.portals(props.registry.instanceId)).data; impact = affectedRoutes(world.id, inventory.value) }
  catch { /* A missing inventory does not prevent preserving a stopped world. */ }
  finally { busy.value = false }
  dialog.warning({ title: '停用' + worldNameLabel(world), content: `${impact}。世界和玩家存档保留，重新启用后随实例启动。`,
    positiveText: '停用世界', negativeText: '取消', onPositiveClick: () => change({ action: 'enabled', input }) })
}
async function lifecycle(start: boolean) {
  if (!hasPermission('instance:lifecycle') || busy.value || props.dirty) return
  busy.value = true; error.value = ''
  try {
    if (start) await apiInstance.startInstance(props.registry.instanceId)
    else await apiInstance.stopInstance(props.registry.instanceId)
    emit('changed')
    message.success(start ? '已提交整组启动' : '已提交整组停止')
  } catch (cause) { error.value = apiErrorMessage(cause, '实例操作失败') }
  finally { busy.value = false }
}
function confirmStop() {
  dialog.warning({ title: '停止整个房间', content: '所有运行中的世界将停止，在线玩家会断开连接。',
    positiveText: '停止实例', negativeText: '取消', onPositiveClick: () => lifecycle(false) })
}
</script>

<template>
  <NCard class="world-management-card mb-4">
    <div class="world-sections">
      <div class="world-layout" :class="{ 'has-portals': managed }">
        <div class="min-w-0 space-y-3">
          <header class="flex flex-wrap items-center justify-between gap-3">
            <h2 class="text-base font-medium">世界管理</h2>
            <div class="flex flex-wrap items-center gap-2">
              <NButton v-if="hasPermission('world:write')" type="primary" size="small" :disabled="!writable" @click="openAdd">
                <template #icon><FaIcon name="i-lucide:plus" /></template>
                新增世界
              </NButton>
              <NButton v-if="hasPermission('instance:lifecycle') && stopped" size="small" :disabled="busy || dirty" @click="lifecycle(true)">启动整个实例</NButton>
              <NButton v-if="hasPermission('instance:lifecycle') && status && !stopped" size="small" :disabled="busy || dirty" @click="confirmStop">停止整个实例</NButton>
              <NButton size="small" quaternary circle aria-label="刷新状态" title="刷新状态" :disabled="busy || dirty" @click="emit('changed')">
                <template #icon><FaIcon name="i-lucide:refresh-cw" /></template>
              </NButton>
            </div>
          </header>
          <NAlert v-if="error && !adding" type="error">{{ error }}</NAlert>
          <div v-if="managed || registry.unmanaged.length" class="space-y-2">
            <ul class="world-grid">
              <li v-for="world in registry.worlds.filter(item => item.configured)" :key="world.id" class="flex min-w-0 items-center gap-3 rounded-lg border border-border px-3 py-3">
                <span class="grid size-9 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
                  <FaIcon :name="world.kind === 'surface' ? 'i-lucide:trees' : 'i-lucide:mountain'" class="size-5" />
                </span>
                <div class="min-w-0 flex-1">
                  <h3 class="break-all text-sm font-medium">{{ worldNameLabel(world) }}</h3>
                  <p class="mt-0.5 text-xs text-muted-foreground">{{ world.role === 'master' && worldNameLabel(world) !== '主世界' ? '主世界' : world.kind === 'surface' ? '地上' : '洞穴' }} · {{ world.enabled ? '随实例启动' : '已停用' }}</p>
                </div>
                <NButton v-if="hasPermission('world:write') && managed && world.role !== 'master'" size="tiny" secondary :disabled="!writable" @click="toggle(world)">{{ world.enabled ? '停用' : '启用' }}</NButton>
              </li>
            </ul>
            <div v-for="world in registry.unmanaged" :key="world.directory" class="flex items-start gap-3 rounded-md border border-dashed border-border px-3 py-2">
              <FaIcon name="i-lucide:folder" class="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div class="min-w-0 flex-1 text-sm">
                <span class="break-all font-medium">{{ worldNameLabel(world) }}</span>
                <span class="ml-2 text-xs text-muted-foreground">待接管<span v-if="world.directory !== world.displayName"> · {{ world.directory }}</span></span>
                <details v-if="world.issues.length" class="mt-1 text-xs text-muted-foreground">
                  <summary class="w-fit cursor-pointer">查看配置问题</summary>
                  <ul class="mt-1 list-disc space-y-1 pl-4"><li v-for="issue in world.issues" :key="issue">{{ issue }}</li></ul>
                </details>
              </div>
              <NButton v-if="hasPermission('world:write')" size="tiny" secondary :disabled="!writable || !!world.issues.length || world.isMaster !== false" @click="adopt(world.directory)">接管</NButton>
            </div>
          </div>
          <p v-if="hasPermission('world:write') && status && (!stopped || dirty)" class="text-xs text-muted-foreground">{{ dirty ? '请先保存当前草稿再变更世界。' : '停服后可新增、接管或停用世界。' }}</p>
        </div>
        <WorldPortalPanel v-if="managed" :instance-id="registry.instanceId" class="portal-section" @observed="inventory = $event" />
      </div>
    </div>
    <NModal v-model:show="adding" preset="card" title="新增世界" class="max-w-[calc(100vw-2rem)]" style="width: 28rem">
      <form @submit.prevent="add">
        <NFormItem label="世界名称"><NInput v-model:value="name" aria-label="世界名称" :maxlength="128" /></NFormItem>
        <NFormItem label="地图类型"><NSelect v-model:value="kind" aria-label="地图类型" :options="[{ label: '地上', value: 'surface' }, { label: '洞穴', value: 'caves' }]" /></NFormItem>
        <NFormItem label="地图预设"><NSelect v-model:value="preset" aria-label="地图预设" :options="presets" /></NFormItem>
        <NFormItem label="种子（可选）"><NInput v-model:value="seed" aria-label="世界种子" :maxlength="15" :allow-input="v => /^\d*$/.test(v)" /></NFormItem>
        <NAlert v-if="error" type="error" class="mb-3">{{ error }}</NAlert>
        <div class="flex justify-end gap-2"><NButton @click="adding = false">取消</NButton><NButton type="primary" attr-type="submit" :loading="busy" :disabled="!name.trim() || !writable">新增世界</NButton></div>
      </form>
    </NModal>
  </NCard>
</template>

<style scoped>
.world-sections { container-type: inline-size; }
@media (max-width: 640px) {
  .world-management-card :deep(.n-card__content) { padding: 0.875rem; }
}
.world-layout { display: grid; gap: 1rem; }
.portal-section { min-width: 0; border-top: 1px solid oklch(var(--border)); padding-top: 1rem; }
@container (min-width: 62rem) {
  .world-layout.has-portals { grid-template-columns: minmax(0, 0.85fr) minmax(0, 1.15fr); gap: 1.5rem; }
  .portal-section { border-top: 0; padding-top: 0; border-left: 1px solid oklch(var(--border)); padding-left: 1.5rem; }
}
.world-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr));
  gap: 0.5rem;
}
</style>
