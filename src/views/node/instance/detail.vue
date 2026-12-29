<script setup lang="ts">
import type { InstanceConnectInfo, InstanceItem } from '@/api/modules/instance'
import type { ClusterConfigDto, ClusterOnlinePlayersDto } from '@/api/modules/cluster'
import type { ModListDto } from '@/api/modules/mod'
import apiCluster from '@/api/modules/cluster'
import apiInstance from '@/api/modules/instance'
import apiMod from '@/api/modules/mod'
import apiTunnel from '@/api/modules/tunnel'
import apiWorld, { type InstanceWorldOverview } from '@/api/modules/world-config'
import type { TunnelSharePayload } from '../../../../shared/contracts/tunnel'
import FrpWorkbench from '@/components/tunnel/FrpWorkbench.vue'
import InstanceTunnelCard from '@/components/tunnel/InstanceTunnelCard.vue'
import CrashRecoveryCard from '@/components/instance/CrashRecoveryCard.vue'
import TunnelShareModal from '@/components/tunnel/TunnelShareModal.vue'
import TunnelWorkbench from '@/components/tunnel/TunnelWorkbench.vue'
import { apiErrorMessage } from '@/utils/apiErrorMessage'
import { NButton, NCard, NModal, NSkeleton, NTabPane, NTabs } from 'naive-ui'
import { computed, inject, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { routeToInstanceConsole, routeToNodeInstance } from '@/navigation/game-routes'
import { DESKTOP_WORKBENCH_INSTANCES_KEY } from '@/views/desktop/desktop-preferences'
import { DESKTOP_PATHS, isDesktopRouteName, isInstanceDetailRouteName } from '@/views/desktop/desktop-routes'
import { isPrimaryWorldReady } from './startupPresentation'
import { useInstanceStartup } from './composables/useInstanceStartup'
import { planInstanceDetailRequests } from './detailRequestPermissions'
import InstanceFilesCard from './components/detail/InstanceFilesCard.vue'
import InstanceMigrationCard from './components/detail/InstanceMigrationCard.vue'
import InstanceControlCard from './components/detail/InstanceControlCard.vue'
import RoomOverviewCard from './components/detail/RoomOverviewCard.vue'
import WorldOverviewCard, { type InstanceWorldState } from './components/detail/WorldOverviewCard.vue'
import { instanceSupportsDstRoom } from '@/composables/useGameInstance'
import { keyboardTabProps } from '@/utils/keyboardTab'
import type { InstanceDetailTab } from '@/navigation/game-routes'
import { availableInstanceDetailTabs, resolveInstanceDetailTab } from './instanceDetailTabs'

defineOptions({
  name: 'NodeInstanceDetail',
})

const route = useRoute()
const router = useRouter()

/** 复用统一的权限判定（它同时处理「面板关闭登录」的场景） */
const { auth: hasPermission } = useAppAuth()
/**
 * 游客身份要额外挡住"会改状态的读接口"（世界状态查询会向游戏下发 print 指令）。
 * 判定不能只看权限点——游客恰好持有 `instance.console:read`，但服务端会拒绝它。
 */
const appAccountStore = useAppAccountStore()

const instanceId = computed(() => String(route.params.instanceId ?? ''))
const desktopInstances = inject(DESKTOP_WORKBENCH_INSTANCES_KEY, null)

function findDesktopSeedInstance(id: string): InstanceItem | null {
  if (!id || !desktopInstances) {
    return null
  }
  return desktopInstances.value.find(item => item.id === id) ?? null
}

const loading = ref(false)
const clusterLoading = ref(false)
const worldOverviewLoading = ref(false)
const modListLoading = ref(false)
const onlinePlayersLoading = ref(false)
const connectInfoLoading = ref(false)
const instance = ref<InstanceItem | null>(null)
const { syncStartupPolling, stopStartupPolling } = useInstanceStartup(computed(() => instance.value ? [instance.value] : []), (id, startup) => {
  if (instance.value?.id === id) instance.value = { ...instance.value, startup }
}, () => { if (ownsCurrentPage()) void loadDetail({ silent: true }) }, { notifyFailure: false })
const cluster = ref<ClusterConfigDto | null>(null)
const worldOverview = ref<InstanceWorldOverview | null>(null)
const worldOverviewError = ref('')
const onlinePlayers = ref<ClusterOnlinePlayersDto | null>(null)
const modList = ref<ModListDto | null>(null)
const connectInfo = ref<InstanceConnectInfo | null>(null)
const worldState = ref<InstanceWorldState | null>(null)

const pageTitle = computed(() => instance.value?.name || '实例详情')
const availableTabs = computed(() => availableInstanceDetailTabs(hasPermission, Boolean(instance.value && instanceSupportsDstRoom(instance.value))))
const activeTab = computed(() => resolveInstanceDetailTab(route.query.tab, availableTabs.value))
function changeTab(tab: InstanceDetailTab) {
  void router.replace({ query: { ...route.query, tab } })
}
watch([() => route.query.tab, availableTabs, instance], () => {
  if (!instance.value || !ownsCurrentPage()) return
  if (route.query.tab === 'commands' && hasPermission('instance.console:read')) {
    void router.replace(routeToInstanceConsole(instance.value.id))
    return
  }
  if (route.query.tab !== activeTab.value) changeTab(activeTab.value)
})

/**
 * 有权限就拉，没有就不发；单项失败给 `null`（不阻塞其余区块）。
 *
 * 为什么不是"先发再说"：详情页只要求 `instance:read`，而房间/世界/玩家/Mod/控制台各有
 * 自己的读权限。无权限时发出去只会拿到 403，而 `allSettled` 会把失败吞成 `null`——
 * 卡片显示"—"，看起来像"这里没有数据"，而不是"你没有权限"。
 */
async function fetchSection<T>(allowed: boolean, request: () => Promise<{ data: T }>): Promise<T | null> {
  if (!allowed) {
    return null
  }
  try {
    const res = await request()
    return res.data
  }
  catch {
    return null
  }
}

async function loadWorldOverview(target: InstanceItem, allowed: boolean) {
  if (!allowed || !instanceSupportsDstRoom(target)) return { overview: null, error: '' }
  try {
    return { overview: (await apiWorld.overview(target.id)).data, error: '' }
  }
  catch (error) {
    return { overview: null, error: apiErrorMessage(error, '世界配置读取失败，请重试') }
  }
}

/** 运行中的实例每 30 秒静默刷新概览数据 */
const DETAIL_POLL_MS = 30_000
let pollTimer: ReturnType<typeof setInterval> | undefined

/**
 * 路由对本页开启了 keepAlive：离开详情页时组件不会卸载，定时器与 watch 都还活着。
 * 只有「本页正被激活」且「当前路由就是详情页」时才允许它自己导航，
 * 否则后台轮询会把停在别的页面上的用户强行拉回实例管理列表。
 */
let pageActive = true
const isDesktopEmbedded = computed(() => isDesktopRouteName(route.name))
const isDetailRouteActive = computed(() => isInstanceDetailRouteName(route.name))
const tunnelWorkbenchVisible = ref(false)
const activeTunnelChannel = ref<'easytier' | 'frp'>('easytier')
const tunnelShareVisible = ref(false)
const tunnelShareLoading = ref(false)
const tunnelSharePayload = ref<TunnelSharePayload | null>(null)

function handleOpenTunnelWorkbench(channel: 'easytier' | 'frp' = 'easytier') {
  if (isDesktopEmbedded.value) {
    void router.push({ path: DESKTOP_PATHS.tunnel, query: { tab: channel } })
    return
  }
  activeTunnelChannel.value = channel
  tunnelWorkbenchVisible.value = true
}

async function handleOpenTunnelShare() {
  if (!hasPermission('tunnel:manage')) {
    faToast.warning('当前账号无权查看完整房间码')
    return
  }
  tunnelShareVisible.value = true
  tunnelShareLoading.value = true
  try {
    const res = await apiTunnel.getTunnelSharePayload()
    tunnelSharePayload.value = res.data
  }
  catch {
    faToast.warning('暂未获取到联机分享参数')
    tunnelShareVisible.value = false
  }
  finally {
    tunnelShareLoading.value = false
  }
}

async function handleRotateTunnelShare() {
  if (!hasPermission('tunnel:manage')) return
  try {
    const res = await apiTunnel.rotateTunnelRoomCode()
    tunnelSharePayload.value = res.data.share
    faToast.success('房间码已刷新')
  }
  catch {
    faToast.error('刷新房间码失败')
  }
}

function ownsCurrentPage() {
  return pageActive && isDetailRouteActive.value
}

let loadSeq = 0
let connectInfoSeq = 0

async function loadConnectInfo(targetId: string, options?: { silent?: boolean }) {
  const seq = ++connectInfoSeq
  if (!options?.silent && !connectInfo.value) {
    connectInfoLoading.value = true
  }
  try {
    const data = await fetchSection(true, () => apiInstance.getInstanceConnectInfo(targetId))
    if (seq === connectInfoSeq && targetId === instanceId.value) {
      connectInfo.value = data
    }
  }
  finally {
    if (seq === connectInfoSeq) {
      connectInfoLoading.value = false
    }
  }
}

async function loadWorldStateForOverview(
  targetId: string,
  seq: number,
  target: InstanceItem,
  overview: InstanceWorldOverview | null,
  allowWorldState: boolean,
) {
  const primary = overview?.source === 'manifest' ? overview.data.worlds.find(world => world.role === 'master') : undefined
  const primaryReady = primary
    ? primary.containerStatus === 'running' && (target.startup?.worlds?.[primary.id]?.state === 'ready' || isPrimaryWorldReady(target))
    : overview?.source === 'legacy' && isPrimaryWorldReady(target)
  if (!allowWorldState || !primaryReady) {
    if (seq === loadSeq && targetId === instanceId.value) {
      worldState.value = null
    }
    return
  }
  try {
    const res = primary
      ? await apiInstance.getManagedWorldState(targetId, primary.id, true)
      : await apiInstance.getInstanceWorldState(targetId, 'master', true)
    if (seq === loadSeq && targetId === instanceId.value) {
      worldState.value = res.data
    }
  }
  catch {
    // 查询失败不阻塞详情页：保留上一次的读数，比清空更有用
  }
}

async function loadOnlinePlayersSection(targetId: string, seq: number, silent: boolean) {
  if (!silent && !onlinePlayers.value) {
    onlinePlayersLoading.value = true
  }
  try {
    const data = await fetchSection(true, () => apiCluster.getOnlinePlayers(targetId))
    if (seq === loadSeq && targetId === instanceId.value) {
      onlinePlayers.value = data
    }
  }
  finally {
    if (seq === loadSeq) {
      onlinePlayersLoading.value = false
    }
  }
}

async function loadDetail(options?: { silent?: boolean }) {
  if (!instanceId.value) {
    if (ownsCurrentPage()) {
      router.replace(routeToNodeInstance())
    }
    return
  }
  const seq = ++loadSeq
  const targetId = instanceId.value
  const silent = Boolean(options?.silent)

  if (!instance.value || instance.value.id !== targetId) {
    const seed = findDesktopSeedInstance(targetId)
    if (seed) {
      instance.value = seed
    }
  }

  if (!silent) {
    loading.value = true
  }

  const plan = planInstanceDetailRequests(hasPermission, appAccountStore.isGuestRole)
  const listPromise = apiInstance.getInstanceList()

  const startSectionRequests = (effectiveTarget: InstanceItem): Promise<unknown>[] => {
    if (!instanceSupportsDstRoom(effectiveTarget)) {
      cluster.value = null
      worldOverview.value = null
      worldOverviewError.value = ''
      onlinePlayers.value = null
      modList.value = null
      connectInfo.value = null
      worldState.value = null
      clusterLoading.value = false
      worldOverviewLoading.value = false
      modListLoading.value = false
      onlinePlayersLoading.value = false
      connectInfoLoading.value = false
      return []
    }

    const sectionTasks: Promise<unknown>[] = []

    if (plan.cluster) {
      if (!silent && !cluster.value) {
        clusterLoading.value = true
      }
      sectionTasks.push((async () => {
        try {
          const data = await fetchSection(true, () => apiCluster.getClusterConfig(targetId))
          if (seq === loadSeq && targetId === instanceId.value) {
            cluster.value = data
          }
        }
        finally {
          if (seq === loadSeq) {
            clusterLoading.value = false
          }
        }
      })())
    }
    else {
      cluster.value = null
      clusterLoading.value = false
    }

    if (plan.shardList) {
      if (!silent && !worldOverview.value) {
        worldOverviewLoading.value = true
      }
      sectionTasks.push((async () => {
        let worldData: { overview: InstanceWorldOverview | null, error: string } = { overview: null, error: '' }
        try {
          worldData = await loadWorldOverview(effectiveTarget, true)
          if (seq === loadSeq && targetId === instanceId.value) {
            worldOverview.value = worldData.overview
            worldOverviewError.value = worldData.error
          }
        }
        finally {
          if (seq === loadSeq) {
            worldOverviewLoading.value = false
          }
        }
        if (seq === loadSeq && targetId === instanceId.value) {
          const currentTarget = instance.value?.id === targetId ? instance.value : effectiveTarget
          void loadWorldStateForOverview(targetId, seq, currentTarget, worldData.overview, plan.worldState)
        }
      })())
    }
    else {
      worldOverview.value = null
      worldOverviewError.value = ''
      worldOverviewLoading.value = false
      worldState.value = null
    }

    if (plan.modList) {
      if (!silent && !modList.value) {
        modListLoading.value = true
      }
      sectionTasks.push((async () => {
        try {
          const data = await fetchSection(true, () => apiMod.getModList(targetId))
          if (seq === loadSeq && targetId === instanceId.value) {
            modList.value = data
          }
        }
        finally {
          if (seq === loadSeq) {
            modListLoading.value = false
          }
        }
      })())
    }
    else {
      modList.value = null
      modListLoading.value = false
    }

    if (plan.onlinePlayers) {
      if (effectiveTarget.status === 'running') {
        sectionTasks.push(loadOnlinePlayersSection(targetId, seq, silent))
      }
      else {
        onlinePlayers.value = null
        onlinePlayersLoading.value = false
      }
    }
    else {
      onlinePlayers.value = null
      onlinePlayersLoading.value = false
    }

    // 常规「概览」拥有 room:read 时无需等待 connect-info
    if (plan.connectInfo && !plan.cluster) {
      sectionTasks.push(loadConnectInfo(targetId, { silent }))
    }

    return sectionTasks
  }

  try {
    let sectionTasks: Promise<unknown>[] = []
    const seedTarget = instance.value?.id === targetId ? instance.value : null
    let listHandled = false

    if (seedTarget) {
      sectionTasks = startSectionRequests(seedTarget)
    }
    else {
      const listRes = await listPromise
      listHandled = true
      if (seq !== loadSeq || targetId !== instanceId.value) {
        return
      }
      const target = (listRes.data as InstanceItem[]).find(item => item.id === targetId)
      if (!target) {
        // 被缓存在别的路由上时保持静默：返回详情页后 onActivated 会重新检测，
        // 那时再提示并跳回列表页
        if (ownsCurrentPage()) {
          faToast.warning('实例不存在或已删除')
          router.replace(routeToNodeInstance())
        }
        return
      }
      instance.value = target
      sectionTasks = startSectionRequests(target)
    }

    const syncListTask = listHandled
      ? Promise.resolve()
      : (async () => {
          const listRes = await listPromise
          if (seq !== loadSeq || targetId !== instanceId.value) {
            return
          }
          const target = (listRes.data as InstanceItem[]).find(item => item.id === targetId)
          if (!target) {
            if (ownsCurrentPage()) {
              faToast.warning('实例不存在或已删除')
              router.replace(routeToNodeInstance())
            }
            return
          }
          const previousStatus = instance.value?.status
          instance.value = target
          if (instanceSupportsDstRoom(target)) {
            if (previousStatus !== 'running' && target.status === 'running' && plan.onlinePlayers) {
              void loadOnlinePlayersSection(targetId, seq, silent)
            }
            if (target.status === 'running' && worldOverview.value && worldState.value === null) {
              void loadWorldStateForOverview(targetId, seq, target, worldOverview.value, plan.worldState)
            }
          }
        })()

    await Promise.allSettled([syncListTask, ...sectionTasks])
  }
  catch {
    // 全局拦截器已提示错误原因
  }
  finally {
    if (seq === loadSeq) {
      loading.value = false
      clusterLoading.value = false
      worldOverviewLoading.value = false
      modListLoading.value = false
      onlinePlayersLoading.value = false
      connectInfoLoading.value = false
    }
  }
}

function goBack() {
  router.push(routeToNodeInstance())
}

function stopPolling() {
  stopStartupPolling()
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = undefined
  }
}

