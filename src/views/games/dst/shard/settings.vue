<script setup lang="ts">
/** 当前账号的权限判定；按钮级隐藏用，后端仍是唯一的安全边界 */
const { auth: hasPermission } = useAppAuth()

import type {
  CavesWorldgenPreset,
  MasterWorldgenPreset,
  ShardId,
  ShardListDto,
  ShardSavePayload,
  ShardSummaryDto,
} from '@/api/modules/shard'
import { CAVES_WORLDGEN_PRESETS, MASTER_WORLDGEN_PRESETS } from '../../../../../shared/constants/world-presets'
import {
  NAlert,
  NButton,
  NEmpty,
  NSpin,
  NTabPane,
  NTabs,
  NTag,
  useDialog,
  useMessage,
  useNotification,
} from 'naive-ui'
import { computed, h, onActivated, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import apiInstance from '@/api/modules/instance'
import apiShard from '@/api/modules/shard'
import apiWorld, { type WorldConfigList } from '@/api/modules/world-config'
import type { WorldRegistryDto } from '../../../../../shared/contracts/world'
import type { WorldPortalList } from '../../../../../shared/contracts/world-management'
import WorldStripHeader from './components/WorldStripHeader.vue'
import WorldPortalWorkspace from './components/WorldPortalWorkspace.vue'
import ManagedWorldSettings from './components/ManagedWorldSettings.vue'
import SeedRegenerateModal from './components/SeedRegenerateModal.vue'
import ShardConfigPane, { type ShardSubTab } from './components/ShardConfigPane.vue'
import ShardModsSection from './components/ShardModsSection.vue'
import { describeWorldPortals } from './worldPortalPresentation'
import { worldNameLabel } from './worldNameLabel'
import { keyboardTabProps } from '@/utils/keyboardTab'
import { useHostMemoryGuidance } from '@/composables/useHostMemoryGuidance'
import { useNarrowFormLayout } from '@/composables/useNarrowFormLayout'
import { useUnsavedChangesGuard } from '@/composables/useUnsavedChangesGuard'
import ConfigActionBar from '@/components/ConfigActionBar.vue'
import WorldMaintenanceStatus from '@/components/WorldMaintenanceStatus.vue'
import {
  routeToConsoleMonitor,
  routeToDstRoomSettings,
  routeToDstWorldList,
} from '@/navigation/game-routes'
import { isDesktopRouteName } from '@/views/desktop/desktop-routes'
import { isInstanceInstallingStatus } from '@/views/node/instance/instanceDisplay'
import { resolveShardDisplayStatus, statusTagType } from '@/constants/statusDictionary'
import { tryNotifyHostMemoryPressure } from '@/utils/hostMemoryPressure'
import { apiErrorMessage } from '@/utils/apiErrorMessage'
import {
  formatPortConflictDetail,
  getPortConflictDialogLabels,
  isInstancePortConflictError,
} from '@/utils/instancePortConflict'
import { buildWorldSavePayload, refreshWorldPorts, savedWorldDraft, worldDraftChanged, type WorldDraft } from './worldDraft'
import { applyLeveldataOverridesFromServer } from './utils/leveldataOverrides'
import { describeShardPayloadIssues, shardPortRules } from './shardValidation'
import { useShardSeedActions } from './composables/useShardSeedActions'

type ShardSaveOperation = `${ShardId}:${'save' | 'restart'}`

defineOptions({
  name: 'DstWorldSettings',
})

const route = useRoute()
const router = useRouter()
const dialog = useDialog()
const message = useMessage()
const notification = useNotification()

const { isNarrowViewport, formLabelPlacement, formLabelWidth } = useNarrowFormLayout(140)
const { guidance: hostMemoryGuidance } = useHostMemoryGuidance()

const instanceId = computed(() => String(route.params.instanceId ?? ''))
const isDesktopEmbedded = computed(() => isDesktopRouteName(route.name))
const loading = ref(false)
const configError = ref('')
const activeSaveOperation = shallowRef<ShardSaveOperation | null>(null)
const isSaving = computed(() => activeSaveOperation.value !== null)
/** 「重置」按钮自身的 loading（重新拉取远端配置） */
const resetting = ref(false)
const shardList = ref<ShardListDto | null>(null)
const registryView = ref<WorldRegistryDto | null>(null)
const managedConfig = ref<WorldConfigList | null>(null)
const managedDirty = ref(false)
const managedDirtyWorlds = ref<Set<string>>(new Set())
const selectedManagedWorldId = ref('')
const managedViewMode = ref<'world' | 'portals'>('world')
const managedActiveTab = ref('rules')
const portalWorkspaceMode = ref<'maps' | 'topo'>('maps')
const portalList = ref<WorldPortalList | null>(null)
const portalsReading = ref(false)
const portalsError = ref('')
const portalFocus = ref<{ worldId?: string, portalId?: string } | null>(null)

const portalSummary = computed(() => describeWorldPortals(portalList.value ?? { worlds: [] }))
const activeManagedWorldLabel = computed(() => {
  const current = managedConfig.value?.worlds.find(w => w.id === selectedManagedWorldId.value)
  return current ? worldNameLabel(current) : ''
})

const saveAndRestartDisabled = computed(() =>
  isInstanceInstallingStatus(shardList.value?.instanceStatus),
)

const saveAndRestartDisabledTitle = computed(() =>
  saveAndRestartDisabled.value ? '实例安装完成后才可保存并重启' : undefined,
)

const mainTab = ref<'surface' | 'caves' | 'mods'>('surface')
const surfaceSubTab = ref<ShardSubTab>('rules')
const cavesSubTab = ref<ShardSubTab>('rules')
const allocatingPorts = ref(false)

const masterWorldRules = ref<Record<string, string>>({})
const cavesWorldRules = ref<Record<string, string>>({})
const masterWorldgenConfig = ref<Record<string, string>>({})
const cavesWorldgenConfig = ref<Record<string, string>>({})
/** 世界种子输入：空串表示留空（由游戏随机），只在生成地图时被读取 */
const masterWorldSeed = ref('')
const cavesWorldSeed = ref('')

/** 服务端当前已保存的世界规则快照，用于保存时做差异提交（未修改项不下发） */
const persistedMasterOverrides = ref<Record<string, string>>({})
const persistedCavesOverrides = ref<Record<string, string>>({})

const masterPaneRef = ref<InstanceType<typeof ShardConfigPane> | null>(null)
const cavesPaneRef = ref<InstanceType<typeof ShardConfigPane> | null>(null)

const masterForm = reactive({
  serverPort: 10999,
  steamAuthPort: 8766,
  steamMasterPort: 12346,
  worldgenPreset: 'SURVIVAL_TOGETHER' as MasterWorldgenPreset,
})

const cavesForm = reactive({
  serverPort: 11000,
  steamAuthPort: 8768,
  steamMasterPort: 12348,
  worldgenPreset: 'DST_CAVE' as CavesWorldgenPreset,
})

const pageTitle = computed(() => managedConfig.value || shardList.value
  ? `世界设置 · ${(managedConfig.value ?? shardList.value)!.instanceName}`
  : '世界设置')

const shardForms = {
  master: { form: masterForm, paneRef: masterPaneRef, rules: masterWorldRules, worldgen: masterWorldgenConfig, seed: masterWorldSeed, overrides: persistedMasterOverrides },
  caves: { form: cavesForm, paneRef: cavesPaneRef, rules: cavesWorldRules, worldgen: cavesWorldgenConfig, seed: cavesWorldSeed, overrides: persistedCavesOverrides },
}

const savedDrafts = ref<Partial<Record<ShardId, WorldDraft>>>({})

function captureDraft(shard: ShardId): WorldDraft {
  const { form, rules, worldgen, seed } = shardForms[shard]
  return { form: { ...form }, rules: { ...rules.value }, worldgen: { ...worldgen.value }, seed: seed.value }
}

function shardDirty(shard: ShardId, configOnly = false) {
  return worldDraftChanged(captureDraft(shard), savedDrafts.value[shard],
    Boolean(shardList.value?.shards.find(item => item.id === shard)?.worldGenerated), configOnly)
}
const formDirty = computed(() => managedDirty.value || shardDirty('master') || shardDirty('caves'))

useUnsavedChangesGuard(formDirty)

/** 底部保存栏作用于当前激活的分片（模组页签不保存） */
const currentShardId = computed<ShardId>(() => (mainTab.value === 'caves' ? 'caves' : 'master'))

const clusterShardEnabled = computed(() => Boolean(shardList.value?.clusterShardEnabled))
const instanceRunning = computed(() => shardList.value?.instanceStatus === 'running')
const masterShard = computed(() => shardList.value?.shards.find(s => s.id === 'master'))
const cavesShard = computed(() => shardList.value?.shards.find(s => s.id === 'caves'))
const currentShard = computed(() => currentShardId.value === 'master' ? masterShard.value : cavesShard.value)
const currentConfigDirty = computed(() => shardDirty(currentShardId.value, true))
const showSaveBar = computed(() => mainTab.value !== 'mods'
  && (mainTab.value !== 'caves' || (clusterShardEnabled.value && cavesSubTab.value !== 'map'))
  && (mainTab.value !== 'surface' || surfaceSubTab.value !== 'map'))

const isPortalMapsFillActive = computed(() =>
  Boolean(managedConfig.value && registryView.value && managedViewMode.value === 'portals' && portalWorkspaceMode.value === 'maps'),
)

const isSingleMapFillActive = computed(() => {
  if (managedConfig.value && registryView.value) {
    return managedViewMode.value === 'world' && managedActiveTab.value === 'map'
  }
  if (!managedConfig.value && shardList.value) {
    return (mainTab.value === 'surface' && surfaceSubTab.value === 'map')
      || (mainTab.value === 'caves' && clusterShardEnabled.value && cavesSubTab.value === 'map')
  }
  return false
})

const {
  readingShards,
  seedModalVisible,
  seedConfirmName,
  selectedSeed,
  maintenanceOperation,
  maintenanceBusy,
  maintenanceSubmitting,
  backupBefore,
  seedResetLoading,
  clearSeedTracking,
  updateWorldSeedDraft,
  readCurrentWorldSeed,
  autoProbeMissingSeeds,
  confirmResetWorldWithSeed,
  resetWorldWithSeed,
  continueWithoutBackup,
  recheck,
} = useShardSeedActions({
  instanceId,
  shardList,
  instanceRunning,
  isSaving,
  savedDrafts,
  getSeedRef: shard => shardForms[shard].seed,
  canMaintain: () => !managedConfig.value && (hasPermission('world:reset') || hasPermission('world:rollback') || hasPermission('console:command')),
  message,
})

const draftBusy = computed(() => isSaving.value || resetting.value || maintenanceBusy.value || allocatingPorts.value)
const configReadOnly = computed(() => !hasPermission('world:write') || draftBusy.value)
const seedPending = (shard: ShardId) => Boolean(shardList.value?.shards.find(item => item.id === shard)?.worldGenerated
  && savedDrafts.value[shard] && captureDraft(shard).seed !== savedDrafts.value[shard]?.seed)
const saveStatus = computed(() => {
  const name = currentShardId.value === 'master' ? '地上' : '洞穴'
  const status = currentConfigDirty.value ? '有未保存的修改'
    : currentShard.value?.configDirty ? '已保存，重启后生效' : '已保存'
  return `${name}：${status}${seedPending(currentShardId.value) ? ' · 新种子尚未应用' : ''}`
})

const configAlerts = computed(() => ({
  warnings: shardList.value?.warnings ?? ([] as string[]),
}))

/** 分片状态标签：容器不存在不等于「没配置/没存档」，一律走全站状态词典 */
const masterShardStatus = computed(() => resolveShardDisplayStatus(masterShard.value))
const cavesShardStatus = computed(() => resolveShardDisplayStatus(cavesShard.value))

function resetLocalWorldRules() {
  for (const state of Object.values(shardForms)) {
    state.rules.value = {}
    state.worldgen.value = {}
    state.seed.value = ''
    state.overrides.value = {}
  }
  clearSeedTracking()
}

function applyShardToForm(shard: ShardSummaryDto) {
  const state = shardForms[shard.id]
  state.overrides.value = { ...shard.overrides }
  state.seed.value = shard.currentWorldSeed ?? shard.worldSeed ?? ''
  applyLeveldataOverridesFromServer(state.rules.value, 'rules', shard.id, shard.overrides)
  applyLeveldataOverridesFromServer(state.worldgen.value, 'worldgen', shard.id, shard.overrides)
  if (shard.serverPort != null) {
    if (shard.id === 'master') {
      masterForm.serverPort = shard.serverPort
      masterForm.steamAuthPort = shard.steamAuthPort ?? 8766
      masterForm.steamMasterPort = shard.steamMasterPort ?? 12346
      if (shard.worldgenPreset && (MASTER_WORLDGEN_PRESETS as readonly string[]).includes(shard.worldgenPreset)) {
        masterForm.worldgenPreset = shard.worldgenPreset as MasterWorldgenPreset
      }
    }
    else {
      cavesForm.serverPort = shard.serverPort
      cavesForm.steamAuthPort = shard.steamAuthPort ?? 8768
      cavesForm.steamMasterPort = shard.steamMasterPort ?? 12348
      if (shard.worldgenPreset && (CAVES_WORLDGEN_PRESETS as readonly string[]).includes(shard.worldgenPreset)) {
        cavesForm.worldgenPreset = shard.worldgenPreset as CavesWorldgenPreset
      }
    }
  }
}

async function refreshPortals() {
  if (!instanceId.value || registryView.value?.source !== 'manifest' || portalsReading.value) {
    return
  }
  const requestedId = instanceId.value
  portalsReading.value = true
  portalsError.value = ''
  try {
    const { data } = await apiWorld.portals(requestedId)
    if (requestedId !== instanceId.value) return
    portalList.value = data
  }
  catch (cause) {
    if (requestedId !== instanceId.value) return
    portalList.value = null
    portalsError.value = apiErrorMessage(cause, '读取入口失败')
  }
  finally {
    if (requestedId === instanceId.value) portalsReading.value = false
  }
}

function selectManagedWorld(worldId: string) {
  selectedManagedWorldId.value = worldId
  managedViewMode.value = 'world'
}

function openPortalWorkspace(payload?: { worldId?: string, portalId?: string }) {
  portalFocus.value = payload ? { ...payload } : null
  managedViewMode.value = 'portals'
  if (!portalList.value && !portalsReading.value) {
    void refreshPortals()
  }
}

async function loadConfig() {
  if (!instanceId.value) {
    return
  }
  loading.value = true
  configError.value = ''
  const requestedInstanceId = instanceId.value
  try {
    const registry = await apiWorld.registry(requestedInstanceId)
    if (requestedInstanceId !== instanceId.value) return
    registryView.value = registry.data
    if (registry.data.source === 'manifest') {
      const worlds = await apiWorld.list(requestedInstanceId, true)
      if (requestedInstanceId !== instanceId.value) return
      managedConfig.value = worlds.data
      shardList.value = null
      if (!selectedManagedWorldId.value || !worlds.data.worlds.some(w => w.id === selectedManagedWorldId.value)) {
        selectedManagedWorldId.value = worlds.data.worlds[0]?.id ?? ''
      }
      void refreshPortals()
      return
    }
    managedConfig.value = null
    portalList.value = null
    portalsError.value = ''
    managedViewMode.value = 'world'
    const response = await apiShard.getShardList(requestedInstanceId, true)
    if (requestedInstanceId !== instanceId.value) return
    resetLocalWorldRules()
    shardList.value = response.data
    savedDrafts.value = {}
    for (const shard of response.data.shards) {
      applyShardToForm(shard)
      savedDrafts.value[shard.id] = captureDraft(shard.id)
    }
    // 实例在运行、但当前世界的种子还没记录过：进页面就静默补读一次
    void autoProbeMissingSeeds()
  }
  catch (error) {
    if (requestedInstanceId !== instanceId.value) return
    managedConfig.value = null
    shardList.value = null
    configError.value = apiErrorMessage(error, '未能加载世界配置，请重试。')
  }
  finally {
    if (requestedInstanceId === instanceId.value) loading.value = false
  }
}

function buildSavePayload(shard: ShardId, restart: boolean): ShardSavePayload {
  const summary = shardList.value?.shards.find(item => item.id === shard)
  return buildWorldSavePayload(instanceId.value, shard, restart, captureDraft(shard), shardForms[shard].overrides.value, Boolean(summary?.worldGenerated))
}

function getSaveOperation(shard: ShardId, restart: boolean): ShardSaveOperation {
  return `${shard}:${restart ? 'restart' : 'save'}`
}

/** 底部按钮各自只反映自己的动作：只有当前分片正在执行的那一个动作显示 loading */
const savingCurrentShard = computed(() =>
  activeSaveOperation.value === getSaveOperation(currentShardId.value, false),
)
const restartingCurrentShard = computed(() =>
  activeSaveOperation.value === getSaveOperation(currentShardId.value, true),
)

/** 重置：丢弃本地未保存修改，重新拉取远端配置 */
async function resetConfig() {
  if (isSaving.value || resetting.value || maintenanceBusy.value) {
    return
  }
  resetting.value = true
  try {
    await loadConfig()
  }
  finally {
    resetting.value = false
  }
}

function confirmDiscardDrafts() {
  dialog.warning({
    title: '放弃全部修改？',
    content: '地上和洞穴尚未保存的配置与未应用的种子将一起丢弃。',
    positiveText: '放弃全部修改',
    negativeText: '继续编辑',
    onPositiveClick: resetConfig,
  })
}

async function saveShard(shard: ShardId, restart: boolean) {
  if (isSaving.value || allocatingPorts.value || maintenanceBusy.value) {
    return
  }
  try {
    await shardForms[shard].paneRef.value?.validate()
  }
  catch {
    return
  }
  if (draftBusy.value) return
  if (shard === 'caves' && cavesForm.serverPort === masterForm.serverPort) {
    message.error('洞穴游戏端口不能与地上世界相同，请在「网络」页签中修改后保存')
    return
  }
  const payload = buildSavePayload(shard, restart)
  const payloadIssue = describeShardPayloadIssues(payload)
  if (payloadIssue) {
    message.error(payloadIssue)
    return
  }
  const operation = getSaveOperation(shard, restart)
  const submitted = captureDraft(shard)
  const generated = Boolean(shardList.value?.shards.find(item => item.id === shard)?.worldGenerated)
  const targetId = instanceId.value
  function acceptSave() {
    const previous = savedDrafts.value[shard]
    if (targetId !== instanceId.value || !previous) return
    savedDrafts.value[shard] = savedWorldDraft(submitted, previous, generated)
    const { overrides } = shardForms[shard]
    overrides.value = { ...overrides.value, ...payload.worldRuleOverrides, ...payload.worldgenOverrides }
  }
  async function refreshSavedStatus(syncAllocatedPorts = false) {
    try {
      const latest = (await apiShard.getShardList(targetId)).data
      if (targetId !== instanceId.value) return
      if (syncAllocatedPorts) {
        for (const remote of latest.shards) {
          const saved = savedDrafts.value[remote.id]
          if (saved) refreshWorldPorts(shardForms[remote.id].form, saved.form, remote)
        }
      }
      shardList.value = latest
    }
    catch { message.warning('配置已保存，状态刷新失败，请稍后重试') }
  }
  activeSaveOperation.value = operation
  try {
    await apiShard.saveShardConfig(payload)
    if (targetId !== instanceId.value) return
    acceptSave()
    message.success(restart ? '已保存，正在重启' : `${shard === 'master' ? '地上' : '洞穴'}配置已保存`)
    await refreshSavedStatus()
  }
  catch (error: unknown) {
    if (targetId !== instanceId.value) return
    if (restart && isInstancePortConflictError(error)) {
      acceptSave()
      await refreshSavedStatus()
      const labels = getPortConflictDialogLabels('restart')
      dialog.warning({
        title: labels.title,
        content: () => h('div', { class: 'space-y-2 text-sm' }, [
          h('p', '世界配置已保存，但因端口冲突未能重启实例。'),
          h('p', error.error),
          h('p', { class: 'text-muted-foreground' }, formatPortConflictDetail(error.data ?? {})),
        ]),
        positiveText: labels.positiveText,
        negativeText: '留在本页修改端口',
        onPositiveClick: async () => {
          try {
            await apiInstance.restartInstance(targetId, { autoAllocatePorts: true })
            message.success('已自动分配端口并完成重启')
            await refreshSavedStatus(true)
          }
          catch (retryError: unknown) {
            message.error(apiErrorMessage(retryError, '重启失败'))
          }
        },
        onNegativeClick: () => {
          mainTab.value = shard === 'caves' ? 'caves' : 'surface'
          if (shard === 'caves') {
            cavesSubTab.value = 'network'
          }
          else {
            surfaceSubTab.value = 'network'
          }
        },
      })
      return
    }
    if (tryNotifyHostMemoryPressure(notification, error, () => router.push(routeToConsoleMonitor()))) {
      return
    }
    message.error(apiErrorMessage(error, '保存失败'))
  }
  finally {
    if (activeSaveOperation.value === operation) {
      activeSaveOperation.value = null
    }
  }
}

function confirmSaveAndRestart(shard: ShardId) {
  dialog.warning({
    title: '保存并重启',
    content: `保存${shard === 'master' ? '地上' : '洞穴'}配置并重启整个实例，在线玩家会断开连接。另一世界的未保存修改不会提交。`,
    positiveText: '保存并重启',
    negativeText: '取消',
    onPositiveClick: () => saveShard(shard, true),
  })
}

function goClusterSettings() {
  router.push(routeToDstRoomSettings(instanceId.value))
}

function goBack() {
  router.push(routeToDstWorldList())
}

function applyRouteTabFromQuery() {
  if (route.query.tab === 'network') {
    mainTab.value = 'surface'
    surfaceSubTab.value = 'network'
  }
}

async function autoAllocatePorts() {
  if (!instanceId.value || allocatingPorts.value || isSaving.value) {
    return
  }
  allocatingPorts.value = true
  try {
    const { data } = await apiInstance.allocateInstancePorts(instanceId.value)
    const offset = data.gamePort - 10999
    masterForm.serverPort = data.gamePort
    masterForm.steamAuthPort = 8766 + offset
    masterForm.steamMasterPort = 12346 + offset
    if (cavesShard.value?.configured) {
      cavesForm.serverPort = masterForm.serverPort + 1
      cavesForm.steamAuthPort = masterForm.steamAuthPort + 2
      cavesForm.steamMasterPort = masterForm.steamMasterPort + 2
    }
    message.success(`已自动分配端口，主世界游戏端口为 ${data.gamePort}`)
  }
  catch (error) {
    message.error(apiErrorMessage(error, '自动分配端口失败'))
  }
  finally {
    allocatingPorts.value = false
  }
}

watch(instanceId, (id) => {
  if (id) {
    savedDrafts.value = {}
    registryView.value = null
    shardList.value = null
    managedConfig.value = null
    managedDirty.value = false
    managedDirtyWorlds.value = new Set()
    selectedManagedWorldId.value = ''
    managedViewMode.value = 'world'
    managedActiveTab.value = 'rules'
    portalWorkspaceMode.value = 'maps'
    portalList.value = null
    portalsError.value = ''
    portalFocus.value = null
    void loadConfig()
  }
}, { immediate: true })

watch(() => route.query.tab, () => {
  applyRouteTabFromQuery()
}, { immediate: true })

onMounted(() => {
  applyRouteTabFromQuery()
})

onActivated(() => {
  applyRouteTabFromQuery()
  if (instanceId.value && !formDirty.value && !loading.value) {
    void loadConfig()
  }
})
</script>

<template>
  <FaPageMain
    :class="[
      'dst-world-settings',
      {
        '!m-0 dst-world-settings--desktop': isDesktopEmbedded,
        'dst-world-settings--portal-fill': isPortalMapsFillActive,
        'dst-world-settings--map-fill': isSingleMapFillActive,
      },
    ]"
  >
    <template v-if="!isDesktopEmbedded" #title>
      <div class="flex flex-wrap items-center justify-between gap-4">
        <h1 class="text-lg font-semibold">
          {{ pageTitle }}
        </h1>

        <NButton size="small" @click="goBack">
          返回世界列表
        </NButton>
      </div>
    </template>

    <WorldStripHeader
      v-if="registryView && (registryView.source === 'manifest' || shardList)"
      :key="`management-${instanceId}`"
      class="shrink-0"
      :registry="registryView"
      :status="(managedConfig ?? shardList)?.instanceStatus"
      :dirty="formDirty"
      :dirty-worlds="managedDirtyWorlds"
      :selected-world-id="selectedManagedWorldId"
      :selectable="Boolean(managedConfig)"
      :portal-list="portalList"
      :hide-instance-lifecycle="isDesktopEmbedded"
      @select="selectManagedWorld"
      @changed="loadConfig"
    />

    <template v-if="managedConfig && registryView">
      <!-- 多世界清单模式：平级主视角切换（单世界配置与地图 / 多世界入口配对） -->
      <div class="mb-4 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
        <div class="inline-flex items-center gap-1 rounded-lg border border-border bg-card p-1">
          <NButton
            size="small"
            :type="managedViewMode === 'world' ? 'primary' : 'default'"
            :quaternary="managedViewMode !== 'world'"
            @click="managedViewMode = 'world'"
          >
            <template #icon><FaIcon name="i-lucide:map" /></template>
            单世界配置与地图
            <NTag v-if="activeManagedWorldLabel" size="tiny" :bordered="false" class="ml-1.5">
              {{ activeManagedWorldLabel }}
            </NTag>
          </NButton>
          <NButton
            size="small"
            :type="managedViewMode === 'portals' ? 'primary' : 'default'"
            :quaternary="managedViewMode !== 'portals'"
            @click="openPortalWorkspace()"
          >
            <template #icon><FaIcon name="i-lucide:link-2" /></template>
            多世界入口配对
            <NTag
              v-if="portalList"
              size="tiny"
              :bordered="false"
              :type="portalSummary.unpairedCount > 0 ? 'warning' : 'success'"
              class="ml-1.5"
            >
              {{ portalSummary.routes.length }} 配对{{ portalSummary.unpairedCount ? ` · ${portalSummary.unpairedCount} 待配` : '' }}
            </NTag>
          </NButton>
        </div>

        <NButton v-if="hasPermission('room:read')" size="small" text @click="goClusterSettings">
          房间设置
          <FaIcon name="i-lucide:arrow-right" class="size-4" />
        </NButton>
      </div>

      <!-- 用 v-show 保留逐世界草稿与地图视口状态 -->
      <div v-show="managedViewMode === 'world'" :class="isSingleMapFillActive ? 'xl:flex xl:min-h-0 xl:flex-1 xl:flex-col' : ''">
        <ManagedWorldSettings
          :key="instanceId"
          v-model:selected-world-id="selectedManagedWorldId"
          :initial="managedConfig"
          :portal-list="portalList"
          :active="managedViewMode === 'world'"
          hide-world-selector
          @dirty-change="managedDirty = $event"
          @dirty-worlds-change="managedDirtyWorlds = new Set($event)"
          @open-portals="openPortalWorkspace"
          @tab-change="managedActiveTab = $event"
        />
      </div>

      <WorldPortalWorkspace
        v-if="managedViewMode === 'portals'"
        :instance-id="instanceId"
        :registry="registryView"
        :portal-list="portalList"
        :reading="portalsReading"
        :error="portalsError"
        :initial-focus="portalFocus"
        @refresh="refreshPortals()"
        @observed="portalList = $event"
        @mode-change="portalWorkspaceMode = $event"
      />
    </template>
    <NSpin v-else-if="loading && !shardList" size="large" class="block mx-auto my-8" />
    <template v-else>
      <NEmpty
        v-if="!shardList"
        class="py-16"
        :description="configError || '未能加载世界配置。'"
      >
        <template #extra>
          <NButton v-if="!isDesktopEmbedded" size="small" @click="goBack">
            返回世界列表
          </NButton>
          <NButton v-if="instanceId" size="small" class="ml-2" @click="loadConfig()">
            重试
          </NButton>
        </template>
      </NEmpty>

      <div v-else :class="isSingleMapFillActive ? 'flex flex-col gap-4 xl:min-h-0 xl:flex-1' : 'space-y-4'">
        <NAlert v-if="configAlerts.warnings.length" type="warning" title="需要处理" class="mb-2 shrink-0">
          <ul class="list-disc pl-4 space-y-1">
            <li v-for="(w, i) in configAlerts.warnings" :key="`w-${i}`">
              {{ w }}
            </li>
          </ul>
        </NAlert>
        <div class="flex shrink-0 flex-wrap items-center gap-3 text-sm">
          <NTag :type="shardList.clusterShardEnabled ? 'info' : 'default'" size="small" :bordered="false">
            {{ shardList.clusterShardEnabled ? '洞穴已开启' : '洞穴未开启' }}
          </NTag>
          <!-- 目标页在「房间管理」模块下（room:read），无权时该路由不存在，按名跳转会抛 No match -->
          <NButton v-if="hasPermission('room:read')" size="small" text @click="goClusterSettings">
            房间设置
            <FaIcon name="i-lucide:arrow-right" class="size-4" />
          </NButton>
        </div>

        <NTabs
          v-model:value="mainTab"
          type="card"
          animated
          :class="isSingleMapFillActive ? 'xl:flex xl:min-h-0 xl:flex-1 xl:flex-col' : ''"
          :pane-wrapper-class="isSingleMapFillActive ? 'xl:flex xl:min-h-0 xl:flex-1 xl:flex-col' : undefined"
          :pane-class="isSingleMapFillActive ? 'xl:flex xl:min-h-0 xl:flex-1 xl:flex-col' : undefined"
        >
          <NTabPane :tab-props="keyboardTabProps(mainTab === 'surface')" name="surface">
            <template #tab>
              <span class="inline-flex items-center gap-2">
                地上
                <span v-if="shardDirty('master')" class="text-xs text-muted-foreground">未保存</span>
                <NTag size="tiny" :bordered="false" :type="statusTagType(masterShardStatus.tone)">
                  {{ masterShardStatus.label }}
                </NTag>
              </span>
            </template>

            <ShardConfigPane
              ref="masterPaneRef"
              v-model:sub-tab="surfaceSubTab"
              v-model:world-rules="masterWorldRules"
              v-model:worldgen-config="masterWorldgenConfig"
              :instance-id="instanceId"
              shard="master"
              shard-folder="Master"
              :form="masterForm"
              :rules="shardPortRules"
              :label-placement="formLabelPlacement"
              :label-width="formLabelWidth"
              :is-narrow-viewport="isNarrowViewport"
              :config-read-only="configReadOnly"
              :persisted-overrides="persistedMasterOverrides"
              :world-seed="masterWorldSeed"
              :world-generated="masterShard?.worldGenerated"
              :instance-running="instanceRunning"
              :reading="readingShards.includes('master')"
              :resetting="seedResetLoading('master')"
              :busy="draftBusy"
              :seed-pending="seedPending('master')"
              :allocating-ports="allocatingPorts"
              :can-allocate-ports="hasPermission('instance:ports')"
              show-map-tab
              @update:worldgen-preset="masterForm.worldgenPreset = $event as MasterWorldgenPreset"
              @update:world-seed="updateWorldSeedDraft('master', $event)"
              @update:server-port="masterForm.serverPort = $event"
              @update:steam-auth-port="masterForm.steamAuthPort = $event"
              @update:steam-master-port="masterForm.steamMasterPort = $event"
              @read-seed="readCurrentWorldSeed('master')"
              @reset-seed="confirmResetWorldWithSeed('master')"
              @allocate-ports="autoAllocatePorts"
            />
          </NTabPane>

          <NTabPane :tab-props="keyboardTabProps(mainTab === 'caves')" name="caves">
            <template #tab>
              <span class="inline-flex items-center gap-2">
                洞穴
                <span v-if="shardDirty('caves')" class="text-xs text-muted-foreground">未保存</span>
                <NTag
                  v-if="clusterShardEnabled"
                  size="tiny"
                  :bordered="false"
                  :type="statusTagType(cavesShardStatus.tone)"
                >
                  {{ cavesShardStatus.label }}
                </NTag>
                <NTag v-else size="tiny" :bordered="false" type="default">
                  未开启
                </NTag>
              </span>
            </template>

            <template v-if="!clusterShardEnabled">
              <p class="text-sm text-muted-foreground mt-2 mb-4">
                洞穴未开启
              </p>
              <NButton v-if="hasPermission('room:read')" size="small" @click="goClusterSettings">
                前往房间设置
              </NButton>
            </template>

            <ShardConfigPane
              v-else
              ref="cavesPaneRef"
              v-model:sub-tab="cavesSubTab"
              v-model:world-rules="cavesWorldRules"
              v-model:worldgen-config="cavesWorldgenConfig"
              :instance-id="instanceId"
              shard="caves"
              shard-folder="Caves"
              :form="cavesForm"
              :rules="shardPortRules"
              :label-placement="formLabelPlacement"
              :label-width="formLabelWidth"
              :is-narrow-viewport="isNarrowViewport"
              :config-read-only="configReadOnly"
              :persisted-overrides="persistedCavesOverrides"
              :world-seed="cavesWorldSeed"
              :world-generated="cavesShard?.worldGenerated"
              :instance-running="instanceRunning"
              :reading="readingShards.includes('caves')"
              :resetting="seedResetLoading('caves')"
              :busy="draftBusy"
              :seed-pending="seedPending('caves')"
              show-map-tab
              show-port-hint
              @update:worldgen-preset="cavesForm.worldgenPreset = $event as CavesWorldgenPreset"
              @update:world-seed="updateWorldSeedDraft('caves', $event)"
              @update:server-port="cavesForm.serverPort = $event"
              @update:steam-auth-port="cavesForm.steamAuthPort = $event"
              @update:steam-master-port="cavesForm.steamMasterPort = $event"
              @read-seed="readCurrentWorldSeed('caves')"
              @reset-seed="confirmResetWorldWithSeed('caves')"
            />
          </NTabPane>

          <NTabPane :tab-props="keyboardTabProps(mainTab === 'mods')" name="mods">
            <template #tab>
              模组
            </template>
            <ShardModsSection
              :instance-id="instanceId"
              :memory-warning="hostMemoryGuidance?.modsWarning ?? null"
            />
          </NTabPane>
        </NTabs>

        <WorldMaintenanceStatus :operation="maintenanceOperation" :submitting="maintenanceSubmitting" :show-backup-link="false" @continue="continueWithoutBackup" @verify="recheck" />

        <SeedRegenerateModal
          v-model:show="seedModalVisible"
          v-model:backup-before="backupBefore"
          v-model:confirm-name="seedConfirmName"
          :shard="selectedSeed?.shard ?? null"
          :seed="selectedSeed?.seed ?? null"
          :instance-name="shardList?.instanceName ?? ''"
          :busy="maintenanceBusy"
          @confirm="resetWorldWithSeed"
        />

        <ConfigActionBar
          v-if="hasPermission('world:write') && showSaveBar"
          :dirty="currentConfigDirty"
          :reset-dirty="formDirty"
          :status-text="saveStatus"
          :restart-needed="currentShard?.configDirty"
          reset-label="放弃全部修改"
          :busy="draftBusy"
          :saving="savingCurrentShard"
          :restarting="restartingCurrentShard"
          :resetting="resetting"
          :restart-disabled="saveAndRestartDisabled"
          :restart-disabled-title="saveAndRestartDisabledTitle"
          :show-restart="hasPermission('instance:lifecycle')"
          :save-label="mainTab === 'caves' ? '保存洞穴' : '保存地上'"
          @reset="confirmDiscardDrafts"
          @save="saveShard(currentShardId, false)"
          @save-and-restart="confirmSaveAndRestart(currentShardId)"
        />
      </div>
    </template>
  </FaPageMain>
