<script setup lang="ts">
import type { DataTableRowKey, DropdownOption } from 'naive-ui'
import type { InstallableGameItem, InstanceItem, InstanceListQuery, InstanceStatus, InstanceStatusCounts, InstanceUpdateCheckJobPayload } from '@/api/modules/instance'
import type { NodeListItem } from '@/api/modules/node'
import { NButton, NButtonGroup, NDataTable, NDropdown, NModal, NSelect, NSpace, useNotification } from 'naive-ui'
import AdminListToolbar from '@/components/AdminListToolbar.vue'
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, toRefs } from 'vue'
import apiInstance from '@/api/modules/instance'
import {
  routeToInstanceConsole,
  routeToInstanceDetail,
} from '@/navigation/game-routes'
import { blurFocusedElement } from '@/utils'
import { isInstanceInstallingStatus } from '../instanceDisplay'
import {
  collectInstallResultNotifications,
  shouldShowPostCreateInstallGuide,
} from '../instanceInstallGuide'
import {
  canForceUpdateInstance,
  useInstanceLifecycleActions,
} from '../composables/useInstanceLifecycleActions'
import { useInstanceRuntimeObservability } from '../composables/useInstanceRuntimeObservability'
import { useInstanceStartup } from '../composables/useInstanceStartup'
import { useInstanceUpdateNotification } from '../composables/useInstanceUpdateNotification'
import { buildInstanceUpdateCheckNotice, INSTANCE_VERSION_UNKNOWN_NOTICE } from '../instanceUpdatePresentation'
import { waitForInstanceUpdateCheckJob } from '../composables/instanceUpdateCheckJob'
import { useInstallRowProgress } from '../composables/useInstallRowProgress'
import InstanceCreateModal from './InstanceCreateModal.vue'
import InstanceInstallLogModal from './InstanceInstallLogModal.vue'
import InstanceMobileCardList from './InstanceMobileCardList.vue'
import InstanceStatCards from './InstanceStatCards.vue'
import { actionToDropdownOption, buildInstanceRowActions, createInstanceTableColumns } from './instanceTableColumns'
import '@/composables/taskRowProgress.css'

defineOptions({
  name: 'NodeInstanceManagementPanel',
})

interface Props {
  nodes: NodeListItem[]
  steamcmdInstalled: boolean
}

const props = defineProps<Props>()
const { nodes, steamcmdInstalled } = toRefs(props)

const notification = useNotification()
const router = useRouter()
const { auth: hasPermission } = useAppAuth()

const appSettingsStore = useAppSettingsStore()
const isMobileMode = computed(() => appSettingsStore.mode === 'mobile')

const instanceLoading = ref(false)
const updateCheckLoading = ref(false)
const instances = ref<InstanceItem[]>([])
const { syncStartupPolling, stopStartupPolling } = useInstanceStartup(instances, (id, startup) => {
  instances.value = instances.value.map(item => item.id === id ? { ...item, startup } : item)
}, () => { void fetchInstances({ silent: true }) })
const { surface: progressSurface, rowProps: installRowProps, trackAccepted } = useInstallRowProgress(instances)
function bindProgressSurface(element: unknown) { progressSurface.value = element as HTMLElement | null }

const checkedInstanceIds = ref<DataTableRowKey[]>([])
const selectedInstances = computed(() => instances.value.filter(row => checkedInstanceIds.value.includes(row.id)))
const forceUpdateDisabledReason = computed(() => {
  if (forceUpdateLoading.value) return '正在提交强制校验并更新'
  if (updateCheckLoading.value) return '正在检查更新'
  if (!selectedInstances.value.length) return '请先勾选实例'
  if (selectedInstances.value.some(row => !canForceUpdateInstance(row))) return '请先停止所选实例'
  if (selectedInstances.value.some(row => isInstanceActionRunning(row.id))) return '所选实例正在执行操作'
  return ''
})
const updateMenuOptions = computed<DropdownOption[]>(() => [{
  key: 'force-update',
  label: !selectedInstances.value.length
    ? '强制校验并更新所选实例'
    : forceUpdateDisabledReason.value
      ? `强制校验并更新所选实例（${forceUpdateDisabledReason.value}）`
      : `强制校验并更新所选实例（${selectedInstances.value.length}）`,
  disabled: Boolean(forceUpdateDisabledReason.value),
}])

function selectUpdateMenu(key: string) {
  if (key === 'force-update' && !forceUpdateDisabledReason.value) {
    confirmForceUpdateInstances([...selectedInstances.value])
  }
}

