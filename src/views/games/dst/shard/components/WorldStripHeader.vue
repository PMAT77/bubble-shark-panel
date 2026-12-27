<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NAlert, NButton, NCard, NFormItem, NInput, NModal, NSelect, NTag, useDialog, useMessage } from 'naive-ui'
import type { WorldChange, WorldPortalList } from '../../../../../../shared/contracts/world-management'
import type { WorldRegistryDto } from '../../../../../../shared/contracts/world'
import apiWorld from '@/api/modules/world-config'
import apiWorldTemplate, { type WorldTemplateDto } from '@/api/modules/world-template'
import apiInstance from '@/api/modules/instance'
import type { SelectGroupOption, SelectOption } from 'naive-ui'
import { apiErrorMessage } from '@/utils/apiErrorMessage'
import { createRequestId } from '@/utils/requestId'
import { describeWorldPortals } from '../worldPortalPresentation'
import { worldNameLabel } from '../worldNameLabel'

defineOptions({
  name: 'WorldStripHeader',
})

const props = withDefaults(defineProps<{
  registry: WorldRegistryDto
  status?: string
  dirty: boolean
  dirtyWorlds?: ReadonlySet<string>
  selectedWorldId?: string
  selectable?: boolean
  portalList?: WorldPortalList | null
  hideInstanceLifecycle?: boolean
}>(), {
  selectable: false,
  portalList: null,
  hideInstanceLifecycle: false,
})

const emit = defineEmits<{
  changed: []
  select: [worldId: string]
}>()

const { auth: hasPermission } = useAppAuth()
const dialog = useDialog()
const message = useMessage()

const busy = ref(false)
const adding = ref(false)
const error = ref('')
const name = ref('')
const kind = ref<'surface' | 'caves'>('surface')
const preset = ref<Extract<WorldChange, { action: 'add' }>['input']['preset']>('SURVIVAL_TOGETHER')
const selectedTemplateId = ref<string | null>('official:surface:survival')
const templatesLoading = ref(false)
const officialTemplates = ref<WorldTemplateDto[]>([])
const customTemplates = ref<WorldTemplateDto[]>([])
const seed = ref('')
const requestId = ref('')

const templateSelectOptions = computed<Array<SelectGroupOption | SelectOption>>(() => {
  const official = officialTemplates.value.filter(item => item.worldKind === kind.value)
  const custom = customTemplates.value.filter(item => item.worldKind === kind.value)
  const groups: SelectGroupOption[] = []
  if (official.length > 0) {
    groups.push({
      type: 'group',
      label: '游戏官方预设',
      key: 'official',
      children: official.map(item => ({ label: item.name, value: item.id })),
    })
  }
  if (custom.length > 0) {
    groups.push({
      type: 'group',
      label: '自定义模板',
      key: 'custom',
      children: custom.map(item => ({ label: item.name, value: item.id })),
    })
  }
  if (groups.length > 0) {
    return groups
  }
  return kind.value === 'surface'
    ? [{ label: '标准生存', value: 'official:surface:survival' }]
    : [{ label: '标准洞穴', value: 'official:caves:standard' }]
})

const selectedTemplateSummary = computed(() => {
  const all = [...officialTemplates.value, ...customTemplates.value]
  return all.find(item => item.id === selectedTemplateId.value) ?? null
})

async function loadTemplatesForAdd() {
  if (!hasPermission('world:read')) return
  templatesLoading.value = true
  try {
    const { data } = await apiWorldTemplate.listWorldTemplates()
    officialTemplates.value = data.official
    customTemplates.value = data.custom
  }
  catch {
    // 加载失败时仍允许按默认预设创建
  }
  finally {
    templatesLoading.value = false
  }
}
const stopped = computed(() => props.status === 'stopped' || props.status === 'error')
const writable = computed(() => hasPermission('world:write') && stopped.value && !props.dirty && !busy.value)
const managed = computed(() => props.registry.source === 'manifest')
const configuredWorlds = computed(() => props.registry.worlds.filter(item => item.configured))

const portalStatsByWorld = computed(() => {
  if (!props.portalList) return new Map<string, { paired: number, total: number, live: boolean }>()
  const view = describeWorldPortals(props.portalList)
  return new Map(view.worlds.map(world => [world.worldId, {
    paired: world.pairedCount,
    total: world.totalCount,
    live: world.live,
  }]))
})