</template>

<style scoped>
.dst-world-settings :deep(.world-settings-tabs.n-tabs--left > .n-tab-pane) {
  padding-inline-start: 1rem;
}

@media (min-width: 1024px) {
  .dst-world-settings--portal-fill {
    min-height: calc(
      var(--g-main-content-height)
      - var(--g-main-container-padding-top, 0px)
      - var(--g-main-container-padding-bottom, 0px)
      - var(--g-slots-layout-bottom-height, 0px)
      - 2rem
    );
  }

  .dst-world-settings--desktop.dst-world-settings--portal-fill {
    min-height: calc(var(--g-main-content-height) - 1.5rem);
  }

  .dst-world-settings--portal-fill > :deep(.group\/pagemain) {
    display: flex;
    flex: 1 1 0%;
    flex-direction: column;
    height: auto;
    min-height: 0;
  }
}

@media (min-width: 1280px) {
  .dst-world-settings--map-fill {
    min-height: calc(
      var(--g-main-content-height)
      - var(--g-main-container-padding-top, 0px)
      - var(--g-main-container-padding-bottom, 0px)
      - var(--g-slots-layout-bottom-height, 0px)
      - 2rem
    );
  }

  .dst-world-settings--desktop.dst-world-settings--map-fill {
    min-height: calc(var(--g-main-content-height) - 1.5rem);
  }

  .dst-world-settings--map-fill > :deep(.group\/pagemain) {
    display: flex;
    flex: 1 1 0%;
    flex-direction: column;
    height: auto;
    min-height: 0;
  }
}
</style>
