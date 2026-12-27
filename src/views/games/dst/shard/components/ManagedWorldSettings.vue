<script setup lang="ts">
import { computed, onActivated, ref, watch } from 'vue'
import { NAlert, NButton, NFormItem, NInputNumber, NSelect, NTabPane, NTabs, NTag, useDialog, useMessage } from 'naive-ui'
import apiWorld, { type WorldConfig, type WorldConfigIssue, type WorldConfigList, type WorldConfigSave } from '@/api/modules/world-config'
import apiInstance from '@/api/modules/instance'
import { useNarrowFormLayout } from '@/composables/useNarrowFormLayout'
import { routeToOpsBackups } from '@/navigation/game-routes'
import { isDesktopRouteName, isWorldSettingsRouteName } from '@/views/desktop/desktop-routes'
import { keyboardTabProps } from '@/utils/keyboardTab'
import { dstSeasonLabel } from '@/views/node/instance/instanceCommandShortcuts'
import { worldConfigSaveSchema } from '../../../../../../shared/contracts/world-config'
import type { WorldPortalList } from '../../../../../../shared/contracts/world-management'
import ConfigActionBar from '@/components/ConfigActionBar.vue'
import ShardMapPanel from './ShardMapPanel.vue'
import ShardWorldgenSection from './ShardWorldgenSection.vue'
import ShardWorldRulesSection from './ShardWorldRulesSection.vue'
import ShardModsSection from './ShardModsSection.vue'
import WorldTemplateBar from './WorldTemplateBar.vue'
import type { WorldTemplateDto } from '@/api/modules/world-template'
import { applyLeveldataOverridesFromServer } from '../utils/leveldataOverrides'
import { buildAppliedOverrides } from '../utils/worldTemplateApply'
import { worldNameLabel } from '../worldNameLabel'

const props = withDefaults(defineProps<{
  initial: WorldConfigList
  selectedWorldId?: string
  portalList?: WorldPortalList | null
  hideWorldSelector?: boolean
  active?: boolean
}>(), {
  portalList: null,
  hideWorldSelector: false,
  active: true,
})
const emit = defineEmits<{
  dirtyChange: [dirty: boolean]
  dirtyWorldsChange: [worldIds: string[]]
  'update:selectedWorldId': [worldId: string]
  openPortals: [payload: { worldId?: string, portalId?: string }]
  tabChange: [tab: string]
}>()
const { auth: hasPermission } = useAppAuth()
const router = useRouter()
const route = useRoute()
const { isNarrowViewport } = useNarrowFormLayout()
const message = useMessage(); const dialog = useDialog()
const data = ref(props.initial)
const selected = ref(props.selectedWorldId && props.initial.worlds.some(w => w.id === props.selectedWorldId)
  ? props.selectedWorldId
  : (props.initial.worlds[0]?.id ?? ''))
watch(() => props.selectedWorldId, (next) => {
  if (next && data.value.worlds.some(w => w.id === next)) {
    selected.value = next
  }
})
watch(selected, (next) => {
  if (next && next !== props.selectedWorldId) {
    emit('update:selectedWorldId', next)
  }
})
const tab = ref('rules')
watch(tab, value => emit('tabChange', value), { immediate: true })
const isMapTab = computed(() => tab.value === 'map')
const showActionBar = computed(() => props.active && !['map', 'mods'].includes(tab.value) && hasPermission('world:write'))
const busy = ref(false)
const readingSeeds = ref(new Set<string>())
const reading = computed(() => readingSeeds.value.has(selected.value))
type Draft = { serverPort: number | null, steamAuthPort: number | null, steamMasterPort: number | null,
  preset: WorldConfig['worldgenPreset'], rules: Record<string, string>, worldgen: Record<string, string>, seed: string }
const drafts = ref<Record<string, Draft>>({}); const saved = ref<Record<string, Draft>>({})
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value))
const kindFor = (world: WorldConfig) => world.kind === 'surface' ? 'master' as const : 'caves' as const
function seedInputValue(world: WorldConfig) {
  return world.worldSeed ?? (world.worldGenerated ? world.currentWorldSeed : null) ?? ''
}

