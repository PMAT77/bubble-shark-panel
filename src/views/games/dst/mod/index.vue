<script setup lang="ts">
import { useModMarket } from './useModMarket'
import { getErrorMessage, isAuthUnauthorizedError } from './modRequestError'
import { createInstanceActionScope, updateModSubscription } from './modSubscriptionActions'
/** 当前账号的权限判定；按钮级隐藏用，后端仍是唯一的安全边界 */
const { auth: hasPermission } = useAppAuth()

import type { NDataTable, NotificationReactive } from 'naive-ui'
import type {
  ModDownloadQueueDto,
  ModInstallStatus,
  ModItemDto,
  SteamModListQueryResultItem,
} from '@/api/modules/mod'
import type { InstanceSummaryItem } from '@/api/modules/instance'
import { useDebounceFn, useElementSize } from '@vueuse/core'
import { NAlert, NButton, NDrawer, NDrawerContent, NSelect, NTabPane, NTabs, useDialog, useMessage, useNotification } from 'naive-ui'
import { computed, h, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import GlobalModBlacklistSection from '@/views/system/GlobalModBlacklistSection.vue'
import apiInstance from '@/api/modules/instance'
import apiMod from '@/api/modules/mod'
import { isInstallableGameInstance } from '@/composables/useGameInstance'
import { useInstanceModState } from '@/composables/useInstanceModState'
import { useTaskRowProgress, type TaskRowProgress } from '@/composables/useTaskRowProgress'
import '@/composables/taskRowProgress.css'
import ModConfigModal from '@/views/games/dst/mod/components/ModConfigModal.vue'
import ModAutoUpdateModal from '@/views/games/dst/mod/components/ModAutoUpdateModal.vue'
import ModVersionHistoryModal from '@/views/games/dst/mod/components/ModVersionHistoryModal.vue'
import LocalModImportModal from '@/views/games/dst/mod/components/LocalModImportModal.vue'
import ModAccessStatusPanel from '@/views/games/dst/mod/components/ModAccessStatusPanel.vue'
import { resolveModDownloadAction, resolveModDownloadItemLabel } from '@/views/games/dst/mod/modDownloadPresentation'
import { resolveModUpdateCheckNotice } from '@/views/games/dst/mod/modUpdateCheckPresentation'
import { countOutdatedMods, resolveUpdateIneffectiveNotice, selectUpdatableMods } from '@/views/games/dst/mod/modUpdateTargets'
import { routeToDstModDetail, routeToNodeInstance } from '@/navigation/game-routes'
import { isDesktopRouteName } from '@/views/desktop/desktop-routes'
import { getInstanceState } from '@/views/node/instance/instanceDisplay'
import { keyboardTabProps } from '@/utils/keyboardTab'
import AddModPopover from './components/AddModPopover.vue'
import ModMarketTab from './components/ModMarketTab.vue'
import SubscribedModsTab from './components/SubscribedModsTab.vue'
import { useModLoadOrderDrag } from './composables/useModLoadOrderDrag'
import {
  countNeverCheckedMods,
  createPendingModPlaceholder,
  formatModDateTime,
  isModNameIdentified,
  resolveMarketRowStatus,
} from './modDisplayHelpers'
import {
  batchActionLabel,
  formatModBatchOutcome,
  isMarketSubscriptionEligible,
  runModBatch,
  selectInstalledBatchTargets,
  selectMarketSubscriptionTargets,
  type ModBatchAction,
  type ModBatchContext,
  type ModInstalledBatchAction,
} from './modBatchActions'
import { enrichSubscribedModIdentities, enrichSubscribedModIdentity } from './modSubscribeIdentity'
import { resolveSteamMarketAlert } from './steamMarketPresentation'

defineOptions({
  name: 'DstModList',
})

const props = defineProps<{
  lockedInstanceId?: string
}>()

const router = useRouter()
const route = useRoute()
const isDesktopEmbedded = computed(() => isDesktopRouteName(route.name) || Boolean(props.lockedInstanceId?.trim()))
const resolvedLockedInstanceId = computed(() =>
  props.lockedInstanceId?.trim() || (isDesktopRouteName(route.name) ? String(route.params.instanceId ?? '').trim() : ''),
)
const isLockedInstance = computed(() => Boolean(resolvedLockedInstanceId.value))
const message = useMessage()
const dialog = useDialog()
const notification = useNotification()
const appSettingsStore = useAppSettingsStore()
const listElement = ref<HTMLElement | null>(null)
const { width: listWidth } = useElementSize(listElement)
const isMobileMode = computed(() => appSettingsStore.mode === 'mobile' || (listWidth.value > 0 && listWidth.value < 960))
const addModOpen = ref(false)
const addModPopoverRef = ref<InstanceType<typeof AddModPopover> | null>(null)
const manualSubscribing = ref(false)

/** 订阅成功引导卡：持久展示，引导用户去世界设置开启 Mod */
const subscribeGuideNotificationRef = ref<NotificationReactive | null>(null)
/** 服务端下发的 Mod 风险提示横幅（加载列表/切换开关时更新） */
const riskTipBanner = ref<string | null>(null)
const loadingInstances = ref(false)
const loadingInstalled = ref(false)
const checkingUpdates = ref(false)
const retryingFailedMods = ref(false)
const unsubscribingWorkshopIds = ref<Set<string>>(new Set())
const checkedRowKeys = ref<Array<string | number>>([])
const checkedMarketRowKeys = ref<Array<string | number>>([])
const batchMutation = ref<{ action: ModBatchAction, processed: number, total: number } | null>(null)
const batchBusyIds = ref<ReadonlySet<string>>(new Set())
const batchMutationRunning = computed(() => batchMutation.value !== null)
const batchUpdating = ref(false)
const queueActionPending = ref(false)
const configModalShow = ref(false)
const autoUpdateModalShow = ref(false)
const versionHistoryModalShow = ref(false)
const versionHistoryTarget = ref<{ workshopId: string, name: string } | null>(null)
const localImportShow = ref(false)
const blacklistDrawerShow = ref(false)
const blacklistedInstalledMods = computed(() => installedMods.value.filter(mod => mod.blacklisted))
let listRequest = 0
let pageActive = true
const modInstanceStatus = ref('')
const configTarget = ref<{ workshopId: string, name: string } | null>(null)
const instances = ref<InstanceSummaryItem[]>([])
const selectedInstanceId = ref('')
const actionScope = createInstanceActionScope(() => selectedInstanceId.value)
/** 每个实例只自动补一次，避免离线或上游失败时随每次列表刷新反复请求 */
const localIdentityAttempted = new Map<string, Set<string>>()
const localIdentityRunning = new Map<string, Set<string>>()

const {
  downloadingMods,
  downloadQueue,
  isPendingWorkshop,
  restoreInstallJobs,
  installMod,
  syncPendingWorkshopIds,
  refreshQueue,
  resetState,
} = useInstanceModState(() => selectedInstanceId.value)

const activeTab = ref<'market' | 'subscribed'>(route.query.tab === 'market' ? 'market' : 'subscribed')
const installedMods = ref<ModItemDto[]>([])
const hasInstallableInstances = computed(() => instances.value.length > 0)
const hasSelectedInstance = computed(() => Boolean(selectedInstanceId.value))

const {
  reorderingMods,
  subscribedTableRef,
  subscribedCardsRef,
  canDragMod,
  onModSortKeydown,
  clearDragState,
  shouldDeferListRefresh,
} = useModLoadOrderDrag({
  selectedInstanceId,
  hasSelectedInstance,
  activeTab,
  isMobileMode,
  loadingInstalled,
  installedMods,
  riskTipBanner,
  isPendingWorkshop,
  actionScope,
  batchMutationRunning,
  onBeforeSaveOrder: () => { listRequest++ },
  reloadInstalled: loadInstalledMods,
  message,
})

function bindSubscribedTableRef(element: unknown) {
  subscribedTableRef.value = element as InstanceType<typeof NDataTable> | null
}
function bindSubscribedCardsRef(element: unknown) {
  subscribedCardsRef.value = element as HTMLElement | null
}

watch(selectedInstanceId, () => {
  actionScope.invalidate()
  configModalShow.value = false
  configTarget.value = null
  localImportShow.value = false
  unsubscribingWorkshopIds.value = new Set()
  checkedMarketRowKeys.value = []
  batchMutation.value = null
  batchBusyIds.value = new Set()
  batchUpdating.value = false
  retryingFailedMods.value = false
  queueActionPending.value = false
  checkingUpdates.value = false
  reorderingMods.value = false
  addModOpen.value = false
  addModPopoverRef.value?.reset()
  manualSubscribing.value = false
}, { flush: 'sync' })

const {
  steamKeyword, steamSort, steamTrendDays, steamPage, steamMods, steamSourceUrl, steamMeta,
  steamLoadError, loadingSteam, pagination, resolvedPageCount, changeSteamPage, steamPagingSummary,
  loadSteamMods, abortMarketRequest, resetMarket,
} = useModMarket({
  canLoad: () => pageActive && activeTab.value === 'market',
  capture: actionScope.capture,
  mergeInstalled: rows => mergeSteamRowsWithInstalled(rows, installedMods.value),
  syncPending: (ids, isCurrent) => syncPendingWorkshopIds(ids, {
    onTerminal: job => { if (isCurrent()) void handleInstallJobTerminal(job) },
  }),
})

const steamMarketAlert = computed(() => resolveSteamMarketAlert({
  meta: steamMeta.value,
  loadError: steamLoadError.value,
}))

const marketConnectionTitle = computed(() => steamMarketAlert.value?.title ?? '')

const marketConnectionDescription = computed(() => steamMarketAlert.value?.description ?? '')

const marketEmptyDescription = computed(() => {
  if (!hasSelectedInstance.value) return '请先选择实例'
  if (steamMarketAlert.value) return steamMarketAlert.value.title
  if (steamKeyword.value.trim()) return '未找到符合条件的 Mod'
  return '暂无 Mod 数据'
})

const steamMetaText = computed(() => {
  if (!steamMeta.value || steamMeta.value.upstreamUnavailable) return ''
  if (steamMeta.value.dataFetchedAt) {
    return `${steamMeta.value.offline ? '离线缓存' : steamMeta.value.cached ? '缓存' : '数据'} · 获取于 ${formatModDateTime(steamMeta.value.dataFetchedAt)}`
  }
  if (steamMeta.value.offline) return '离线数据'
  const ageMs = steamMeta.value.cacheAgeMs
  const ageText = ageMs < 60_000
    ? `${Math.max(1, Math.round(ageMs / 1000))} 秒前`
    : `${Math.max(1, Math.round(ageMs / 60_000))} 分钟前`
  return `读取时的数据年龄：${ageText}`
})

const taskRows = computed<TaskRowProgress[]>(() => {
  const queue = downloadQueue.value
  if (!queue || queue.instanceId !== selectedInstanceId.value) return []
  return queue.items.map(item => ({
    id: item.workshopId,
    taskId: item.taskId,
    percent: item.progress?.percent,
    state: item.phase === 'ready' ? 'success' : item.phase === 'failed' ? 'failed'
      : queue.status === 'paused' || queue.status === 'pausing' || item.phase === 'retry_wait' ? 'paused'
        : queue.currentWorkshopIds.includes(item.workshopId) ? 'active' : 'inactive',
  }))
})
const modRowProgress = useTaskRowProgress(taskRows)
function bindModProgressSurface(element: unknown) { modRowProgress.surface.value = element as HTMLElement | null }
watch(selectedInstanceId, modRowProgress.reset, { flush: 'sync' })
watch([activeTab, isMobileMode], async () => { await nextTick(); modRowProgress.scheduleMeasure() }, { flush: 'post' })
const accessStatusPanel = ref<InstanceType<typeof ModAccessStatusPanel> | null>(null)

function goToModDetail(workshopId: string) {
  if (!selectedInstanceId.value) {
    message.warning('请先选择实例')
    return
  }
  router.push(routeToDstModDetail(workshopId, selectedInstanceId.value))
}

const instanceOptions = computed(() =>
  instances.value.map((instance) => {
    const state = getInstanceState(instance)
    const needsHint = !['running', 'stopped'].includes(state.key)
    return {
      label: needsHint ? `${instance.name}（${state.label}）` : instance.name,
      value: instance.id,
    }
  }),
)

const instanceSelectPlaceholder = computed(() =>
  hasInstallableInstances.value ? '请选择要管理的 DST 实例' : '暂无可管理的 DST 实例',
)

const subscribedTabCount = computed(() => installedMods.value.length)
const subscribedSummary = computed(() => {
  const total = installedMods.value.length
  const pending = installedMods.value.filter(mod =>
    mod.installStatus === 'pending' || isPendingWorkshop(mod.workshopId),
  ).length
  const failed = installedMods.value.filter(mod =>
    mod.installStatus === 'failed' && !isPendingWorkshop(mod.workshopId),
  ).length
  const outdated = countOutdatedMods(installedMods.value)
  const unidentified = installedMods.value.filter(mod => !isModNameIdentified(mod)).length
  return { total, pending, failed, outdated, unidentified, ready: total - pending - failed }
})

const batchContext = computed<ModBatchContext>(() => ({
  permissions: { install: hasPermission('mod:install'), toggle: hasPermission('mod:toggle') },
  isPendingWorkshop,
  busyIds: batchBusyIds.value,
}))

const marketSubscriptionTargets = computed(() =>
  selectMarketSubscriptionTargets(steamMods.value, checkedMarketRowKeys.value, batchContext.value),
)

const installedBatchTargets = computed<Record<ModInstalledBatchAction, string[]>>(() => ({
  unsubscribe: selectInstalledBatchTargets('unsubscribe', installedMods.value, checkedRowKeys.value, batchContext.value),
  enable: selectInstalledBatchTargets('enable', installedMods.value, checkedRowKeys.value, batchContext.value),
  disable: selectInstalledBatchTargets('disable', installedMods.value, checkedRowKeys.value, batchContext.value),
}))

const installedBatchCounts = computed<Record<ModInstalledBatchAction, number>>(() => ({
  unsubscribe: installedBatchTargets.value.unsubscribe.length,
  enable: installedBatchTargets.value.enable.length,
  disable: installedBatchTargets.value.disable.length,
}))

const installedBatchRunningAction = computed<ModInstalledBatchAction | null>(() => {
  const action = batchMutation.value?.action
  return action && action !== 'subscribe' ? action : null
})

const batchActionsBlocked = computed(() =>
  batchMutationRunning.value || reorderingMods.value || checkingUpdates.value || batchUpdating.value || retryingFailedMods.value,
)

function isMarketRowSelectable(row: SteamModListQueryResultItem): boolean {
  return isMarketSubscriptionEligible(row, batchContext.value)
}

const selectedUpdatableMods = computed(() => selectUpdatableMods(
  installedMods.value.filter(mod => checkedRowKeys.value.includes(mod.workshopId)),
  isPendingWorkshop,
))

const modCheckHint = computed(() => {
  const { unidentified } = subscribedSummary.value
  if (unidentified > 0) {
    return `有 ${unidentified} 个 Mod 没识别出名称，点「检查更新」可按创意工坊信息补全。`
  }
  const neverChecked = countNeverCheckedMods(installedMods.value)
  if (neverChecked > 0) {
    return `有 ${neverChecked} 个 Mod 还没检查过版本，点「检查更新」可确认是否最新。`
  }
  return null
})

const lastUpdateCheckedAt = computed(() => {
  let latest = ''
  let latestMs = 0
  for (const mod of installedMods.value) {
    const parsed = mod.updateCheckedAt ? Date.parse(mod.updateCheckedAt) : Number.NaN
    if (Number.isFinite(parsed) && parsed > latestMs) {
      latestMs = parsed
      latest = mod.updateCheckedAt ?? ''
    }
  }
  return latest
})

function isModUpdatable(mod: ModItemDto): boolean {
  return selectUpdatableMods([mod], isPendingWorkshop).length === 1
}

const updatableMods = computed(() => selectUpdatableMods(installedMods.value, isPendingWorkshop))

function canRedownloadMod(mod: ModItemDto): boolean {
  return mod.installStatus === 'ready'
    && mod.updateStatus === 'unknown'
    && !isPendingWorkshop(mod.workshopId)
}

function pendingDownloadLabel(workshopId: string): string {
  const item = downloadQueue.value?.items.find(item => item.workshopId === workshopId)
  return resolveModDownloadItemLabel(item, downloadQueue.value?.status)
}

function subscribedRowProps(row: ModItemDto) {
  const progress = modRowProgress.rowProps(row.workshopId)
  return { ...progress, class: ['mod-sort-row', progress.class ?? ''].join(' '), 'data-mod-id': row.workshopId }
}

function hasModProgressClass(workshopId: string): boolean {
  return Boolean(modRowProgress.rowProps(workshopId).class)
}

function mergeSteamRowsWithInstalled(
  items: SteamModListQueryResultItem[],
  mods: ModItemDto[],
): SteamModListQueryResultItem[] {
  const localByWorkshopId = new Map(mods.map(mod => [mod.workshopId, mod]))
  return items.map((item) => {
    const local = localByWorkshopId.get(item.workshopId)
    if (!local) return item
    const isPending = local.installStatus === 'pending' || item.pendingDownload || isPendingWorkshop(item.workshopId)
    return {
      ...item,
      subscribed: true,
      subscribeStatus: local.installStatus,
      installed: local.installStatus === 'ready',
      pendingDownload: isPending,
      blacklisted: local.blacklisted ?? item.blacklisted,
      blacklistReason: local.blacklistReason ?? item.blacklistReason,
    }
  })
}

function mergeSteamRowAfterJob(workshopId: string, status: ModInstallStatus) {
  steamMods.value = steamMods.value.map(row => (
    row.workshopId === workshopId
      ? { ...row, subscribed: true, subscribeStatus: status, installed: status === 'ready', pendingDownload: status === 'pending' }
      : row
  ))
}

function applyJobResultToInstalledMods(workshopId: string, mod?: ModItemDto, error?: string | null) {
  const existingIndex = installedMods.value.findIndex(item => item.workshopId === workshopId)
  if (mod) {
    if (existingIndex >= 0) installedMods.value[existingIndex] = mod
    else installedMods.value = [...installedMods.value, mod]
    return
  }
  if (existingIndex >= 0) {
    installedMods.value[existingIndex] = {
      ...installedMods.value[existingIndex]!,
      installStatus: error ? 'failed' : 'ready',
      installError: error ?? null,
    }
  }
}

function showSubscribeSuccessGuide() {
  subscribeGuideNotificationRef.value?.destroy()
  subscribeGuideNotificationRef.value = notification.success({
    title: '订阅成功',
    content: hasPermission('mod:toggle') ? 'Mod 文件已准备好，可在「已订阅」列表开启，重启实例后生效。' : 'Mod 文件已准备好；开启时请联系有权限的管理员。',
    duration: 0,
    closable: true,
    onClose: () => { subscribeGuideNotificationRef.value = null },
    action: () => hasPermission('mod:read')
      ? h(NButton, {
          size: 'small',
          type: 'primary',
          secondary: true,
          onClick: () => {
            subscribeGuideNotificationRef.value?.destroy()
            subscribeGuideNotificationRef.value = null
            if (selectedInstanceId.value) activeTab.value = 'subscribed'
          },
        }, { default: () => '查看已订阅' })
      : null,
  })
}

async function loadInstances() {
  loadingInstances.value = true
  try {
    const response = await apiInstance.getInstanceOptions()
    const rows = (response.data ?? []) as InstanceSummaryItem[]
    instances.value = rows.filter(isInstallableGameInstance)
    if (resolvedLockedInstanceId.value) {
      selectedInstanceId.value = resolvedLockedInstanceId.value
      return
    }
    const requested = typeof route.query.instanceId === 'string' ? route.query.instanceId : ''
    if (instances.value.some(item => item.id === requested)) selectedInstanceId.value = requested
    if (instances.value.length === 0) selectedInstanceId.value = ''
    else if (!selectedInstanceId.value || !instances.value.some(item => item.id === selectedInstanceId.value)) {
      selectedInstanceId.value = instances.value[0]!.id
    }
  }
  catch (error: unknown) {
    instances.value = []
    selectedInstanceId.value = resolvedLockedInstanceId.value || ''
    if (!isAuthUnauthorizedError(error)) message.error(getErrorMessage(error, '加载实例失败，请稍后重试'))
  }
  finally {
    loadingInstances.value = false
  }
}

async function loadInstalledMods() {
  if (!pageActive) return
  if (!selectedInstanceId.value) {
    installedMods.value = []
    resetState()
    return
  }
  const id = selectedInstanceId.value
  const request = ++listRequest
  loadingInstalled.value = true
  try {
    const response = await apiMod.getModList(id)
    if (!pageActive || request !== listRequest || id !== selectedInstanceId.value) return
    if (shouldDeferListRefresh()) return
    installedMods.value = response.data.mods
    checkedRowKeys.value = checkedRowKeys.value.filter(key => response.data.mods.some(mod => mod.workshopId === key))
    modInstanceStatus.value = response.data.instanceStatus
    riskTipBanner.value = response.data.riskTip?.trim() || null
    void restoreInstallJobs({ modList: response.data, onQueueChange: handleQueueChange })
    scheduleLocalIdentityEnrichment(id, response.data.mods)
  }
  catch (error: unknown) {
    if (request !== listRequest || id !== selectedInstanceId.value) return
    if (!isAuthUnauthorizedError(error)) message.error(getErrorMessage(error, '加载已订阅 Mod 失败'))
  }
  finally {
    if (request === listRequest) loadingInstalled.value = false
  }
}

function scheduleLocalIdentityEnrichment(instanceId: string, mods: ModItemDto[]) {
  const attempted = localIdentityAttempted.get(instanceId) ?? new Set<string>()
  localIdentityAttempted.set(instanceId, attempted)
  const running = localIdentityRunning.get(instanceId) ?? new Set<string>()
  localIdentityRunning.set(instanceId, running)
  const workshopIds = mods
    .filter(mod =>
      mod.contentSource === 'local'
      && mod.installStatus === 'ready'
      && (!isModNameIdentified(mod) || !mod.previewImage?.trim()),
    )
    .map(mod => mod.workshopId)
    .filter(id => !attempted.has(id) && !running.has(id))
  if (!workshopIds.length) return
  for (const id of workshopIds) running.add(id)
  const action = actionScope.capture()
  void enrichSubscribedModIdentities({
    instanceId,
    workshopIds,
    isCurrent: () => action.isCurrent(),
    reload: loadInstalledMods,
    resolve: (targetInstanceId, ids) =>
      apiMod.resolveModIdentity(targetInstanceId, { workshopIds: ids }, { suppressErrorToast: true }),
  }).then(() => {
    for (const id of workshopIds) running.delete(id)
    if (!action.isCurrent()) return
    for (const id of workshopIds) attempted.add(id)
  })
}

async function handleInstallJobTerminal(job: Awaited<ReturnType<typeof apiMod.pollModInstallJob>>, showSubscribeGuide = true) {
  if (!selectedInstanceId.value) return
  if (job.status === 'success') {
    if (job.mod) applyJobResultToInstalledMods(job.workshopId, job.mod)
    mergeSteamRowAfterJob(job.workshopId, 'ready')
    if (activeTab.value === 'market' && showSubscribeGuide) showSubscribeSuccessGuide()
    return
  }
  if (job.status === 'failed') {
    applyJobResultToInstalledMods(job.workshopId, undefined, job.error)
    mergeSteamRowAfterJob(job.workshopId, 'failed')
    message.error(job.error || '订阅失败，请稍后重试')
    return
  }
  if (job.status === 'not_found') await loadInstalledMods()
}

async function toggleSubscribedMod(item: ModItemDto) {
  const action = actionScope.capture()
  if (!selectedInstanceId.value || batchBusyIds.value.has(item.workshopId) || unsubscribingWorkshopIds.value.has(item.workshopId) || item.installStatus !== 'ready') return
  const nextMutating = new Set(unsubscribingWorkshopIds.value)
  nextMutating.add(item.workshopId)
  unsubscribingWorkshopIds.value = nextMutating
  try {
    const result = await updateModSubscription(action, item, apiMod.updateMod)
    if (!result) return
    const { response, enabled } = result
    const riskTip = response.data.riskTip?.trim()
    message.success(`${enabled ? '已开启' : '已关闭'}该 Mod，重启实例后生效`)
    if (riskTip) riskTipBanner.value = riskTip
    installedMods.value = installedMods.value.map(row => (row.workshopId === item.workshopId ? { ...row, enabled } : row))
  }
  catch (error: unknown) {
    if (!action.isCurrent() || isAuthUnauthorizedError(error)) return
    message.error(getErrorMessage(error, '更新 Mod 状态失败，请稍后重试'))
  }
  finally {
    if (action.isCurrent()) {
      const next = new Set(unsubscribingWorkshopIds.value)
      next.delete(item.workshopId)
      unsubscribingWorkshopIds.value = next
    }
  }
}

function ensurePendingInInstalledList(item: Pick<SteamModListQueryResultItem, 'workshopId' | 'title' | 'previewImage'>) {
  const existingIndex = installedMods.value.findIndex(mod => mod.workshopId === item.workshopId)
  if (existingIndex >= 0) {
    installedMods.value[existingIndex] = { ...installedMods.value[existingIndex]!, installStatus: 'pending', installError: null }
    return
  }
  installedMods.value = [...installedMods.value, createPendingModPlaceholder(item, installedMods.value.length)]
}

async function installOrRetryMod(input: { workshopId: string, name: string, previewImage?: string, force?: boolean }, fallbackError: string) {
  const action = actionScope.capture()
  if (!selectedInstanceId.value || isPendingWorkshop(input.workshopId)) return
  try {
    await installMod(input, { onTerminal: job => { if (action.isCurrent()) void handleInstallJobTerminal(job) } })
  }
  catch (error: unknown) {
    if (!action.isCurrent() || isAuthUnauthorizedError(error)) return
    message.error(getErrorMessage(error, fallbackError))
  }
}

async function retryFromMarket(row: SteamModListQueryResultItem) {
  if (!selectedInstanceId.value || batchBusyIds.value.has(row.workshopId) || isPendingWorkshop(row.workshopId)) return
  mergeSteamRowAfterJob(row.workshopId, 'pending')
  ensurePendingInInstalledList(row)
  await installOrRetryMod({ workshopId: row.workshopId, name: row.title, previewImage: row.previewImage ?? undefined }, '重试订阅失败，请稍后重试')
}

async function retryFailedInstall(row: ModItemDto) {
  if (batchBusyIds.value.has(row.workshopId)) return
  await installOrRetryMod({ workshopId: row.workshopId, name: row.name, previewImage: row.previewImage ?? undefined }, '重试订阅失败，请稍后重试')
}

function openModConfig(row: ModItemDto) {
  if (!selectedInstanceId.value || row.installStatus !== 'ready') return
  configTarget.value = { workshopId: row.workshopId, name: row.name }
  configModalShow.value = true
}

function openModVersionHistory(row: ModItemDto) {
  if (!selectedInstanceId.value || row.installStatus !== 'ready') return
  versionHistoryTarget.value = { workshopId: row.workshopId, name: row.name }
  versionHistoryModalShow.value = true
}

function onModVersionRolledBack(riskTip: string | null) {
  if (riskTip?.trim()) riskTipBanner.value = riskTip.trim()
  void loadInstalledMods()
}

function onModConfigSaved(riskTip: string | null) {
  if (riskTip?.trim()) riskTipBanner.value = riskTip.trim()
  void loadInstalledMods()
}

async function toggleModPinned(row: ModItemDto) {
  const action = actionScope.capture()
  if (!selectedInstanceId.value || row.installStatus !== 'ready' || batchBusyIds.value.has(row.workshopId)) return
  const nextPinned = !row.pinned
  try {
    await apiMod.updateMod(selectedInstanceId.value, row.workshopId, { pinned: nextPinned })
    if (!action.isCurrent()) return
    installedMods.value = installedMods.value.map(item => (item.workshopId === row.workshopId ? { ...item, pinned: nextPinned } : item))
    message.success(nextPinned ? `已钉版锁定「${row.name}」，自动更新将跳过它` : `已解除「${row.name}」的版本钉版`)
  }
  catch (error: unknown) {
    if (!action.isCurrent() || isAuthUnauthorizedError(error)) return
    message.error(getErrorMessage(error, '切换版本钉版失败，请稍后重试'))
  }
}

async function updateInstalledMod(row: ModItemDto) {
  if (batchBusyIds.value.has(row.workshopId)) return
  const doUpdate = () => installOrRetryMod({ workshopId: row.workshopId, name: row.name, previewImage: row.previewImage ?? undefined, force: true }, '更新 Mod 失败，请稍后重试')
  if (row.pinned) {
    dialog.warning({
      title: '更新已钉版 Mod',
      content: `「${row.name}」已开启版本钉版锁定。确定仍要手动下载并覆盖为工坊最新版本吗？`,
      positiveText: '仍要更新',
      negativeText: '取消',
      onPositiveClick: () => { void doUpdate() },
    })
    return
  }
  await doUpdate()
}

async function runBatchUpdate(workshopIds: string[], options?: { skippedCount?: number }) {
  const action = actionScope.capture()
  if (!selectedInstanceId.value || workshopIds.length === 0 || batchUpdating.value || batchMutationRunning.value) return
  const skippedCount = options?.skippedCount ?? 0
  batchUpdating.value = true
  try {
    const response = await apiMod.batchUpdateMods(selectedInstanceId.value, { workshopIds })
    if (!action.isCurrent()) return
    const downloadingIds = response.data.filter(job => job.status === 'downloading').map(job => job.workshopId)
    syncPendingWorkshopIds(downloadingIds, { onQueueChange: handleQueueChange })
    const notFoundCount = response.data.filter(job => job.status === 'not_found').length
    message.success(`已开始更新 ${downloadingIds.length} 个 Mod，可在列表中查看进度`)
    message.info('更新完成后需重启实例才会在游戏里生效')
    if (notFoundCount > 0) message.warning(`${notFoundCount} 个 Mod 不存在，已跳过`)
    if (skippedCount > 0) message.info(`${skippedCount} 个 Mod 正在下载中，本次已跳过`)
    checkedRowKeys.value = []
    await loadInstalledMods()
  }
  catch (error: unknown) {
    if (!action.isCurrent() || isAuthUnauthorizedError(error)) return
    message.error(getErrorMessage(error, '批量更新失败，请稍后重试'))
  }
  finally {
    if (action.isCurrent()) batchUpdating.value = false
  }
}

async function batchUpdateSelectedMods() {
  if (batchMutationRunning.value) return
  const selected = installedMods.value.filter(mod => checkedRowKeys.value.includes(mod.workshopId))
  const targets = selected.filter(mod => isModUpdatable(mod))
  const skippedCount = selected.length - targets.length
  if (targets.length === 0) {
    message.info('选中的 Mod 没有可更新的版本，先点「检查更新」确认')
    return
  }
  const pinnedTargets = targets.filter(mod => mod.pinned)
  if (pinnedTargets.length > 0) {
    dialog.warning({
      title: '包含已钉版 Mod',
      content: `选中项中有 ${pinnedTargets.length} 个已钉版锁定 Mod（${pinnedTargets.map(m => m.name).slice(0, 3).join('、')}${pinnedTargets.length > 3 ? ' 等' : ''}）。确定一并手动更新吗？`,
      positiveText: '确认更新',
      negativeText: '取消',
      onPositiveClick: () => { void runBatchUpdate(targets.map(mod => mod.workshopId), { skippedCount }) },
    })
    return
  }
  await runBatchUpdate(targets.map(mod => mod.workshopId), { skippedCount })
}

async function updateAllOutdatedMods() {
  if (batchMutationRunning.value) return
  const targets = updatableMods.value.filter(mod => !mod.pinned)
  const skippedPinned = updatableMods.value.filter(mod => mod.pinned)
  if (targets.length === 0) {
    if (skippedPinned.length > 0) {
      message.info(`当前 ${skippedPinned.length} 个有新版本的 Mod 均已钉版锁定，如需更新请单独点「更新」`)
      return
    }
    message.info(subscribedSummary.value.outdated > 0 ? '有新版本的 Mod 正在下载中，等下载完成后再更新' : '当前没有需要更新的 Mod')
    return
  }
  if (skippedPinned.length > 0) {
    message.info(`已自动跳过 ${skippedPinned.length} 个钉版锁定 Mod`)
  }
  await runBatchUpdate(targets.map(mod => mod.workshopId))
}

async function retryAllFailedMods() {
  const action = actionScope.capture()
  if (!selectedInstanceId.value || retryingFailedMods.value || batchMutationRunning.value) return
  const targetCount = downloadQueue.value?.retryableFailedCount ?? 0
  if (targetCount === 0) return
  retryingFailedMods.value = true
  try {
    await apiMod.startModDownloadQueue(selectedInstanceId.value, { retryFailed: true })
    if (!action.isCurrent()) return
    await refreshQueue()
    if (!action.isCurrent()) return
    message.success(`已重新排队 ${targetCount} 个失败的 Mod`)
  }
  catch (error: unknown) {
    if (!action.isCurrent() || isAuthUnauthorizedError(error)) return
    message.error(getErrorMessage(error, '重新下载失败，请稍后重试'))
  }
  finally {
    if (action.isCurrent()) retryingFailedMods.value = false
  }
}

const queueControl = computed(() => resolveModDownloadAction(downloadQueue.value))
let queueWasRunning = false
let lastIneffectiveNoticeAt = 0

function handleQueueChange(queue: ModDownloadQueueDto) {
  const action = actionScope.capture()
  const running = queue.status === 'running' || queue.status === 'pausing'
  const wasRunning = queueWasRunning
  queueWasRunning = running
  void loadInstalledMods().then(() => {
    if (!action.isCurrent()) return
    const notice = resolveUpdateIneffectiveNotice({ wasRunning, status: queue.status, updatableCount: updatableMods.value.length })
    if (!notice || Date.now() - lastIneffectiveNoticeAt < 60_000) return
    lastIneffectiveNoticeAt = Date.now()
    message.warning(notice, { duration: 8000 })
  })
}

async function runQueueAction(queueAction: 'start' | 'pause') {
  const action = actionScope.capture()
  if (!selectedInstanceId.value || queueActionPending.value) return
  queueActionPending.value = true
  try {
    if (queueAction === 'start') {
      await apiMod.startModDownloadQueue(action.instanceId, { retryFailed: false })
      if (!action.isCurrent()) return
    }
    else {
      const response = await apiMod.cancelModDownloadQueue(action.instanceId)
      if (!action.isCurrent()) return
      downloadQueue.value = response.data
    }
    await refreshQueue()
    if (!action.isCurrent()) return
    if (queueAction === 'start') message.success('已开始下载 Mod')
    else message.info(downloadQueue.value?.status === 'paused' ? '下载已暂停，可恢复下载' : '正在暂停下载，未完成项会保留')
  }
  catch (error: unknown) {
    if (!action.isCurrent() || isAuthUnauthorizedError(error)) return
    message.error(getErrorMessage(error, '下载队列操作失败，请稍后重试'))
  }
  finally {
    if (action.isCurrent()) queueActionPending.value = false
  }
}

async function checkModUpdates() {
  const action = actionScope.capture()
  if (!selectedInstanceId.value || checkingUpdates.value || batchMutationRunning.value) return
  checkingUpdates.value = true
  try {
    const response = await apiMod.checkModUpdates(selectedInstanceId.value, { force: true })
    if (!action.isCurrent()) return
    await loadInstalledMods()
    if (!action.isCurrent()) return
    const notice = resolveModUpdateCheckNotice(response.data)
    if (notice.kind === 'notification') {
      notification[notice.tone]({ title: notice.title ?? 'Mod 版本检查', content: notice.content, duration: 8000 })
    }
    else {
      message[notice.tone](notice.content)
    }
  }
  catch (error: unknown) {
    if (!action.isCurrent() || isAuthUnauthorizedError(error)) return
    message.error(getErrorMessage(error, '检查 Mod 更新失败，已沿用上次结果'))
  }
  finally {
    if (action.isCurrent()) checkingUpdates.value = false
  }
}

async function installFromSteam(item: SteamModListQueryResultItem) {
  const status = resolveMarketRowStatus(item, isPendingWorkshop)
  if (!selectedInstanceId.value || batchBusyIds.value.has(item.workshopId) || status === 'ready' || status === 'pending') return
  mergeSteamRowAfterJob(item.workshopId, 'pending')
  ensurePendingInInstalledList(item)
  await installOrRetryMod({ workshopId: item.workshopId, name: item.title, previewImage: item.previewImage ?? undefined }, '订阅失败，请稍后重试')
}

function openUnsubscribeConfirm(workshopId: string, modName: string) {
  const action = actionScope.capture()
  if (!selectedInstanceId.value || batchBusyIds.value.has(workshopId)) {
    message.warning('请先选择实例')
    return
  }
  dialog.warning({
    title: '取消订阅',
    content: `确定从当前实例取消订阅「${modName}」吗？`,
    positiveText: '取消订阅',
    negativeText: '保留',
    onPositiveClick: () => { if (action.isCurrent()) void unsubscribeMod(workshopId) },
  })
}

async function unsubscribeMod(workshopId: string) {
  const action = actionScope.capture()
  if (!selectedInstanceId.value || batchBusyIds.value.has(workshopId) || unsubscribingWorkshopIds.value.has(workshopId)) return
  const nextUnsubscribing = new Set(unsubscribingWorkshopIds.value)
  nextUnsubscribing.add(workshopId)
  unsubscribingWorkshopIds.value = nextUnsubscribing
  try {
    await apiMod.deleteMod(selectedInstanceId.value, workshopId)
    if (!action.isCurrent()) return
    installedMods.value = installedMods.value.filter(item => item.workshopId !== workshopId)
    checkedRowKeys.value = checkedRowKeys.value.filter(key => key !== workshopId)
    steamMods.value = steamMods.value.map(item => (
      item.workshopId === workshopId
        ? { ...item, subscribed: false, subscribeStatus: null, installed: false, pendingDownload: false }
        : item
    ))
    message.success('已取消订阅')
  }
  catch (error: unknown) {
    if (!action.isCurrent() || isAuthUnauthorizedError(error)) return
    message.error(getErrorMessage(error, '取消订阅失败，请稍后重试'))
  }
  finally {
    if (action.isCurrent()) {
      const next = new Set(unsubscribingWorkshopIds.value)
      next.delete(workshopId)
      unsubscribingWorkshopIds.value = next
    }
  }
}

async function setModEnabledForBatch(
  action: ReturnType<typeof actionScope.capture>,
  workshopId: string,
  enabled: boolean,
) {
  const response = await apiMod.updateMod(action.instanceId, workshopId, { enabled })
  if (!action.isCurrent()) return
  const riskTip = response.data.riskTip?.trim()
  if (riskTip) riskTipBanner.value = riskTip
  installedMods.value = installedMods.value.map(row => (row.workshopId === workshopId ? { ...row, enabled } : row))
}

async function removeSubscribedModForBatch(action: ReturnType<typeof actionScope.capture>, workshopId: string) {
  await apiMod.deleteMod(action.instanceId, workshopId)
  if (!action.isCurrent()) return
  installedMods.value = installedMods.value.filter(item => item.workshopId !== workshopId)
  checkedRowKeys.value = checkedRowKeys.value.filter(key => key !== workshopId)
  steamMods.value = steamMods.value.map(item => (
    item.workshopId === workshopId
      ? { ...item, subscribed: false, subscribeStatus: null, installed: false, pendingDownload: false }
      : item
  ))
}

function revertMarketSubscription(workshopId: string) {
  steamMods.value = steamMods.value.map(item => (
    item.workshopId === workshopId
      ? { ...item, subscribed: false, subscribeStatus: null, installed: false, pendingDownload: false }
      : item
  ))
  installedMods.value = installedMods.value.filter(mod => !(mod.workshopId === workshopId && mod.installStatus === 'pending'))
}

async function subscribeMarketRowForBatch(
  action: ReturnType<typeof actionScope.capture>,
  row: SteamModListQueryResultItem,
) {
  mergeSteamRowAfterJob(row.workshopId, 'pending')
  ensurePendingInInstalledList(row)
  try {
    await installMod({ workshopId: row.workshopId, name: row.title, previewImage: row.previewImage ?? undefined }, {
      onTerminal: job => { if (action.isCurrent()) void handleInstallJobTerminal(job, false) },
    })
  }
  catch (error) {
    if (action.isCurrent()) revertMarketSubscription(row.workshopId)
    throw error
  }
}

function countSelectedPresent(selectedIds: Array<string | number>, currentIds: string[]): number {
  const current = new Set(currentIds)
  return selectedIds.filter(id => current.has(String(id))).length
}

async function runBatchAction(actionName: ModBatchAction) {
  const action = actionScope.capture()
  if (!selectedInstanceId.value || batchMutation.value || reorderingMods.value || batchUpdating.value || checkingUpdates.value || retryingFailedMods.value) {
    return
  }
  const context = batchContext.value
  let targetIds: string[]
  let skipped: number
  const marketRows = new Map(steamMods.value.map(row => [row.workshopId, row]))
  if (actionName === 'subscribe') {
    targetIds = selectMarketSubscriptionTargets(steamMods.value, checkedMarketRowKeys.value, context)
    skipped = countSelectedPresent(checkedMarketRowKeys.value, steamMods.value.map(row => row.workshopId)) - targetIds.length
  }
  else {
    targetIds = installedBatchTargets.value[actionName]
    skipped = countSelectedPresent(checkedRowKeys.value, installedMods.value.map(mod => mod.workshopId)) - targetIds.length
  }
  if (!targetIds.length) {
    message.info('选中的 Mod 当前没有适用项')
    return
  }
  batchMutation.value = { action: actionName, processed: 0, total: targetIds.length }
  batchBusyIds.value = new Set(targetIds)
  try {
    const result = await runModBatch(targetIds, async (workshopId) => {
      if (actionName === 'subscribe') {
        const row = marketRows.get(workshopId)
        if (!row) throw new Error('Mod 已不在当前市场列表中')
        await subscribeMarketRowForBatch(action, row)
      }
      else if (actionName === 'unsubscribe') {
        await removeSubscribedModForBatch(action, workshopId)
      }
      else {
        await setModEnabledForBatch(action, workshopId, actionName === 'enable')
      }
    }, {
      isCurrent: action.isCurrent,
      onProgress: (processed) => {
        if (batchMutation.value?.action === actionName) {
          batchMutation.value = { ...batchMutation.value, processed }
        }
      },
    })
    if (!action.isCurrent() || result.stopped) return
    await loadInstalledMods()
    if (!action.isCurrent()) return
    if (actionName === 'subscribe' && activeTab.value === 'market') {
      await loadSteamMods(false)
      if (!action.isCurrent()) return
    }
    if (actionName === 'subscribe') checkedMarketRowKeys.value = [...result.failed]
    else checkedRowKeys.value = [...result.failed]
    const notice = formatModBatchOutcome({
      action: actionName,
      succeeded: result.succeeded.length,
      failed: result.failed.length,
      skipped,
    })
    if (result.failed.length) message.warning(notice)
    else message.success(notice)
  }
  catch (error) {
    if (!action.isCurrent() || isAuthUnauthorizedError(error)) return
    message.error(getErrorMessage(error, '批量操作失败，请稍后重试'))
  }
  finally {
    if (action.isCurrent()) {
      batchMutation.value = null
      batchBusyIds.value = new Set()
    }
  }
}

function requestBatchAction(actionName: ModBatchAction) {
  if (batchActionsBlocked.value || batchMutation.value) return
  if (actionName !== 'unsubscribe') {
    void runBatchAction(actionName)
    return
  }
  const count = installedBatchTargets.value.unsubscribe.length
  if (!count) {
    message.info('选中的 Mod 当前没有适用项')
    return
  }
  const action = actionScope.capture()
  dialog.warning({
    title: batchActionLabel(actionName),
    content: `确定取消订阅选中的 ${count} 个 Mod 吗？`,
    positiveText: '取消订阅',
    negativeText: '保留',
    onPositiveClick: () => { if (action.isCurrent()) void runBatchAction('unsubscribe') },
  })
}

async function onBlacklistChanged() {
  if (!selectedInstanceId.value) return
  await Promise.all([
    loadInstalledMods(),
    activeTab.value === 'market' ? loadSteamMods(false, true) : Promise.resolve(),
  ])
}

async function subscribeManualWorkshop(workshopId: string) {
  if (manualSubscribing.value || batchMutationRunning.value) return
  const action = actionScope.capture()
  if (!selectedInstanceId.value) {
    message.warning('请先选择实例')
    return
  }
  const instanceId = selectedInstanceId.value
  const existing = installedMods.value.find(mod => mod.workshopId === workshopId)
  if (existing && existing.installStatus === 'ready') {
    message.info('该 Mod 已在订阅列表中')
    return
  }
  ensurePendingInInstalledList({ workshopId, title: `工坊 ${workshopId}`, previewImage: null })
  manualSubscribing.value = true
  try {
    await installMod({ workshopId, name: `工坊 ${workshopId}` }, {
      onTerminal: job => { if (action.isCurrent()) void handleInstallJobTerminal(job) },
    })
    if (!action.isCurrent()) return
    addModPopoverRef.value?.reset()
    addModOpen.value = false
    void enrichSubscribedModIdentity({
      instanceId,
      workshopId,
      isCurrent: () => action.isCurrent(),
      reload: loadInstalledMods,
      resolve: (targetInstanceId, workshopIds) =>
        apiMod.resolveModIdentity(targetInstanceId, { workshopIds }, { suppressErrorToast: true }),
    })
  }
  catch (error: unknown) {
    if (!action.isCurrent() || isAuthUnauthorizedError(error)) return
    message.error(getErrorMessage(error, '订阅失败，请稍后重试'))
  }
  finally {
    if (action.isCurrent()) manualSubscribing.value = false
  }
}

function onInstanceChange(value: string) {
  selectedInstanceId.value = value
  resetMarket()
  checkedRowKeys.value = []
  installedMods.value = []
  modInstanceStatus.value = ''
  riskTipBanner.value = null
  resetState()
  void Promise.all([loadSteamMods(true, true), loadInstalledMods()])
}

function resetMarketFilters() {
  checkedMarketRowKeys.value = []
  steamKeyword.value = ''
  steamSort.value = 'trend'
  steamTrendDays.value = 7
}

function searchSteamMods(resetPage: boolean) {
  checkedMarketRowKeys.value = []
  void loadSteamMods(resetPage)
}

function changeMarketPage(page: number) {
  if (batchMutationRunning.value) return
  checkedMarketRowKeys.value = []
  changeSteamPage(page)
}

const triggerSteamReloadDebounced = useDebounceFn(() => {
  if (!pageActive || activeTab.value !== 'market' || !selectedInstanceId.value) return
  checkedMarketRowKeys.value = []
  void loadSteamMods(true, true)
}, 400)

watch([steamSort, steamTrendDays], () => {
  if (activeTab.value !== 'market' || !selectedInstanceId.value) return
  triggerSteamReloadDebounced()
})

watch(steamKeyword, (keyword, previousKeyword) => {
  if (!keyword.trim() && steamSort.value === 'relevance') {
    steamSort.value = 'trend'
    if (activeTab.value === 'market' && selectedInstanceId.value) triggerSteamReloadDebounced()
    return
  }
  if (activeTab.value !== 'market' || !selectedInstanceId.value || keyword.trim() === previousKeyword.trim()) return
  triggerSteamReloadDebounced()
})

watch(activeTab, (tab) => {
  if (tab !== 'market' && !batchMutationRunning.value) checkedMarketRowKeys.value = []
  if (tab === 'market' && selectedInstanceId.value) void loadSteamMods(false, true)
  if (tab === 'subscribed' && selectedInstanceId.value && !loadingInstalled.value) void loadInstalledMods()
})

watch(steamMods, (rows) => {
  const present = new Set(rows.map(row => row.workshopId))
  const next = checkedMarketRowKeys.value.filter(key => present.has(String(key)))
  if (next.length !== checkedMarketRowKeys.value.length) checkedMarketRowKeys.value = next
})

watch(() => route.query, (query) => {
  activeTab.value = query.tab === 'market' ? 'market' : 'subscribed'
  if (isLockedInstance.value) {
    return
  }
  const id = typeof query.instanceId === 'string' ? query.instanceId : ''
  if (id && id !== selectedInstanceId.value && instances.value.some(item => item.id === id)) onInstanceChange(id)
})

watch(resolvedLockedInstanceId, (nextId) => {
  if (!pageActive || loadingInstances.value || !nextId || nextId === selectedInstanceId.value) {
    return
  }
  onInstanceChange(nextId)
})

watch([selectedInstanceId, activeTab], ([instanceId, tab]) => {
  if (!pageActive || loadingInstances.value || !instanceId) return
  if (isLockedInstance.value) {
    if (route.query.tab !== tab) {
      void router.replace({ query: { ...route.query, tab } })
    }
    return
  }
  if (route.query.instanceId !== instanceId || route.query.tab !== tab) {
    void router.replace({ query: { ...route.query, instanceId, tab } })
  }
})

onMounted(async () => {
  await loadInstances()
  if (!pageActive) return
  await Promise.all([loadSteamMods(true, true), loadInstalledMods()])
})

onBeforeUnmount(() => {
  pageActive = false
  actionScope.invalidate()
  abortMarketRequest()
  clearDragState()
})
</script>

<template>
  <div :class="['dst-mod-page min-w-0', isDesktopEmbedded ? 'p-0' : 'p-3 md:p-4']">
    <FaPageMain class="!m-0 min-w-0" main-class="!p-3 sm:!p-5">
      <template #title>
        <div class="flex flex-wrap items-center gap-3">
          <h1 class="mr-auto text-lg font-semibold">Mod 管理</h1>
          <NSelect
            v-if="!isLockedInstance"
            class="mod-instance-select"
            :value="selectedInstanceId || null"
            :loading="loadingInstances"
            :options="instanceOptions"
            :disabled="!hasInstallableInstances"
            :placeholder="instanceSelectPlaceholder"
            aria-label="目标实例"
            @update:value="onInstanceChange"
          />
          <AddModPopover
            v-if="hasPermission('mod:install')"
            ref="addModPopoverRef"
            v-model:show="addModOpen"
            :disabled="!hasSelectedInstance || batchMutationRunning"
            :submitting="manualSubscribing"
            @subscribe="subscribeManualWorkshop"
            @open-local-import="localImportShow = true"
          />
          <NButton
            v-if="hasPermission('mod:read') || hasPermission('settings:read')"
            size="small"
            secondary
            @click="blacklistDrawerShow = true"
          >
            全局黑名单
          </NButton>
        </div>
      </template>

      <NButton
        v-if="!isLockedInstance && !hasInstallableInstances && !loadingInstances && hasPermission('instance:read')"
        type="primary"
        class="mb-3"
        @click="router.push(routeToNodeInstance())"
      >
        前往实例管理
      </NButton>
      <NAlert v-if="blacklistedInstalledMods.length > 0" type="error" :bordered="false" class="mb-3">
        当前实例中有 {{ blacklistedInstalledMods.length }} 个已订阅 Mod 命中全局黑名单，无法启用或更新。
      </NAlert>
      <NAlert v-if="riskTipBanner" type="warning" class="mb-3" closable @close="riskTipBanner = null">
        {{ riskTipBanner }}
      </NAlert>

      <div ref="listElement" class="min-w-0">
        <NTabs v-model:value="activeTab" type="line">
          <NTabPane name="subscribed" display-directive="if" :tab-props="keyboardTabProps(activeTab === 'subscribed')">
            <template #tab>已订阅 ({{ subscribedTabCount }})</template>
            <SubscribedModsTab
              v-model:checked-row-keys="checkedRowKeys"
              :selected-instance-id="selectedInstanceId"
              :has-selected-instance="hasSelectedInstance"
              :is-mobile-mode="isMobileMode"
              :loading="loadingInstalled"
              :checking-updates="checkingUpdates"
              :batch-updating="batchUpdating"
              :queue-action-pending="queueActionPending"
              :retrying-failed-mods="retryingFailedMods"
              :installed-mods="installedMods"
              :downloading-count="downloadingMods.length"
              :download-queue="downloadQueue"
              :queue-control="queueControl"
              :updatable-count="updatableMods.length"
              :selected-updatable-count="selectedUpdatableMods.length"
              :last-update-checked-at="lastUpdateCheckedAt"
              :summary="subscribedSummary"
              :mod-check-hint="modCheckHint"
              :unsubscribing-ids="unsubscribingWorkshopIds"
              :is-pending-workshop="isPendingWorkshop"
              :pending-download-label="pendingDownloadLabel"
              :is-mod-updatable="isModUpdatable"
              :can-redownload-mod="canRedownloadMod"
              :can-drag-mod="canDragMod"
              :running-batch-action="installedBatchRunningAction"
              :batch-progress="batchMutation ? { processed: batchMutation.processed, total: batchMutation.total } : null"
              :batch-selected-counts="installedBatchCounts"
              :batch-busy-ids="batchBusyIds"
              :batch-action-blocked="batchActionsBlocked"
              :row-props="subscribedRowProps"
              :has-progress-class="hasModProgressClass"
              :bind-progress-surface="bindModProgressSurface"
              :bind-table-ref="bindSubscribedTableRef"
              :bind-cards-ref="bindSubscribedCardsRef"
              @batch-action="requestBatchAction"
              @check-updates="checkModUpdates"
              @update-all="updateAllOutdatedMods"
              @update-selected="batchUpdateSelectedMods"
              @queue-action="runQueueAction"
              @retry-all-failed="retryAllFailedMods"
              @refresh="loadInstalledMods()"
              @toggle-mod="toggleSubscribedMod"
              @retry-mod="retryFailedInstall"
              @update-mod="updateInstalledMod"
              @configure-mod="openModConfig"
              @open-local-import="localImportShow = true"
              @unsubscribe-mod="row => openUnsubscribeConfirm(row.workshopId, row.name)"
              @toggle-pin="toggleModPinned"
              @open-version-history="openModVersionHistory"
              @open-auto-update="autoUpdateModalShow = true"
              @detail="goToModDetail"
              @sort-keydown="onModSortKeydown"
            />
          </NTabPane>

          <NTabPane name="market" tab="Mod 市场" display-directive="show" :tab-props="keyboardTabProps(activeTab === 'market')">
            <ModMarketTab
              v-model:keyword="steamKeyword"
              v-model:sort="steamSort"
              v-model:trend-days="steamTrendDays"
              v-model:checked-row-keys="checkedMarketRowKeys"
              :has-selected-instance="hasSelectedInstance"
              :is-mobile-mode="isMobileMode"
              :loading="loadingSteam"
              :load-error="steamLoadError"
              :meta="steamMeta"
              :meta-text="steamMetaText"
              :connection-title="marketConnectionTitle"
              :connection-description="marketConnectionDescription"
              :empty-description="marketEmptyDescription"
              :source-url="steamSourceUrl"
              :paging-summary="steamPagingSummary"
              :mods="steamMods"
              :page="steamPage"
              :resolved-page-count="resolvedPageCount"
              :pagination="pagination"
              :unsubscribing-ids="unsubscribingWorkshopIds"
              :is-pending-workshop="isPendingWorkshop"
              :pending-download-label="pendingDownloadLabel"
              :batch-mutation-running="batchMutation?.action === 'subscribe'"
              :batch-action-locked="batchActionsBlocked"
              :batch-busy-ids="batchBusyIds"
              :batch-selected-count="marketSubscriptionTargets.length"
              :batch-progress="batchMutation?.action === 'subscribe' ? { processed: batchMutation.processed, total: batchMutation.total } : null"
              :is-row-selectable="isMarketRowSelectable"
              @search="searchSteamMods"
              @reset="resetMarketFilters"
              @page-change="changeMarketPage"
              @open-proxy-help="accessStatusPanel?.openConfiguration()"
              @install="installFromSteam"
              @retry="retryFromMarket"
              @unsubscribe="row => openUnsubscribeConfirm(row.workshopId, row.title)"
              @detail="goToModDetail"
              @run-batch-subscribe="requestBatchAction('subscribe')"
            />
          </NTabPane>
        </NTabs>
      </div>

      <ModAccessStatusPanel ref="accessStatusPanel" class="mt-4" :instance-id="selectedInstanceId" :queue="downloadQueue" />

      <ModConfigModal
        :key="'config-' + selectedInstanceId"
        v-model:show="configModalShow"
        :instance-id="selectedInstanceId"
        :workshop-id="configTarget?.workshopId ?? ''"
        :mod-name="configTarget?.name ?? ''"
        @saved="onModConfigSaved"
      />
      <ModAutoUpdateModal
        v-model:show="autoUpdateModalShow"
        :instance-id="selectedInstanceId"
        @updated="loadInstalledMods()"
      />
      <ModVersionHistoryModal
        v-model:show="versionHistoryModalShow"
        :instance-id="selectedInstanceId"
        :workshop-id="versionHistoryTarget?.workshopId ?? ''"
        :mod-name="versionHistoryTarget?.name ?? ''"
        @rolled-back="onModVersionRolledBack"
      />
      <LocalModImportModal
        :key="'import-' + selectedInstanceId"
        v-model:show="localImportShow"
        :instance-id="selectedInstanceId"
        :stopped="modInstanceStatus === 'stopped'"
        :existing-ids="installedMods.map(mod => mod.workshopId)"
        @imported="loadInstalledMods()"
      />
      <NDrawer v-model:show="blacklistDrawerShow" :width="isMobileMode ? '100%' : 720" placement="right">
        <NDrawerContent title="全局禁用 Mod 黑名单" closable>
          <GlobalModBlacklistSection v-if="blacklistDrawerShow" compact @changed="onBlacklistChanged" />
        </NDrawerContent>
      </NDrawer>
    </FaPageMain>
  </div>
</template>

<style scoped>
.mod-instance-select { width: min(100%, 20rem); }
.dst-mod-page :deep(.mod-sort-handle) {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 8px;
  border-radius: 4px;
  cursor: grab;
  touch-action: none;
}
.dst-mod-page :deep(.mod-sort-handle:disabled) { cursor: default; opacity: 0.35; }
.dst-mod-page :deep(.mod-sort-handle:focus-visible) { outline: 2px solid currentColor; outline-offset: 2px; }
.dst-mod-page :deep(.mod-sort-ghost) { opacity: 0.4; }
.dst-mod-table { font-variant-numeric: tabular-nums; }
@media (max-width: 600px) {
  .mod-instance-select { order: 1; width: 100%; }
}
</style>