function toggleInstanceSelection(id: string, checked: boolean) {
  checkedInstanceIds.value = checked
    ? [...new Set([...checkedInstanceIds.value, id])]
    : checkedInstanceIds.value.filter(key => key !== id)
}

const {
  clearLegacyStorage: clearLegacyUpdateNotifyStorage,
  dismiss: dismissInstanceUpdateNotification,
  suppressForCurrentBatch: suppressInstanceUpdateNotificationForCurrentBatch,
} = useInstanceUpdateNotification(instances, notification)

/** 实例生命周期操作：列表页与详情页共用同一套确认/引导/端口冲突处理逻辑 */
const {
  isActionLoading,
  isInstanceActionRunning,
  confirmStartInstance,
  confirmUpdateInstance,
  confirmForceUpdateInstances,
  forceUpdateLoading,
  confirmDangerousInstanceAction,
} = useInstanceLifecycleActions({
  refresh: fetchInstances,
  onBeforeUpdate: suppressInstanceUpdateNotificationForCurrentBatch,
  onUpdateAccepted: openInstallLogModal,
  onInstallTaskAccepted: (row, taskId) => registerAcceptedInstall(row.id, taskId),
})

const {
  uptimeNowMs,
  syncRuntimeObservabilityPolling,
  stopRuntimeObservability,
  getMetricsForInstance,
} = useInstanceRuntimeObservability(instances)

const keywordFilter = ref('')
const statusFilter = ref<'all' | InstanceStatus>('all')
const selectedNodeId = ref<string>('all')
const createModalVisible = ref(false)
const createGuideVisible = ref(false)
const installableGames = ref<InstallableGameItem[]>([])
const installLogVisible = ref(false)
const installLogInstanceName = ref('')
const installLogTargetId = ref('')
/** 安装结束后的列表/版本刷新去重，避免 watch、日志轮询与列表边沿重复触发 */
let installTerminalRefreshInFlight: Promise<void> | null = null
/** 曾处于安装中的实例，用于在列表刷新后补发完成/失败提示 */
const installNotifyPendingIds = new Map<string, string>()
let fetchGeneration = 0
let instanceRequest: Promise<void> | undefined
let instanceRequestKey = ''

function registerAcceptedInstall(id: string, taskId: string) {
  // 受理前发出的列表可能尚未包含这次任务，不能合并到后续刷新。
  fetchGeneration++
  instanceRequest = undefined
  installNotifyPendingIds.set(id, taskId)
  trackAccepted(id, taskId)
}

/** 列宽总和，启用横向滚动，避免中间列被挤压为 0（操作列移动端收拢为「更多」） */
const INSTANCE_TABLE_SCROLL_X = computed(() => (isMobileMode.value ? 1038 : 1108))
const INSTANCE_INSTALL_POLL_MS = 2000

/** 单节点部署（本面板的常态）：隐藏「节点」概念，避免新用户困惑 */
const isSingleNode = computed(() => nodes.value.length <= 1)

const nodeOptions = computed(() => [
  { label: '全部节点', value: 'all' },
  ...nodes.value.map(node => ({ label: node.name, value: node.id })),
])

const statusFilterOptions = [
  { label: '全部', value: 'all' },
  { label: '未安装', value: 'pending_install' },
  { label: '运行中', value: 'running' },
  { label: '已停止', value: 'stopped' },
  { label: '安装中', value: 'installing' },
  { label: '异常', value: 'error' },
]

/** 统计卡计数：由后端按节点/关键词范围全量统计，不受状态筛选影响，切换标签时数字保持稳定 */
const statusCounts = ref<InstanceStatusCounts>({
  total: 0,
  pendingInstall: 0,
  running: 0,
  stopped: 0,
  installing: 0,
  error: 0,
})

async function fetchStatusCounts({ nodeId, keyword }: InstanceListQuery, generation: number) {
  try {
    const res = await apiInstance.getInstanceStatusCounts({ nodeId, keyword })
    if (generation === fetchGeneration && res.data && typeof res.data === 'object') {
      statusCounts.value = res.data
    }
  }
  catch {
    // 全局拦截器已提示错误原因；失败时保留旧计数
  }
}

function applyStatusFilter(filter: 'all' | InstanceStatus) {
  statusFilter.value = filter
  void fetchInstances()
}

function getNodeName(nodeId: string) {
  return nodes.value.find(node => node.id === nodeId)?.name ?? nodeId
}