function initialize(world: WorldConfig) {
  const draft: Draft = { serverPort: world.serverPort, steamAuthPort: world.steamAuthPort, steamMasterPort: world.steamMasterPort,
    preset: world.worldgenPreset, rules: {}, worldgen: {}, seed: seedInputValue(world) }
  applyLeveldataOverridesFromServer(draft.rules, 'rules', kindFor(world), world.overrides)
  applyLeveldataOverridesFromServer(draft.worldgen, 'worldgen', kindFor(world), world.overrides)
  drafts.value[world.id] = draft; saved.value[world.id] = clone(draft)
}
for (const world of data.value.worlds) initialize(world)
const dirty = (id: string) => JSON.stringify(drafts.value[id]) !== JSON.stringify(saved.value[id])
const dirtyWorldIds = computed(() => data.value.worlds.filter(world => dirty(world.id)).map(world => world.id))
const anyDirty = computed(() => dirtyWorldIds.value.length > 0)
watch(anyDirty, value => emit('dirtyChange', value), { immediate: true })
watch(dirtyWorldIds, value => emit('dirtyWorldsChange', value), { immediate: true })
watch(() => props.initial, value => {
  if (anyDirty.value) return
  data.value = value
  for (const world of value.worlds) initialize(world)
})
const world = computed(() => data.value.worlds.find(world => world.id === selected.value))
const draft = computed(() => drafts.value[selected.value])
const configurationIssueSignature = computed(() => JSON.stringify(world.value?.configurationIssues ?? []))
const configurationIssueDismissalKey = computed(() => world.value
  ? `bsp:dst-world-config-issue-dismissed:${data.value.instanceId}:${world.value.id}`
  : '')
const configurationIssueDismissed = ref(false)
watch([configurationIssueDismissalKey, configurationIssueSignature], ([key, signature]) => {
  if (!key || signature === '[]') {
    configurationIssueDismissed.value = false
    return
  }
  try { configurationIssueDismissed.value = localStorage.getItem(key) === signature }
  catch { configurationIssueDismissed.value = false }
}, { immediate: true })
function dismissConfigurationIssue() {
  configurationIssueDismissed.value = true
  const key = configurationIssueDismissalKey.value
  if (!key) return
  try { localStorage.setItem(key, configurationIssueSignature.value) }
  catch { /* 当前页面仍允许关闭，浏览器存储不可用时不持久化。 */ }
}
const seedPending = computed(() => !!world.value?.worldGenerated && (draft.value?.seed !== saved.value[selected.value]?.seed
  || world.value.worldSeed !== null && world.value.worldSeed !== world.value.currentWorldSeed))
const options = computed(() => data.value.worlds.map(world => ({ value: world.id, label: `${worldNameLabel(world)}${dirty(world.id) ? ' *' : ''}${!world.enabled ? '（已停用）' : ''}${!world.configurationEditable ? '（只读）' : ''}` })))
const canWrite = computed(() => hasPermission('world:write') && !!world.value?.configured && !!world.value.configurationEditable && !!draft.value?.preset)
const portsEditable = computed(() => canWrite.value && hasPermission('instance:ports') && ['stopped', 'error'].includes(data.value.instanceStatus))
const currentState = ref('')
let stateVersion = 0
watch(selected, async id => {
  const version = ++stateVersion
  currentState.value = ''
  if (!hasPermission('instance.console:read')) return
  try {
    const { data: state } = await apiInstance.getManagedWorldState(data.value.instanceId, id)
    if (version === stateVersion && state.available) {
      const season = state.season ? ` · ${dstSeasonLabel(state.season)}` : ''
      currentState.value = `第 ${(state.cycles ?? 0) + 1} 天${season}`
    }
  }
  catch { /* 未运行或没有查询权限时不干扰配置编辑。 */ }
}, { immediate: true })