watch(kind, (value) => {
  preset.value = value === 'surface' ? 'SURVIVAL_TOGETHER' : 'DST_CAVE'
  selectedTemplateId.value = value === 'surface' ? 'official:surface:survival' : 'official:caves:standard'
})

watch(selectedTemplateSummary, (template) => {
  if (template && template.worldKind === kind.value) {
    preset.value = template.worldgenPreset
  }
})

function openAdd() {
  requestId.value = createRequestId()
  name.value = ''
  seed.value = ''
  kind.value = 'surface'
  preset.value = 'SURVIVAL_TOGETHER'
  selectedTemplateId.value = 'official:surface:survival'
  adding.value = true
  error.value = ''
  void loadTemplatesForAdd()
}

async function change(action: WorldChange) {
  if (!writable.value) return false
  busy.value = true
  error.value = ''
  try {
    await apiWorld.change(action)
    adding.value = false
    emit('changed')
    message.success('世界清单已保存')
    return true
  }
  catch (cause) {
    error.value = apiErrorMessage(cause, '世界操作失败')
    return false
  }
  finally {
    busy.value = false
  }
}

function add() {
  const chosenTemplate = selectedTemplateSummary.value
  return change({
    action: 'add',
    input: {
      instanceId: props.registry.instanceId,
      requestId: requestId.value,
      kind: kind.value,
      preset: chosenTemplate?.worldgenPreset ?? preset.value,
      templateId: chosenTemplate?.id ?? selectedTemplateId.value ?? null,
      displayName: name.value.trim(),
      seed: seed.value.trim() || null,
    },
  })
}

async function adopt(directory: string) {
  if (!writable.value) return
  const input = { instanceId: props.registry.instanceId, directory }
  busy.value = true
  error.value = ''
  try {
    await apiWorld.previewAdoption(input)
  }
  catch (cause) {
    error.value = apiErrorMessage(cause, '接管检查失败')
    return
  }
  finally {
    busy.value = false
  }
  dialog.warning({
    title: '接管已有世界',
    content: `备份整个房间后，将目录 ${directory} 中的存档纳入本实例，下次启动时加载。`,
    positiveText: '备份并接管',
    negativeText: '取消',
    onPositiveClick: () => change({ action: 'adopt', input }),
  })
}