function getInstanceRowKey(row: InstanceItem) {
  return row.id
}

function openDetail(id: string) {
  router.push(routeToInstanceDetail(id))
}

function openConsole(id: string) {
  router.push(routeToInstanceConsole(id))
}

const rowActionDeps = {
  hasPermission,
  isActionLoading,
  isInstanceActionRunning,
  openDetail,
  openConsole,
  confirmUpdate: confirmUpdateInstance,
  confirmStart: confirmStartInstance,
  confirmDangerous: confirmDangerousInstanceAction,
}

const instanceColumns = computed(() => createInstanceTableColumns({
  isMobileMode: isMobileMode.value,
  isSingleNode: isSingleNode.value,
  canUpdate: hasPermission('instance:update'),
  uptimeNowMs: uptimeNowMs.value,
  getNodeName,
  getMetricsForInstance,
  openDetail,
  openInstallLogModal,
  actionDeps: rowActionDeps,
}))

function mobileActionOptions(row: InstanceItem): DropdownOption[] {
  return buildInstanceRowActions(row, rowActionDeps).filter(action => !action.inlineOnly).map(actionToDropdownOption)
}

function selectMobileAction(row: InstanceItem, key: string) {
  const action = buildInstanceRowActions(row, rowActionDeps).find(item => item.key === key)
  if (!action || action.disabled || action.loading) {
    return
  }
  action.onClick()
}

function hasMobileActionLoading(row: InstanceItem): boolean {
  return buildInstanceRowActions(row, rowActionDeps).some(action => action.loading)
}

function openCreateModal() {
  createModalVisible.value = true
}

function closeCreateGuideModal() {
  createGuideVisible.value = false
}

async function handleInstanceCreated(created: InstanceItem & { taskId?: string }) {
  if (created.taskId) {
    registerAcceptedInstall(created.id, created.taskId)
  }
  await fetchInstances()
  if (shouldShowPostCreateInstallGuide(created)) {
    createGuideVisible.value = true
  }
}

async function fetchInstallableGames() {
  const res = await apiInstance.getInstallableGames()
  installableGames.value = res.data
}

function shouldCheckVersionAfterInstall(instanceId: string) {
  if (!steamcmdInstalled.value) {
    return false
  }
  const row = instances.value.find(item => item.id === instanceId)
  if (row?.status === 'error') {
    return false
  }
  return row?.status === 'stopped'
}

async function refreshVersionStatusAfterSuccessfulInstall(instanceId: string) {
  if (!shouldCheckVersionAfterInstall(instanceId)) {
    return
  }
  void apiInstance.checkInstanceUpdates([instanceId]).catch(() => {})
  await fetchInstances({ silent: true })
}

function notifyInstanceUpdateCheckResult(status: InstanceUpdateCheckJobPayload) {
  if (status.error) {
    faToast.error(INSTANCE_VERSION_UNKNOWN_NOTICE)
    return
  }
  const notice = buildInstanceUpdateCheckNotice(status.result?.items ?? [])
  faToast[notice.tone](notice.message)
}

function handleInstallTerminal(preferredInstanceId?: string) {
  if (installTerminalRefreshInFlight) {
    return installTerminalRefreshInFlight
  }
  installTerminalRefreshInFlight = (async () => {
    const instanceId = preferredInstanceId?.trim() || installLogTargetId.value || undefined
    await fetchInstances({ silent: true })
    if (instanceId) {
      await refreshVersionStatusAfterSuccessfulInstall(instanceId)
    }
  })().finally(() => {
    installTerminalRefreshInFlight = null
  })
  return installTerminalRefreshInFlight
}

async function openInstallLogModal(instance: InstanceItem) {
  blurFocusedElement()
  installLogTargetId.value = instance.id
  installLogInstanceName.value = instance.name
  installLogVisible.value = true
}

function syncInstallTerminalNotifications(list: InstanceItem[]) {
  for (const payload of collectInstallResultNotifications(list, installNotifyPendingIds)) {
    notification[payload.type]({ title: payload.title, content: payload.content, duration: payload.durationMs })
  }
}

async function fetchInstances(options?: { silent?: boolean }) {
  const query = {
    nodeId: selectedNodeId.value !== 'all' ? selectedNodeId.value : undefined,
    status: statusFilter.value !== 'all' ? statusFilter.value : undefined,
    keyword: keywordFilter.value.trim() || undefined,
  }
  const key = JSON.stringify(query)
  if (!options?.silent) {
    instanceLoading.value = true
  }
  if (instanceRequest && instanceRequestKey === key) return instanceRequest
  const generation = ++fetchGeneration
  instanceRequestKey = key
  instanceRequest = loadInstanceList(query, generation)
  return instanceRequest
}