function changes(current: Record<string, string>, baseline: Record<string, string>) {
  return Object.fromEntries(Object.entries(current).filter(([key, value]) => baseline[key] !== value))
}
function handleApplyManagedTemplate(payload: { template: WorldTemplateDto, includeWorldgen: boolean }) {
  const current = world.value
  const currentDraft = draft.value
  const baseline = saved.value[selected.value]
  if (!current || !currentDraft) return
  const shard = kindFor(current)
  currentDraft.rules = buildAppliedOverrides(
    shard,
    'rules',
    payload.template.ruleOverrides,
    currentDraft.rules,
    baseline?.rules,
  )
  if (payload.includeWorldgen && !current.worldGenerated) {
    currentDraft.preset = payload.template.worldgenPreset
    currentDraft.worldgen = buildAppliedOverrides(
      shard,
      'worldgen',
      payload.template.worldgenOverrides,
      currentDraft.worldgen,
      baseline?.worldgen,
    )
  }
}

function configIssueLabel(issue: WorldConfigIssue) {
  return `${issue.file}${issue.key !== null ? ` · ${issue.key || '空键名'}` : ''}：${issue.reason}`
}
function configDirty(id: string) {
  const current = world.value
  if (!current?.worldGenerated) return dirty(id)
  const withoutSeed = (value: Draft) => { const { seed: _seed, ...fields } = value; return fields }
  return JSON.stringify(withoutSeed(drafts.value[id]!)) !== JSON.stringify(withoutSeed(saved.value[id]!))
}
async function save(restart = false, seedOnly = false) {
  const current = world.value
  if (!current || !canWrite.value || busy.value) return
  const id = current.id; const instanceId = data.value.instanceId
  const submitted = clone(drafts.value[id]!); const baseline = saved.value[id]!
  const payload: WorldConfigSave = { instanceId, worldId: id, worldgenPreset: submitted.preset! }
  if (!seedOnly) {
    payload.worldRuleOverrides = changes(submitted.rules, baseline.rules)
    if (!current.worldGenerated) payload.worldgenOverrides = changes(submitted.worldgen, baseline.worldgen)
    if (['serverPort', 'steamAuthPort', 'steamMasterPort'].some(key => submitted[key as keyof Draft] !== baseline[key as keyof Draft])) {
      payload.serverPort = submitted.serverPort!; payload.steamAuthPort = submitted.steamAuthPort!; payload.steamMasterPort = submitted.steamMasterPort!
    }
  }
  if (seedOnly || !current.worldGenerated) payload.worldSeed = submitted.seed || null
  if (!worldConfigSaveSchema.safeParse(payload).success) { message.error('请检查预设、端口和种子'); return }
  busy.value = true
  try {
    await apiWorld.save(payload)
    if (payload.worldSeed !== undefined) {
      current.worldSeed = payload.worldSeed
      // 留空保存会清除下次生成的指定种子，输入框恢复显示当前存档种子。
      drafts.value[id]!.seed = seedInputValue(current)
    }
    const seed = seedInputValue(current)
    saved.value[id] = seedOnly ? { ...baseline, seed } : { ...submitted, seed }
    if (restart) {
      await apiInstance.restartInstance(instanceId)
      message.success('已保存，全部世界正在重启')
    }
    else message.success(seedOnly ? '下次生成种子已保存' : '世界配置已保存')
  }
  catch { /* 请求层展示失败原因，保留尚未提交的草稿。 */ }
  finally { busy.value = false }
}
function saveAndRestart() {
  dialog.warning({ title: '保存并重启全部世界', content: '当前实例的所有世界将停止并重新启动，在线玩家会断线。',
    positiveText: '保存并重启', negativeText: '取消', onPositiveClick: () => save(true) })
}
async function readSeed(background = false) {
  const current = world.value
  if (!current?.enabled || current.containerStatus !== 'running' || readingSeeds.value.has(current.id)) return
  const instanceId = data.value.instanceId
  const worldId = current.id
  readingSeeds.value.add(worldId)
  try {
    const { data: result } = await apiWorld.readSeed(instanceId, worldId, background)
    if (data.value.instanceId !== instanceId) return
    const target = data.value.worlds.find(item => item.id === worldId)
    if (!target) return
    if (!result.available || result.seed === null) {
      if (!background) message.warning(result.message ?? '未读到当前种子')
      return
    }
    const input = drafts.value[worldId]!
    const baseline = saved.value[worldId]!
    const seedEdited = input.seed !== baseline.seed
    target.currentWorldSeed = result.seed
    baseline.seed = seedInputValue(target)
    if (!seedEdited) input.seed = baseline.seed
    if (!background && input.seed !== result.seed) {
      message.info(`读到当前种子 ${result.seed}，已保留输入内容`)
    }
  }
  catch { /* 请求层展示失败原因，已有种子与草稿保持原值。 */ }
  finally { readingSeeds.value.delete(worldId) }
}