function syncPolling() {
  stopPolling()
  if (!ownsCurrentPage()) {
    return
  }
  syncStartupPolling()
  if (instance.value?.status === 'running') {
    pollTimer = setInterval(() => {
      void loadDetail({ silent: true })
    }, DETAIL_POLL_MS)
  }
}

watch(() => instance.value?.status, () => syncPolling())
watch(instanceId, (nextId) => {
  // 组件被 keepAlive 缓存：离开详情页后 watch 仍会对全局 route.params 生效，
  // 别的页面（控制台 / 世界设置 / 房间设置）同样带 :instanceId，参数一变就会
  // 触发这里的重载，进而可能把用户从那些页面顶回实例管理列表。
  // 因此只在「本页被激活且当前路由就是详情页」时才响应。
  if (!ownsCurrentPage()) {
    return
  }
  instance.value = findDesktopSeedInstance(nextId)
  cluster.value = null
  worldOverview.value = null
  worldOverviewError.value = ''
  onlinePlayers.value = null
  modList.value = null
  connectInfo.value = null
  worldState.value = null
  clusterLoading.value = false
  worldOverviewLoading.value = false
  modListLoading.value = false
  onlinePlayersLoading.value = false
  connectInfoLoading.value = false
  void loadDetail()
})

watch(
  () => {
    const seed = findDesktopSeedInstance(instanceId.value)
    return seed
      ? `${seed.id}:${seed.status}:${seed.runtimeReadyAt ?? ''}:${seed.updateCheckedAt ?? ''}:${seed.updateCheckError ?? ''}:${seed.startup?.taskId ?? ''}:${seed.startup?.status ?? ''}:${seed.startup?.phase ?? ''}:${seed.startup?.updatedAt ?? ''}`
      : ''
  },
  (nextKey, prevKey) => {
    if (!nextKey || !prevKey || nextKey === prevKey || !ownsCurrentPage()) {
      return
    }
    const seed = findDesktopSeedInstance(instanceId.value)
    if (seed) {
      instance.value = seed
      void loadDetail({ silent: true })
    }
  },
)