async function loadInstanceList(query: InstanceListQuery, generation: number) {
  const filtered = Boolean(query.nodeId || query.status || query.keyword)
  try {
    const [res, , full] = await Promise.all([
      apiInstance.getInstanceList(query),
      fetchStatusCounts(query, generation),
      filtered && installNotifyPendingIds.size ? apiInstance.getInstanceList() : Promise.resolve(null),
    ])
    if (generation !== fetchGeneration) return
    instances.value = Array.isArray(res.data) ? res.data : []
    checkedInstanceIds.value = checkedInstanceIds.value.filter(id => instances.value.some(row => row.id === id))
    syncInstallTerminalNotifications(full && Array.isArray(full.data) ? full.data : instances.value)
    syncRuntimeObservabilityPolling()
  }
  catch {
    // 全局拦截器已提示错误原因；轮询/刷新失败时保留旧列表，避免安装进度闪空
  }
  finally {
    if (generation === fetchGeneration) {
      instanceLoading.value = false
      instanceRequest = undefined
    }
  }
}

async function searchInstances() {
  await fetchInstances()
}

async function checkAllInstanceUpdates() {
  if (!steamcmdInstalled.value || instances.value.length === 0) {
    return
  }
  updateCheckLoading.value = true
  faToast.info('正在检查更新…', { duration: 6000 })
  try {
    const startRes = await apiInstance.checkInstanceUpdates()
    const finalStatus = startRes.data.checking
      ? await waitForInstanceUpdateCheckJob()
      : startRes.data
    await fetchInstances()
    notifyInstanceUpdateCheckResult(finalStatus)
  }
  catch {
    faToast.error(INSTANCE_VERSION_UNKNOWN_NOTICE)
  }
  finally {
    updateCheckLoading.value = false
  }
}

async function refreshInstancesAndResetKeyword() {
  keywordFilter.value = ''
  await fetchInstances()
}

onMounted(async () => {
  clearLegacyUpdateNotifyStorage()
  await Promise.all([
    fetchInstallableGames(),
    fetchInstances(),
  ])
  syncRuntimeObservabilityPolling()
  syncStartupPolling()
})
onActivated(syncStartupPolling)
onDeactivated(stopStartupPolling)

let hadInstallingInstance = false
const instancePollingTimer = setInterval(() => {
  const hasInstalling = instances.value.some(item => isInstanceInstallingStatus(item.status))
  if (hasInstalling || installNotifyPendingIds.size) {
    hadInstallingInstance = true
    void fetchInstances({ silent: true })
    return
  }
  if (hadInstallingInstance) {
    hadInstallingInstance = false
    void handleInstallTerminal()
  }
}, INSTANCE_INSTALL_POLL_MS)

onBeforeUnmount(() => {
  fetchGeneration++
  installNotifyPendingIds.clear()
  clearInterval(instancePollingTimer)
  stopRuntimeObservability()
  stopStartupPolling()
  dismissInstanceUpdateNotification()
})
</script>