function refreshSelectedSeed() {
  const route = router.currentRoute.value
  if (isWorldSettingsRouteName(route.name) && route.params.instanceId === data.value.instanceId
    && world.value?.worldGenerated && hasPermission('world:read')) void readSeed(true)
}
watch([selected, () => world.value?.worldGenerated, () => world.value?.enabled, () => world.value?.containerStatus],
  refreshSelectedSeed, { immediate: true })
onActivated(refreshSelectedSeed)
</script>

<template>
  <div :class="[isMapTab ? 'flex flex-col gap-4 xl:min-h-0 xl:flex-1' : 'space-y-4', showActionBar ? 'pb-20' : '']">
    <div v-if="!hideWorldSelector" class="flex shrink-0 flex-wrap items-center gap-3">
      <label for="managed-world" class="text-sm">世界</label>
      <NSelect v-model:value="selected" :input-props="{ id: 'managed-world', 'aria-label': '世界' }" :options="options" class="w-72 max-w-full" />
      <NTag v-if="world" size="small" :bordered="false">{{ world.role === 'master' ? '主世界' : '从世界' }} · {{ world.kind === 'surface' ? '地上' : '洞穴' }}</NTag>
      <span v-if="currentState" class="text-sm">{{ currentState }}</span>
    </div>
    <div v-else-if="world" class="flex shrink-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span class="font-medium text-foreground">{{ worldNameLabel(world) }}</span>
      <NTag size="tiny" :bordered="false">{{ world.role === 'master' ? '主世界' : '从世界' }} · {{ world.kind === 'surface' ? '地上' : '洞穴' }}</NTag>
      <span v-if="currentState">{{ currentState }}</span>
    </div>
    <template v-if="world && draft">
      <NAlert v-if="world.configurationIssues.length && !configurationIssueDismissed" type="warning" :bordered="false" class="shrink-0" closable @close="dismissConfigurationIssue">
        <p>此世界包含面板暂不支持安全编辑的配置，已设为只读；原配置文件保持不变。</p>
        <ul class="mt-2 list-disc space-y-1 pl-5">
          <li v-for="issue in world.configurationIssues" :key="`${issue.file}:${issue.key ?? ''}:${issue.reason}`">{{ configIssueLabel(issue) }}</li>
        </ul>
      </NAlert>
      <NAlert v-else-if="!world.configured || !draft.preset" type="warning" :bordered="false" class="shrink-0">该世界配置缺失或预设无法识别，请先核对文件。</NAlert>
      <WorldTemplateBar
        v-if="tab === 'rules' || tab === 'worldgen'"
        :shard="kindFor(world)"
        :worldgen-preset="draft.preset"
        :world-rules="draft.rules"
        :worldgen-config="draft.worldgen"
        :world-generated="world.worldGenerated"
        :disabled="!canWrite || busy"
        @apply-template="handleApplyManagedTemplate"
      />
      <NTabs v-model:value="tab" type="line" :placement="isNarrowViewport ? 'top' : 'left'" size="small" :class="['world-settings-tabs mt-2', isMapTab ? 'xl:min-h-0 xl:flex-1' : '']">
        <NTabPane :tab-props="keyboardTabProps(tab === 'rules')" name="rules" tab="世界规则">
          <ShardWorldRulesSection v-model="draft.rules" :shard="kindFor(world)" :disabled="!canWrite || busy" />
        </NTabPane>
        <NTabPane :tab-props="keyboardTabProps(tab === 'worldgen')" name="worldgen" tab="世界生成">
          <ShardWorldgenSection v-if="draft.preset" v-model="draft.preset" v-model:worldgen-config="draft.worldgen" v-model:world-seed="draft.seed"
            :shard="kindFor(world)" :shard-folder="world.directory" :world-generated="world.worldGenerated" :disabled="!canWrite"
            :allow-regenerate="false" :busy="busy" :reading="reading" :instance-running="world.enabled && world.containerStatus === 'running'"
            :seed-pending="seedPending" @read="readSeed()" />
          <NButton v-if="world.worldGenerated && hasPermission('world:write')" class="mt-4" :disabled="!canWrite || busy || draft.seed === saved[world.id]?.seed" @click="save(false, true)">保存下次生成种子</NButton>
          <RouterLink
            v-if="world.enabled && hasPermission('world:reset') && (isDesktopRouteName(route.name) || hasPermission('backup:read'))"
            class="inline-block mt-4 ml-3 text-sm text-primary underline"
            :to="routeToOpsBackups(data.instanceId, 'snapshots')"
          >
            前往存档点与回档
          </RouterLink>
        </NTabPane>
        <NTabPane :tab-props="keyboardTabProps(tab === 'network')" name="network" tab="端口">
          <p v-if="!portsEditable" class="mb-4 text-sm">{{ world.configurationIssues.length ? '该世界存在无法安全编辑的配置，端口也暂不可修改。' : '修改端口需要端口权限，并先停止全部世界。' }}</p>
          <div class="max-w-60 space-y-2">
            <NFormItem label="游戏端口"><NInputNumber v-model:value="draft.serverPort" :min="1" :max="65535" :disabled="!portsEditable || busy" /></NFormItem>
            <NFormItem label="Steam 认证端口"><NInputNumber v-model:value="draft.steamAuthPort" :min="1" :max="65535" :disabled="!portsEditable || busy" /></NFormItem>
            <NFormItem label="Steam 主端口"><NInputNumber v-model:value="draft.steamMasterPort" :min="1" :max="65535" :disabled="!portsEditable || busy" /></NFormItem>
          </div>
        </NTabPane>
        <NTabPane :tab-props="keyboardTabProps(tab === 'map')" name="map" tab="地形图" :class="isMapTab ? 'xl:flex xl:min-h-0 xl:min-w-0 xl:flex-1 xl:flex-col' : ''">
          <ShardMapPanel
            :key="world.id"
            :instance-id="data.instanceId"
            :world-id="world.id"
            :display-name="worldNameLabel(world)"
            :shard="kindFor(world)"
            :portal-list="portalList"
            can-open-portals
            @open-portals="emit('openPortals', $event)"
          />
        </NTabPane>
        <NTabPane :tab-props="keyboardTabProps(tab === 'mods')" name="mods" tab="Mod"><ShardModsSection :instance-id="data.instanceId" /></NTabPane>
      </NTabs>
      <ConfigActionBar v-if="showActionBar" :dirty="canWrite && configDirty(world.id)" :reset-dirty="dirty(world.id)" :busy="busy" :saving="busy"
        :status-text="dirty(world.id) ? '有未保存的修改' : '已保存'" :restart-disabled="!canWrite"
        :show-restart="hasPermission('instance:lifecycle')" :restart-needed="data.instanceStatus === 'running'"
        @save="save()" @save-and-restart="saveAndRestart" @reset="drafts[world.id] = clone(saved[world.id]!)" />
    </template>
  </div>
</template>