/**
 * 关停不能只挂在 KeepAlive 的生命周期上：`deactivated` 只在「缓存迁移」时触发，
 * 而 v-show 隐藏、整页转场卡住、KeepAlive 缓存被 prune 这三种情况都会绕过它——
 * 表现出来就是用户已经离开详情页，后台轮询还在按 30 秒一次发请求。
 * 路由变化是唯一不会漏的信号：当前路由不再是本页，立刻停掉轮询。
 */
watch(() => route.name, (name) => {
  if (!isInstanceDetailRouteName(name)) {
    pageActive = false
    stopPolling()
  }
})

let skipNextActivatedLoad = false

onMounted(() => {
  pageActive = true
  skipNextActivatedLoad = true
  void loadDetail()
})

onActivated(() => {
  pageActive = true
  if (skipNextActivatedLoad) {
    skipNextActivatedLoad = false
  }
  else {
    void loadDetail({ silent: true })
  }
  // 返回页面时实例状态往往没变化，watch(status) 不会触发，必须显式恢复轮询
  syncPolling()
})

onDeactivated(() => {
  pageActive = false
  skipNextActivatedLoad = false
  stopPolling()
})

onBeforeUnmount(() => {
  pageActive = false
  skipNextActivatedLoad = false
  stopPolling()
})
</script>