<template>
  <FaPageMain title="实例管理">
    <section :ref="bindProgressSurface" class="task-progress-surface p-4 border border-border rounded-xl bg-card space-y-4">
      <InstanceStatCards
        :counts="statusCounts"
        :active-filter="statusFilter"
        @select="applyStatusFilter"
      />

      <AdminListToolbar
        v-model:keyword="keywordFilter"
        keyword-placeholder="实例名称 / 游戏"
        :search-loading="instanceLoading"
        :reset-disabled="!keywordFilter && selectedNodeId === 'all' && statusFilter === 'all'"
        @search="searchInstances"
        @reset="refreshInstancesAndResetKeyword"
      >
        <template #filters>
          <NSelect
            v-if="!isSingleNode"
            v-model:value="selectedNodeId"
            :options="nodeOptions"
            class="w-full md:w-44"
            placeholder="节点"
            @update:value="fetchInstances"
          />
          <NSelect
            v-model:value="statusFilter"
            :options="statusFilterOptions"
            class="w-full md:w-44"
            placeholder="状态"
            @update:value="fetchInstances"
          />
        </template>
        <template #actions>
          <!-- 检查更新只是查询，但后端这条接口也要 instance:update（结果只对"能更新的人"有意义） -->
          <AppAuth value="instance:update">
            <NButtonGroup class="flex-1 min-w-0 md:flex-none">
              <NButton
                class="flex-1"
                type="warning"
                strong
                secondary
                :loading="updateCheckLoading"
                :disabled="!steamcmdInstalled || instances.length === 0 || forceUpdateLoading"
                @click="checkAllInstanceUpdates"
              >
                <template #icon>
                  <FaIcon name="i-ri:refresh-line" />
                </template>
                检查更新
              </NButton>
              <NDropdown trigger="click" :options="updateMenuOptions" @select="selectUpdateMenu">
                <NButton
                  type="warning"
                  secondary
                  aria-label="更新操作菜单"
                  :loading="forceUpdateLoading"
                  :disabled="instances.length === 0 || updateCheckLoading || forceUpdateLoading"
                >
                  <template #icon>
                    <FaIcon name="i-ri:arrow-down-s-line" />
                  </template>
                </NButton>
              </NDropdown>
            </NButtonGroup>
            <span v-if="checkedInstanceIds.length" class="self-center text-xs text-muted-foreground">已选 {{ checkedInstanceIds.length }} 个实例</span>
          </AppAuth>
          <AppAuth value="instance:create">
            <NButton class="flex-1 min-w-0 md:flex-none" type="primary" @click="openCreateModal">
              <template #icon>
                <FaIcon name="i-ri:add-line" />
              </template>
              创建实例
            </NButton>
          </AppAuth>
        </template>
      </AdminListToolbar>

      <InstanceMobileCardList
        v-if="isMobileMode"
        :instances="instances"
        :loading="instanceLoading"
        :checked-instance-ids="checkedInstanceIds"
        :uptime-now-ms="uptimeNowMs"
        :install-row-props="installRowProps"
        :get-node-name="getNodeName"
        :get-metrics-for-instance="getMetricsForInstance"
        :mobile-action-options="mobileActionOptions"
        :has-mobile-action-loading="hasMobileActionLoading"
        @open-create="openCreateModal"
        @toggle-selection="toggleInstanceSelection"
        @open-detail="openDetail"
        @open-console="openConsole"
        @select-action="selectMobileAction"
      />
      <div v-else class="min-h-80 overflow-x-auto">
        <NDataTable
          v-model:checked-row-keys="checkedInstanceIds"
          :bordered="false"
          :single-line="false"
          size="small"
          :scroll-x="INSTANCE_TABLE_SCROLL_X"
          :columns="instanceColumns"
          :data="instances"
          :row-key="getInstanceRowKey"
          :row-props="installRowProps"
          :loading="instanceLoading"
          class="w-full"
        >
          <template #empty>
            <div class="py-10 mx-auto max-w-md text-center space-y-3">
              <p class="text-base font-medium">
                三步开启你的饥荒服务器
              </p>
              <ol class="list-decimal list-inside space-y-1 text-sm text-muted-foreground text-left">
                <li>创建实例 —— 选择游戏，自动完成安装</li>
                <li>配置房间与世界 —— 服务器名、密码、地图</li>
                <li>启动实例 —— 把服务器名告诉朋友即可加入</li>
              </ol>
              <AppAuth value="instance:create">
                <NButton type="primary" @click="openCreateModal">
                  创建第一个实例
                </NButton>
              </AppAuth>
            </div>
          </template>
        </NDataTable>
      </div>
    </section>

    <InstanceCreateModal
      v-model:show="createModalVisible"
      :nodes="nodes"
      :installable-games="installableGames"
      :is-single-node="isSingleNode"
      @created="handleInstanceCreated"
    />

    <NModal
      v-model:show="createGuideVisible"
      preset="card"
      title="安装进行中"
      :style="{ width: '560px' }"
      :mask-closable="false"
    >
      <div class="space-y-3 text-sm leading-relaxed text-foreground">
        <p>
          实例正在安装，完成后会提醒你。
        </p>
      </div>
      <template #footer>
        <NSpace justify="end">
          <NButton @click="closeCreateGuideModal">
            稍后再说
          </NButton>
        </NSpace>
      </template>
    </NModal>

    <InstanceInstallLogModal
      v-model:show="installLogVisible"
      :instance-id="installLogTargetId"
      :instance-name="installLogInstanceName"
      @terminal="handleInstallTerminal"
    />
  </FaPageMain>
</template>