function affectedRoutes(target: string, list: WorldPortalList): string {
  const primary = props.registry.worlds.find(item => item.role === 'master')?.id
  const routes = list.worlds.flatMap(local => (local.snapshot?.portals ?? []).flatMap((portal) => {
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
      for (const route of routes) {
        if (route.from === id && !seen.has(route.to)) queue.push(route.to)
      }
    }
    return seen
  }
  const before = reachable()
  const after = reachable(target)
  const isolated = list.worlds.filter(world => world.worldId !== target && before.has(world.worldId) && !after.has(world.worldId))
  const direct = routes.filter(route => route.from === target || route.to === target).map(route => route.label)
  return [
    direct.length ? `涉及 ${direct.join('、')}` : '当前没有记录到关联入口',
    isolated.length ? `从主世界将无法到达 ${isolated.map(worldNameLabel).join('、')}` : '',
    list.worlds.some(world => !world.snapshot) ? '部分世界尚无入口记录' : '',
  ].filter(Boolean).join('。')
}

async function toggle(world: WorldRegistryDto['worlds'][number]) {
  if (!writable.value) return
  const input = { instanceId: props.registry.instanceId, worldId: world.id, enabled: !world.enabled }
  if (input.enabled) {
    await change({ action: 'enabled', input })
    return
  }
  busy.value = true
  let impact = '入口状态待核实'
  try {
    const latest = props.portalList ?? (await apiWorld.portals(props.registry.instanceId)).data
    impact = affectedRoutes(world.id, latest)
  }
  catch {
    /* 缺少入口快照不阻塞停用已停止的世界 */
  }
  finally {
    busy.value = false
  }
  dialog.warning({
    title: `停用${worldNameLabel(world)}`,
    content: `${impact}。世界和玩家存档保留，重新启用后随实例启动。`,
    positiveText: '停用世界',
    negativeText: '取消',
    onPositiveClick: () => change({ action: 'enabled', input }),
  })
}

async function lifecycle(start: boolean) {
  if (!hasPermission('instance:lifecycle') || busy.value || props.dirty) return
  busy.value = true
  error.value = ''
  try {
    if (start) await apiInstance.startInstance(props.registry.instanceId)
    else await apiInstance.stopInstance(props.registry.instanceId)
    emit('changed')
    message.success(start ? '已提交整组启动' : '已提交整组停止')
  }
  catch (cause) {
    error.value = apiErrorMessage(cause, '实例操作失败')
  }
  finally {
    busy.value = false
  }
}

function confirmStop() {
  dialog.warning({
    title: '停止整个房间',
    content: '所有运行中的世界将停止，在线玩家会断开连接。',
    positiveText: '停止实例',
    negativeText: '取消',
    onPositiveClick: () => lifecycle(false),
  })
}

function selectWorldCard(worldId: string) {
  if (!props.selectable) return
  emit('select', worldId)
}
</script>

<template>
  <NCard class="world-strip-card mb-4" size="small">
    <div class="space-y-2.5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <!-- 紧凑世界切换卡片条 -->
        <div v-if="managed && configuredWorlds.length" class="flex min-w-0 flex-1 flex-wrap items-center gap-2" role="tablist" aria-label="世界切换与管理">
          <div
            v-for="world in configuredWorlds"
            :key="world.id"
            role="tab"
            :aria-selected="selectable ? selectedWorldId === world.id : undefined"
            :tabindex="selectable ? 0 : undefined"
            class="flex min-w-0 items-center gap-2.5 rounded-lg border px-2.5 py-1.5 transition"
            :class="[
              selectable ? 'cursor-pointer' : '',
              selectable && selectedWorldId === world.id
                ? 'border-primary bg-primary/10'
                : 'border-border bg-muted/20 hover:border-primary/40',
            ]"
            @click="selectWorldCard(world.id)"
            @keydown.enter.prevent="selectWorldCard(world.id)"
            @keydown.space.prevent="selectWorldCard(world.id)"
          >
            <span
              class="grid size-7 shrink-0 place-items-center rounded-md"
              :class="selectable && selectedWorldId === world.id ? 'bg-primary/15 text-primary' : 'bg-muted text-muted-foreground'"
            >
              <FaIcon :name="world.kind === 'surface' ? 'i-lucide:trees' : 'i-lucide:mountain'" class="size-4" />
            </span>

            <div class="min-w-0">
              <div class="flex items-center gap-1.5 text-sm font-medium leading-tight">
                <span class="max-w-36 truncate">{{ worldNameLabel(world) }}</span>
                <span
                  v-if="dirtyWorlds?.has(world.id)"
                  class="size-1.5 shrink-0 rounded-full bg-amber-500"
                  title="有未保存修改"
                />
                <NTag v-if="world.role === 'master'" size="tiny" :bordered="false">
                  主
                </NTag>
                <NTag v-if="!world.enabled" size="tiny" :bordered="false" type="default">
                  已停用
                </NTag>
              </div>
              <div class="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                <span>{{ world.kind === 'surface' ? '地上' : '洞穴' }}</span>
                <template v-if="portalStatsByWorld.get(world.id)?.total">
                  <span>·</span>
                  <span>入口 {{ portalStatsByWorld.get(world.id)!.paired }}/{{ portalStatsByWorld.get(world.id)!.total }}</span>
                </template>
              </div>
            </div>

            <NButton
              v-if="hasPermission('world:write') && managed && world.role !== 'master'"
              size="tiny"
              secondary
              :disabled="!writable"
              class="ml-1 shrink-0"
              @click.stop="toggle(world)"
            >
              {{ world.enabled ? '停用' : '启用' }}
            </NButton>
          </div>
        </div>

        <h2 v-else class="text-base font-medium">
          世界管理
        </h2>

        <!-- 实例与结构管理动作 -->
        <div class="flex shrink-0 flex-wrap items-center gap-2">
          <NButton
            v-if="hasPermission('world:write')"
            type="primary"
            size="small"
            :disabled="!writable"
            @click="openAdd"
          >
            <template #icon><FaIcon name="i-lucide:plus" /></template>
            新增世界
          </NButton>
          <NButton
            v-if="!hideInstanceLifecycle && hasPermission('instance:lifecycle') && stopped"
            size="small"
            :disabled="busy || dirty"
            @click="lifecycle(true)"
          >
            启动实例
          </NButton>
          <NButton
            v-if="!hideInstanceLifecycle && hasPermission('instance:lifecycle') && status && !stopped"
            size="small"
            :disabled="busy || dirty"
            @click="confirmStop"
          >
            停止实例
          </NButton>
          <NButton
            size="small"
            quaternary
            circle
            aria-label="刷新状态"
            title="刷新状态"
            :disabled="busy || dirty"
            @click="emit('changed')"
          >
            <template #icon><FaIcon name="i-lucide:refresh-cw" /></template>
          </NButton>
        </div>
      </div>

      <NAlert v-if="error && !adding" type="error" :bordered="false">
        {{ error }}
      </NAlert>

      <!-- 待接管世界轻量条 -->
      <div
        v-for="world in registry.unmanaged"
        :key="world.directory"
        class="flex flex-wrap items-start justify-between gap-2 border-t border-border pt-2 text-xs"
      >
        <div class="flex min-w-0 flex-1 items-start gap-2">
          <FaIcon name="i-lucide:folder" class="mt-0.5 size-4 shrink-0 text-amber-500" />
          <div class="min-w-0">
            <span class="break-all font-medium">{{ worldNameLabel(world) }}</span>
            <span class="ml-1.5 text-muted-foreground">
              待接管<span v-if="world.directory !== world.displayName"> · {{ world.directory }}</span>
            </span>
            <details v-if="world.issues.length" class="mt-1 text-muted-foreground">
              <summary class="w-fit cursor-pointer">
                查看配置问题（{{ world.issues.length }}）
              </summary>
              <ul class="mt-1 list-disc space-y-0.5 pl-4">
                <li v-for="issue in world.issues" :key="issue">
                  {{ issue }}
                </li>
              </ul>
            </details>
          </div>
        </div>
        <NButton
          v-if="hasPermission('world:write')"
          size="tiny"
          secondary
          :disabled="!writable || !!world.issues.length || world.isMaster !== false"
          @click="adopt(world.directory)"
        >
          接管
        </NButton>
      </div>

      <p v-if="hasPermission('world:write') && status && (!stopped || dirty)" class="text-xs text-muted-foreground">
        {{ dirty ? '请先保存当前草稿再变更世界。' : '停服后可新增、接管或停用世界。' }}
      </p>
    </div>
  </NCard>

  <NModal v-model:show="adding" preset="card" title="新增世界" class="max-w-[calc(100vw-2rem)]" style="width: 28rem">
    <form @submit.prevent="add">
      <NFormItem label="世界名称">
        <NInput v-model:value="name" aria-label="世界名称" :maxlength="128" />
      </NFormItem>
      <NFormItem label="地图类型">
        <NSelect v-model:value="kind" aria-label="地图类型" :options="[{ label: '地上', value: 'surface' }, { label: '洞穴', value: 'caves' }]" />
      </NFormItem>
      <NFormItem label="预设模板">
        <NSelect
          v-model:value="selectedTemplateId"
          aria-label="预设模板"
          :loading="templatesLoading"
          :options="templateSelectOptions"
          filterable
        />
      </NFormItem>
      <p v-if="selectedTemplateSummary?.description" class="-mt-2 mb-3 text-xs text-muted-foreground">
        {{ selectedTemplateSummary.description }}
      </p>
      <NFormItem label="种子（可选）">
        <NInput v-model:value="seed" aria-label="世界种子" :maxlength="15" :allow-input="v => /^\d*$/.test(v)" />
      </NFormItem>
      <NAlert v-if="error" type="error" class="mb-3">
        {{ error }}
      </NAlert>
      <div class="flex justify-end gap-2">
        <NButton @click="adding = false">
          取消
        </NButton>
        <NButton type="primary" attr-type="submit" :loading="busy" :disabled="!name.trim() || !writable">
          新增世界
        </NButton>
      </div>
    </form>
  </NModal>
</template>