<template>
  <FaPageMain main-class="!p-3 sm:!p-5" :class="['instance-detail-page', { '!m-0': isDesktopEmbedded }]">
    <template v-if="!isDesktopEmbedded" #title>
      <div class="flex flex-wrap items-center gap-3">
        <NButton size="small" quaternary aria-label="返回实例列表" @click="goBack">
          <template #icon><FaIcon name="i-lucide:arrow-left" /></template>
          返回列表
        </NButton>
        <h1 class="min-w-0 flex-1 break-words text-lg font-semibold">{{ pageTitle }}</h1>
        <NButton size="small" secondary :loading="loading" @click="() => loadDetail()">
          <template #icon><FaIcon name="i-lucide:refresh-cw" /></template>
          刷新
        </NButton>
      </div>
    </template>
    <div v-if="loading && !instance" class="min-w-0 space-y-4 overview-skeleton" aria-busy="true">
      <span class="sr-only" role="status">正在加载实例概览</span>
      <NCard size="small" aria-hidden="true">
        <div class="mb-4 flex items-center gap-2">
          <NSkeleton text :sharp="false" class="!w-16 !h-6 rounded-full" />
          <NSkeleton text :sharp="false" class="!w-28 !h-4" />
        </div>
        <div class="grid grid-cols-3 gap-4 mb-4">
          <div class="space-y-1.5">
            <NSkeleton text :sharp="false" class="!w-16 !h-3.5" />
            <NSkeleton text :sharp="false" class="!w-20 !h-6" />
          </div>
          <div class="space-y-1.5">
            <NSkeleton text :sharp="false" class="!w-16 !h-3.5" />
            <NSkeleton text :sharp="false" class="!w-20 !h-6" />
          </div>
          <div class="space-y-1.5">
            <NSkeleton text :sharp="false" class="!w-16 !h-3.5" />
            <NSkeleton text :sharp="false" class="!w-20 !h-6" />
          </div>
        </div>
        <div class="flex flex-wrap gap-2">
          <NSkeleton text :sharp="false" class="!w-14 !h-7 rounded" />
          <NSkeleton text :sharp="false" class="!w-14 !h-7 rounded" />
          <NSkeleton text :sharp="false" class="!w-14 !h-7 rounded" />
          <NSkeleton text :sharp="false" class="!w-16 !h-7 rounded" />
        </div>
      </NCard>
      <NCard size="small" aria-hidden="true">
        <NSkeleton text :sharp="false" class="mb-4 !w-20 !h-5" />
        <div class="space-y-3">
          <NSkeleton text :sharp="false" class="!w-44 !h-6" />
          <div class="grid grid-cols-2 sm:grid-cols-5 gap-4">
            <NSkeleton v-for="idx in 5" :key="idx" text :sharp="false" class="!h-10" />
          </div>
        </div>
      </NCard>
      <NCard size="small" aria-hidden="true">
        <NSkeleton text :sharp="false" class="mb-4 !w-20 !h-5" />
        <NSkeleton text :sharp="false" class="mb-3 !w-36 !h-4" />
        <div class="rounded-lg border border-border p-3 space-y-2">
          <NSkeleton text :sharp="false" class="!w-24 !h-5" />
          <NSkeleton text :sharp="false" class="!w-full !h-4" />
          <NSkeleton text :sharp="false" class="!w-3/4 !h-4" />
        </div>
      </NCard>
    </div>
    <div v-else-if="instance" :key="instance.id" class="min-w-0 space-y-4">
      <InstanceControlCard :instance="instance" @refreshed="() => loadDetail({ silent: true })" />
      <NTabs :value="activeTab" type="line" @update:value="changeTab">
        <template v-if="isDesktopEmbedded" #suffix>
          <NButton size="small" quaternary :loading="loading" @click="() => loadDetail()">
            <template #icon><FaIcon name="i-lucide:refresh-cw" /></template>
            刷新
          </NButton>
        </template>
        <NTabPane name="overview" tab="概览" display-directive="show:lazy" :tab-props="keyboardTabProps(activeTab === 'overview')">
          <div class="min-w-0 space-y-4">
            <RoomOverviewCard
              v-if="instanceSupportsDstRoom(instance)"
              :instance="instance"
              :cluster="cluster"
              :online-players="onlinePlayers"
              :mod-list="modList"
              :connect-info="connectInfo"
              :loading="loading"
              :cluster-loading="clusterLoading"
              :mod-loading="modListLoading"
              :players-loading="onlinePlayersLoading"
              :connect-loading="connectInfoLoading"
            />
            <InstanceTunnelCard
              v-if="hasPermission('tunnel:read')"
              :instance-id="instance.id"
              :variant="isDesktopEmbedded ? 'desktop' : 'web'"
              @open-workbench="handleOpenTunnelWorkbench"
              @open-share="handleOpenTunnelShare"
            />
            <WorldOverviewCard
              v-if="instanceSupportsDstRoom(instance) && hasPermission('world:read')"
              :instance="instance"
              :overview="worldOverview"
              :error="worldOverviewError"
              :world-state="worldState"
              :loading="worldOverviewLoading"
              :expected-world-count="cluster?.shardEnabled ? 2 : 1"
              @refreshed="() => loadDetail({ silent: true })"
            />
            <CrashRecoveryCard
              v-if="instanceSupportsDstRoom(instance) && hasPermission('instance:read')"
              :instance-id="instance.id"
            />
            <dl class="text-xs text-muted-foreground"><dt class="inline">实例 ID：</dt><dd class="inline break-all font-mono">{{ instance.id }}</dd></dl>
          </div>
        </NTabPane>
        <NTabPane v-if="availableTabs.includes('files')" name="files" tab="文件管理" display-directive="show:lazy" :tab-props="keyboardTabProps(activeTab === 'files')">
          <InstanceFilesCard :instance-id="instance.id" />
        </NTabPane>
        <NTabPane v-if="availableTabs.includes('migration')" name="migration" tab="迁移" display-directive="show:lazy" :tab-props="keyboardTabProps(activeTab === 'migration')">
          <InstanceMigrationCard :instance-id="instance.id" :stopped="instance.status === 'stopped'" />
        </NTabPane>
      </NTabs>
    </div>

    <NModal
      v-model:show="tunnelWorkbenchVisible"
      preset="card"
      :title="activeTunnelChannel === 'frp' ? '内网穿透（FRP）' : '异地组网（EasyTier）'"
      style="width: 960px; max-width: 95vw;"
    >
      <FrpWorkbench v-if="activeTunnelChannel === 'frp'" variant="web" />
      <TunnelWorkbench v-else variant="web" />
    </NModal>

    <TunnelShareModal
      v-model:show="tunnelShareVisible"
      :payload="tunnelSharePayload"
      :loading="tunnelShareLoading"
      :can-manage="hasPermission('tunnel:manage')"
      :variant="isDesktopEmbedded ? 'desktop' : 'web'"
      @rotate="handleRotateTunnelShare"
    />
  </FaPageMain>
</template>

<style scoped>
.overview-skeleton :deep(.n-skeleton) {
  animation-delay: 150ms;
}

@media (prefers-reduced-motion: reduce) {
  .overview-skeleton :deep(.n-skeleton) {
    animation: none !important;
  }
}
</style>
