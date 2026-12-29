<script setup lang="ts">
import { useElementSize } from '@vueuse/core'
import {
  NAlert,
  NButton,
  NButtonGroup,
  NDropdown,
  NInput,
  NModal,
  NSelect,
  NSpin,
  NTag,
  useMessage,
} from 'naive-ui'
import type { DropdownOption } from 'naive-ui'
import { computed, h, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import apiBackup from '@/api/modules/backup'
import apiCluster from '@/api/modules/cluster'
import apiDstSummary, { type DstRoomSummaryDto } from '@/api/modules/dst-summary'
import apiInstance, { type InstanceConnectInfo, type InstanceItem } from '@/api/modules/instance'
import apiSystem, { type DesktopNetworkSettings } from '@/api/modules/system'
import apiFrp from '@/api/modules/frp'
import apiTunnel from '@/api/modules/tunnel'
import { useScheduleRunNotifier } from '@/composables/useScheduleRunNotifier'
import { resolveRouterViewKey } from '@/router/view-key'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import { getDesktopBridge } from '@/utils/desktop-bridge'
import ConsoleConnectCard from '@/views/node/instance/components/ConsoleConnectCard.vue'
import {
  type ConnectCopyMode,
  extractConnectEndpoint,
  getAvailableConnectModes,
  getConnectModeMeta,
  resolveActiveConnectMode,
  resolveConnectCommand,
  resolveConnectEmptyHint,
} from '@/views/node/instance/connectCommand'
import { dstSeasonLabel } from '@/views/node/instance/instanceCommandShortcuts'
import { getCurrentStartupFailure, isPrimaryWorldReady } from '@/views/node/instance/startupPresentation'
import type { DesktopReleaseNotesState, LocalKleiSaveCandidate } from '../../../shared/contracts/desktop-ipc'
import type { InstanceTunnelInfo } from '../../../shared/contracts/tunnel'
import DesktopReleaseNotesModal from './DesktopReleaseNotesModal.vue'
import AiFloatingWidget from '@/components/ai/AiFloatingWidget.vue'
import {
  DESKTOP_WORKBENCH_INSTANCES_KEY,
  DESKTOP_WORKBENCH_REFRESH_KEY,
  persistLastActiveInstanceId,
} from './desktop-preferences'
import {
  DESKTOP_PATHS,
  type DesktopWorldTabKey,
  desktopWorldLocation,
  isDesktopWorldRouteName,
  resolveDesktopWorldTabFromRouteName,
} from './desktop-routes'

defineOptions({
  name: 'DesktopWorkbenchLayout',
})

useScheduleRunNotifier()

const route = useRoute()
const router = useRouter()
const message = useMessage()
const { auth: hasPermission } = useAppAuth()
const appAccountStore = useAppAccountStore()
const bridge = getDesktopBridge()

const instances = ref<InstanceItem[]>([])
const roomSummaryMap = ref<Record<string, DstRoomSummaryDto>>({})
const networkSettings = ref<DesktopNetworkSettings | null>(null)
const connectMap = ref<Record<string, InstanceConnectInfo>>({})
const tunnelInfoMap = ref<Record<string, InstanceTunnelInfo>>({})
const connectModeMap = ref<Record<string, ConnectCopyMode>>({})
const showConnectDetailModal = ref(false)
const connectDetailLoading = ref(false)
const tunnelEnabled = ref(false)
const tunnelRunning = ref(false)
const tunnelRole = ref<'host' | 'guest' | null>(null)
const frpEnabled = ref(false)
const frpRunning = ref(false)
const anyTunnelEnabled = computed(() => tunnelEnabled.value || frpEnabled.value)
const anyTunnelRunning = computed(() => tunnelRunning.value || frpRunning.value)
const worldStateLabel = ref('')
const loadingList = ref(true)
const lifecycleBusy = ref(false)

const showImportModal = ref(false)
const scanningSaves = ref(false)
const localSaves = ref<LocalKleiSaveCandidate[]>([])
const importTargetId = ref('')
const importingId = ref<string | null>(null)

const showTokenModal = ref(false)
const tokenInput = ref('')
const savingToken = ref(false)

const showFirewallModal = ref(false)
const firewallAllowed = ref<boolean | null>(null)
const firewallBusy = ref(false)

const showDeleteModal = ref(false)
const deleteConfirmName = ref('')
const deletingInstance = ref(false)

const releaseNotesModalOpen = ref(false)
const releaseNotesLoading = ref(false)
const releaseNotesState = ref<DesktopReleaseNotesState | null>(null)
let releaseNotesAutoChecked = false
let unsubscribeOpenReleaseNotes: (() => void) | null = null

const mainScrollRef = ref<HTMLElement | null>(null)
const { height: mainAreaHeight } = useElementSize(mainScrollRef)

const contentHeightVars = computed(() => ({
  '--g-main-content-height': `${Math.max(480, Math.round(mainAreaHeight.value || 620))}px`,
  '--g-main-container-padding-top': '0px',
  '--g-main-container-padding-bottom': '0px',
  '--g-slots-layout-bottom-height': '0px',
}))

const isWorldRoute = computed(() => isDesktopWorldRouteName(route.name))
const isGalleryRoute = computed(() => route.path === DESKTOP_PATHS.gallery)
const isLobbyRoute = computed(() => route.path === DESKTOP_PATHS.lobby)
const isTunnelRoute = computed(() => route.path === DESKTOP_PATHS.tunnel)
const isSettingsRoute = computed(() => route.path === DESKTOP_PATHS.settings)
const activeInstanceId = computed(() => (typeof route.params.instanceId === 'string' ? route.params.instanceId.trim() : ''))
const activeWorldTab = computed<DesktopWorldTabKey>(() => resolveDesktopWorldTabFromRouteName(route.name))

const activeInstance = computed(() =>
  instances.value.find(item => item.id === activeInstanceId.value) ?? null,
)

const activeRoomSummary = computed(() =>
  activeInstance.value ? roomSummaryMap.value[activeInstance.value.id] ?? null : null,
)

const lanStatusBadge = computed(() => {
  if (networkSettings.value?.lanAccessEnabled) {
    return {
      text: `局域网:${networkSettings.value.port}`,
      enabled: true,
    }
  }
  return {
    text: '仅本机',
    enabled: false,
  }
})

const worldTabs = computed(() => {
  const tabs: Array<{ key: DesktopWorldTabKey, label: string, visible: boolean }> = [
    { key: 'overview', label: '概览', visible: hasPermission('instance:read') },
    { key: 'worlds', label: '世界与地形', visible: hasPermission('world:read') },
    { key: 'room', label: '房间设置', visible: hasPermission('room:read') },
    { key: 'mods', label: '模组', visible: hasPermission('mod:read') },
    { key: 'players', label: '玩家', visible: hasPermission('player:read') },
    { key: 'console', label: '实时控制台', visible: hasPermission('instance.console:read') },
    { key: 'backups', label: '备份与定时', visible: hasPermission('backup:read') || hasPermission('schedule:read') || hasPermission('world:read') || hasPermission('world:rollback') || hasPermission('world:reset') },
  ]
  return tabs.filter(tab => tab.visible)
})

const activeStartupFailure = computed(() => activeInstance.value ? getCurrentStartupFailure(activeInstance.value) : null)

function handleStatusBadgeClick() {
  if (activeStartupFailure.value && activeWorldTab.value !== 'overview') {
    void handleSelectTab('overview')
  }
}

function getWorldStatusTone(item: InstanceItem): { label: string, dotClass: string, badgeClass: string } {
  const failure = getCurrentStartupFailure(item)
  if (failure) {
    return failure.scope === 'partial_world' || failure.tone === 'warning'
      ? {
          label: failure.badge,
          dotClass: 'bg-[#e8923a]',
          badgeClass: 'bg-[#e8923a]/18 text-[#f5b36b]',
        }
      : {
          label: failure.badge,
          dotClass: 'bg-[#ef6b6b]',
          badgeClass: 'bg-[#ef6b6b]/15 text-[#f59c9c]',
        }
  }
  if (item.status === 'running') {
    if (item.runtimeReadyAt) {
      return {
        label: '运行中',
        dotClass: 'bg-[#55c77a]',
        badgeClass: 'bg-[#47b56b]/18 text-[#82d99d]',
      }
    }
    return {
      label: '启动加载中',
      dotClass: 'bg-[#e8923a]',
      badgeClass: 'bg-[#e8923a]/18 text-[#f5b36b]',
    }
  }
  if (item.status === 'installing') {
    return {
      label: '安装中',
      dotClass: 'bg-[#e8923a]',
      badgeClass: 'bg-[#e8923a]/18 text-[#f5b36b]',
    }
  }
  if (item.status === 'error') {
    return {
      label: '异常',
      dotClass: 'bg-[#ef6b6b]',
      badgeClass: 'bg-[#ef6b6b]/15 text-[#f59c9c]',
    }
  }
  return {
    label: '已停止',
    dotClass: 'bg-[#6d645b]',
    badgeClass: 'bg-[#26211c] text-[#b2a79c]',
  }
}

function formatSidebarRightTag(item: InstanceItem): string {
  const summary = roomSummaryMap.value[item.id]
  if (item.status === 'running' && summary && summary.maxPlayers !== null) {
    return `${summary.onlinePlayerCount ?? 0} / ${summary.maxPlayers}`
  }
  return `:${item.gamePort ?? 10999}`
}

function formatSidebarSubLine(item: InstanceItem): string {
  const failure = getCurrentStartupFailure(item)
  if (failure) {
    if (failure.scope === 'partial_world') return `主世界运行中 · ${failure.badge}`
    return failure.kind === 'token_invalid' ? 'Klei 令牌被拒绝' : failure.badge
  }
  const summary = roomSummaryMap.value[item.id]
  if (summary?.enabledWorldCount && summary.enabledWorldCount > 0) {
    return `${summary.enabledWorldCount} 个启用世界 · 端口 ${item.gamePort ?? 10999}`
  }
  if (summary && summary.cavesConfigured !== null) {
    return `${summary.cavesConfigured ? '地面 + 洞穴' : '仅地面'} · 端口 ${item.gamePort ?? 10999}`
  }
  return `端口 ${item.gamePort ?? 10999}`
}

function sidebarSubLineClass(item: InstanceItem): string {
  const failure = getCurrentStartupFailure(item)
  if (!failure) return 'text-[#8D8277]'
  return failure.scope === 'partial_world' || failure.tone === 'warning'
    ? 'text-[#F5B36B]'
    : 'text-[#F59C9C]'
}

const activeHeaderMeta = computed(() => {
  const item = activeInstance.value
  if (!item) return ''
  const parts: string[] = []
  if (worldStateLabel.value) {
    parts.push(worldStateLabel.value)
  }
  const summary = activeRoomSummary.value
  if (summary?.enabledWorldCount && summary.enabledWorldCount > 0) {
    parts.push(`${summary.enabledWorldCount} 个启用世界`)
  }
  else if (summary && summary.cavesConfigured !== null) {
    parts.push(summary.cavesConfigured ? '地面 + 洞穴' : '仅地面')
  }
  if (item.status === 'running' && summary && summary.maxPlayers !== null) {
    parts.push(`玩家 ${summary.onlinePlayerCount ?? 0} / ${summary.maxPlayers}`)
  }
  else if (item.gamePort) {
    parts.push(`端口 ${item.gamePort}`)
  }
  return parts.join(' · ')
})

let worldStateSeq = 0
async function refreshActiveWorldState(target: InstanceItem | null) {
  const seq = ++worldStateSeq
  if (
    !target
    || target.status !== 'running'
    || !isPrimaryWorldReady(target)
    || !hasPermission('instance.console:read')
    || appAccountStore.isGuestRole
  ) {
    worldStateLabel.value = ''
    return
  }
  try {
    const res = await apiInstance.getInstanceWorldState(target.id, 'master', true)
    if (seq !== worldStateSeq || activeInstance.value?.id !== target.id) return
    const ws = res.data
    if (ws.available && ws.cycles !== null) {
      const season = ws.season ? ` · ${dstSeasonLabel(ws.season)}` : ''
      worldStateLabel.value = `第 ${ws.cycles + 1} 天${season}`
    }
    else {
      worldStateLabel.value = ''
    }
  }
  catch {
    if (seq === worldStateSeq) {
      worldStateLabel.value = ''
    }
  }
}

async function fetchWorkbenchData(silent = false) {
  if (!silent) {
    loadingList.value = true
  }
  try {
    const [instRes, roomRes, netRes] = await Promise.all([
      hasPermission('instance:read') ? apiInstance.getInstanceList().catch(() => null) : Promise.resolve(null),
      hasPermission('room:read') ? apiDstSummary.getRoomSummaries().catch(() => null) : Promise.resolve(null),
      hasPermission('settings:read') ? apiSystem.getDesktopNetworkSettings().catch(() => null) : Promise.resolve(null),
    ])

    if (instRes?.data) {
      instances.value = instRes.data as InstanceItem[]
    }
    if (roomRes?.data?.items) {
      const map: Record<string, DstRoomSummaryDto> = {}
      for (const entry of roomRes.data.items) {
        map[entry.instance.id] = entry.room
      }
      roomSummaryMap.value = map
    }
    if (netRes?.data) {
      networkSettings.value = netRes.data
    }

    const current = activeInstance.value
    if (hasPermission('tunnel:read')) {
      const [tunnelSettled, frpSettled] = await Promise.allSettled([
        apiTunnel.getTunnelStatus(),
        apiFrp.getFrpStatus(),
      ])
      const tunnelRes = tunnelSettled.status === 'fulfilled' ? tunnelSettled.value : null
      const frpRes = frpSettled.status === 'fulfilled' ? frpSettled.value : null
      tunnelEnabled.value = Boolean(tunnelRes?.data?.pluginEnabled)
      tunnelRunning.value = Boolean(tunnelRes?.data?.running)
      tunnelRole.value = tunnelRes?.data?.role ?? null
      frpEnabled.value = Boolean(frpRes?.data?.pluginEnabled)
      frpRunning.value = Boolean(frpRes?.data?.running)
    }
    else {
      tunnelEnabled.value = false
      tunnelRunning.value = false
      tunnelRole.value = null
      frpEnabled.value = false
      frpRunning.value = false
    }
    if (current && current.status === 'running') {
      await loadInstanceConnectContext(current.id)
      void refreshActiveWorldState(current)
    }
    else {
      worldStateLabel.value = ''
    }
  }
  finally {
    loadingList.value = false
  }
}

const DESKTOP_KEEP_ALIVE_COMPONENTS = ['NodeInstanceDetail']

provide(DESKTOP_WORKBENCH_REFRESH_KEY, () => fetchWorkbenchData(true))
provide(DESKTOP_WORKBENCH_INSTANCES_KEY, computed(() => instances.value))

let pollTimer: ReturnType<typeof setInterval> | null = null

async function loadReleaseNotes(autoOpenIfUnread: boolean) {
  if (!bridge?.getReleaseNotes) return
  releaseNotesLoading.value = true
  try {
    const next = await bridge.getReleaseNotes()
    releaseNotesState.value = next
    if (autoOpenIfUnread && next.hasUnread && !releaseNotesAutoChecked) {
      releaseNotesAutoChecked = true
      releaseNotesModalOpen.value = true
    }
  }
  catch {
    // 读取失败不阻断工作台正常使用
  }
  finally {
    releaseNotesLoading.value = false
  }
}

async function handleReleaseNotesSeen() {
  if (!releaseNotesState.value?.hasUnread || !bridge?.markReleaseNotesSeen) return
  try {
    releaseNotesState.value = await bridge.markReleaseNotesSeen(releaseNotesState.value.currentVersion)
  }
  catch {
    // 忽略标记失败
  }
}

onMounted(() => {
  void fetchWorkbenchData(false)
  void loadReleaseNotes(true)
  unsubscribeOpenReleaseNotes = bridge?.onOpenReleaseNotes?.(() => {
    releaseNotesModalOpen.value = true
    void loadReleaseNotes(false)
  }) ?? null
  pollTimer = setInterval(() => {
    void fetchWorkbenchData(true)
  }, 5000)
})

onBeforeUnmount(() => {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  unsubscribeOpenReleaseNotes?.()
  unsubscribeOpenReleaseNotes = null
})

watch(
  () => [activeInstanceId.value, activeInstance.value?.status, activeInstance.value?.runtimeReadyAt] as const,
  ([id, status]) => {
    if (id) {
      void persistLastActiveInstanceId(id)
    }
    if (id && status === 'running' && !connectMap.value[id]) {
      void loadInstanceConnectContext(id)
    }
    void refreshActiveWorldState(activeInstance.value)
  },
  { immediate: true },
)

watch(
  () => route.path,
  () => {
    mainScrollRef.value?.scrollTo({ top: 0 })
  },
)

async function handleSelectWorld(instanceId: string) {
  await persistLastActiveInstanceId(instanceId)
  const tab: DesktopWorldTabKey = isWorldRoute.value ? activeWorldTab.value : 'overview'
  await router.push(desktopWorldLocation(instanceId, tab))
}

async function handleSelectTab(tab: DesktopWorldTabKey) {
  if (!activeInstanceId.value) return
  await router.push(desktopWorldLocation(activeInstanceId.value, tab))
}

async function handlePrimaryAction() {
  const item = activeInstance.value
  if (!item || lifecycleBusy.value) return

  if (activeStartupFailure.value?.kind === 'token_invalid' && hasPermission('room:write')) {
    tokenInput.value = ''
    showTokenModal.value = true
    return
  }

  if (!hasPermission('instance:lifecycle')) {
    message.error('当前账号缺少启停权限')
    return
  }

  lifecycleBusy.value = true
  try {
    if (item.status === 'running') {
      await apiInstance.stopInstance(item.id)
      message.success(`${item.name} 正在安全保存并停服`)
    }
    else {
      await apiInstance.startInstance(item.id, { autoAllocatePorts: true })
      message.success(`${item.name} 正在启动`)
    }
    await fetchWorkbenchData(true)
  }
  finally {
    lifecycleBusy.value = false
  }
}

const activePrimaryActionLabel = computed(() => {
  const item = activeInstance.value
  if (!item) return ''
  if (item.status === 'running') return '安全停服'
  return activeStartupFailure.value && activeStartupFailure.value.kind !== 'token_invalid' ? '重试启动' : '启动世界'
})

const activeConnectInfo = computed(() =>
  activeInstance.value ? connectMap.value[activeInstance.value.id] ?? null : null,
)

const activeTunnelInfo = computed(() =>
  activeInstance.value ? tunnelInfoMap.value[activeInstance.value.id] ?? null : null,
)

const activeTunnelCommand = computed(() =>
  activeTunnelInfo.value?.tunnelRunning
    ? (activeTunnelInfo.value.directCommand || null)
    : null,
)

const activeConnectMode = computed<ConnectCopyMode>(() => {
  const item = activeInstance.value
  if (!item) return 'local'
  return resolveActiveConnectMode(
    activeConnectInfo.value,
    connectModeMap.value[item.id] ?? null,
    {
      gamePort: item.gamePort,
      tunnelCommand: activeTunnelCommand.value,
    },
  )
})

const activeConnectButtonLabel = computed(() => {
  const item = activeInstance.value
  if (!item || item.status !== 'running') return '复制直连代码'
  return `复制直连 · ${getConnectModeMeta(activeConnectMode.value).shortLabel}`
})

async function loadInstanceConnectContext(instanceId: string) {
  const [infoRes, tunnelInfoRes] = await Promise.all([
    apiInstance.getInstanceConnectInfo(instanceId).catch(() => null),
    hasPermission('tunnel:read') && tunnelEnabled.value && tunnelRunning.value
      ? apiTunnel.getTunnelInstanceInfo?.(instanceId).catch(() => null)
      : Promise.resolve(null),
  ])
  if (infoRes?.data) {
    connectMap.value = { ...connectMap.value, [instanceId]: infoRes.data }
  }
  if (tunnelInfoRes?.data) {
    tunnelInfoMap.value = { ...tunnelInfoMap.value, [instanceId]: tunnelInfoRes.data }
  }
}

const connectDropdownOptions = computed<DropdownOption[]>(() => {
  const item = activeInstance.value
  if (!item) return []
  const info = activeConnectInfo.value
  const tunnelCommand = activeTunnelCommand.value
  const selectedMode = activeConnectMode.value
  const modeOptions: DropdownOption[] = getAvailableConnectModes(tunnelCommand).map((mode) => {
    const meta = getConnectModeMeta(mode)
    const command = resolveConnectCommand(info, mode, {
      gamePort: item.gamePort,
      tunnelCommand,
    })
    const endpoint = extractConnectEndpoint(command)
    const isSelected = mode === selectedMode
    return {
      key: mode,
      disabled: !command,
      label: () => h(
        'div',
        { class: 'flex min-w-[216px] items-center justify-between gap-4 py-0.5' },
        [
          h('span', { class: 'inline-flex items-center gap-1.5 whitespace-nowrap' }, [
            h(
              'span',
              {
                class: isSelected
                  ? 'inline-block w-3 text-center font-semibold text-[#F5B36B]'
                  : 'inline-block w-3 text-center opacity-0',
              },
              '✓',
            ),
            h('span', { class: isSelected ? 'font-medium text-[#FAF4EE]' : undefined }, meta.title),
          ]),
          h(
            'span',
            { class: 'max-w-[148px] truncate font-mono text-[11px] opacity-65' },
            endpoint || resolveConnectEmptyHint(info, mode),
          ),
        ],
      ),
    }
  })

  return [
    ...modeOptions,
    { key: 'connect-divider', type: 'divider' },
    { key: 'detail', label: '查看连接详情…' },
  ]
})

async function handleCopyConnectCode(targetMode?: ConnectCopyMode) {
  const item = activeInstance.value
  if (!item) return
  if (!connectMap.value[item.id]) {
    await loadInstanceConnectContext(item.id)
  }
  const info = connectMap.value[item.id] ?? null
  const tunnelCommand = activeTunnelCommand.value
  const mode = targetMode ?? resolveActiveConnectMode(
    info,
    connectModeMap.value[item.id] ?? null,
    {
      gamePort: item.gamePort,
      tunnelCommand,
    },
  )
  if (targetMode) {
    connectModeMap.value = { ...connectModeMap.value, [item.id]: mode }
  }
  const text = resolveConnectCommand(info, mode, {
    gamePort: item.gamePort,
    tunnelCommand,
  })
  if (!text) {
    message.warning('世界启动就绪后可复制直连代码')
    return
  }
  if (await copyTextToClipboard(text)) {
    message.success(`已复制${getConnectModeMeta(mode).copyLabel}命令`)
  }
}

async function handleConnectDropdownSelect(key: string) {
  const item = activeInstance.value
  if (!item) return
  if (key === 'detail') {
    showConnectDetailModal.value = true
    connectDetailLoading.value = true
    try {
      await loadInstanceConnectContext(item.id)
    }
    finally {
      connectDetailLoading.value = false
    }
    return
  }
  if (key === 'local' || key === 'lan' || key === 'public' || key === 'tunnel') {
    await handleCopyConnectCode(key)
  }
}

async function handleOpenInstallDir() {
  const item = activeInstance.value
  if (!bridge || !item?.installPath) return
  try {
    await bridge.openPathInExplorer(item.installPath)
  }
  catch (err) {
    message.error(err instanceof Error ? err.message : '打开目录失败')
  }
}

const moreDropdownOptions = computed<DropdownOption[]>(() => {
  const item = activeInstance.value
  const opts: DropdownOption[] = []
  if (item && hasPermission('instance.migration:read')) {
    opts.push({ label: '导出云端迁移包', key: 'migration' })
  }
  if (bridge) {
    opts.push({ label: '防火墙放行检测', key: 'firewall' })
  }
  if (item && hasPermission('instance:update')) {
    opts.push({ label: '更新服务端', key: 'update', disabled: item.status === 'running' || item.status === 'installing' })
  }
  if (item && hasPermission('instance:delete')) {
    if (opts.length > 0) {
      opts.push({ key: 'divider', type: 'divider' })
    }
    opts.push({
      label: '删除世界',
      key: 'delete',
      disabled: item.status === 'installing' || item.status === 'pending_install',
    })
  }
  return opts
})

async function handleMoreSelect(key: string) {
  const item = activeInstance.value
  if (!item) return
  if (key === 'migration') {
    await router.push(desktopWorldLocation(item.id, 'overview', { tab: 'migration' }))
    return
  }
  if (key === 'firewall') {
    showFirewallModal.value = true
    firewallAllowed.value = null
    if (bridge) {
      const paths = instances.value.map(i => i.installPath).filter((p): p is string => Boolean(p))
      const status = await bridge.checkFirewallStatus(paths)
      firewallAllowed.value = status.allowed
    }
    return
  }
  if (key === 'update') {
    if (!hasPermission('instance:update')) return
    await apiInstance.updateInstance(item.id)
    message.success('已开始更新服务端，可在「概览 → 安装日志」查看进度')
    await fetchWorkbenchData(true)
    return
  }
  if (key === 'delete') {
    deleteConfirmName.value = ''
    showDeleteModal.value = true
  }
}

async function openImportLocalModal() {
  importTargetId.value = activeInstanceId.value || instances.value[0]?.id || ''
  showImportModal.value = true
  if (bridge) {
    scanningSaves.value = true
    try {
      localSaves.value = await bridge.scanLocalKleiSaves()
    }
    finally {
      scanningSaves.value = false
    }
  }
}

async function handleImportSave(candidate: LocalKleiSaveCandidate) {
  if (importingId.value) {
    return
  }
  if (!hasPermission('backup:import')) {
    message.error('缺少导入权限')
    return
  }
  if (!importTargetId.value) {
    message.warning('请先创建并选择一个目标世界')
    return
  }
  importingId.value = candidate.id
  try {
    await apiBackup.importLocalSaveDirectory({
      instanceId: importTargetId.value,
      sourceClusterPath: candidate.clusterPath,
      sourceLabel: candidate.sourceLabel,
    })
    message.success('本机存档已导入')
    showImportModal.value = false
    await fetchWorkbenchData(true)
    await router.push(desktopWorldLocation(importTargetId.value, 'overview'))
  }
  finally {
    importingId.value = null
  }
}

async function handleSaveFixedToken() {
  if (!hasPermission('room:write') || !activeInstance.value) return
  const trimmed = tokenInput.value.trim()
  if (!trimmed) {
    message.warning('请输入新的 Klei 令牌')
    return
  }
  savingToken.value = true
  try {
    const id = activeInstance.value.id
    const cfg = (await apiCluster.getClusterConfig(id)).data
    await apiCluster.saveClusterConfig({
      instanceId: id,
      networkMode: cfg.networkMode,
      clusterName: cfg.clusterName,
      clusterDescription: cfg.clusterDescription,
      clusterPassword: cfg.clusterPassword,
      gameMode: cfg.gameMode,
      maxPlayers: cfg.maxPlayers,
      pvp: cfg.pvp,
      pauseWhenEmpty: cfg.pauseWhenEmpty,
      voteEnabled: cfg.voteEnabled,
      clusterIntention: cfg.clusterIntention,
      clusterLanguage: cfg.clusterLanguage,
      tickRate: cfg.tickRate,
      whitelistSlots: cfg.whitelistSlots,
      maxSnapshots: cfg.maxSnapshots,
      shardEnabled: cfg.shardEnabled,
      bindIp: cfg.bindIp,
      masterIp: cfg.masterIp,
      masterPort: cfg.masterPort,
      clusterKey: cfg.clusterKey,
      steamGroupOnly: cfg.steamGroupOnly,
      steamGroupId: cfg.steamGroupId || '0',
      steamGroupAdmins: cfg.steamGroupAdmins,
      clusterToken: trimmed,
      restart: false,
    })
    message.success('令牌已更新')
    showTokenModal.value = false
    await fetchWorkbenchData(true)
  }
  finally {
    savingToken.value = false
  }
}

async function handleFixFirewall() {
  if (!bridge) return
  firewallBusy.value = true
  try {
    const paths = instances.value.map(i => i.installPath).filter((p): p is string => Boolean(p))
    const res = await bridge.configureFirewallWithUac(paths)
    if (res.ok) {
      firewallAllowed.value = true
      message.success('Windows 防火墙规则已放行')
    }
    else if (res.error) {
      message.warning(res.error)
    }
  }
  finally {
    firewallBusy.value = false
  }
}

async function handleConfirmDeleteInstance() {
  const target = activeInstance.value
  if (!target || !hasPermission('instance:delete') || deletingInstance.value) return
  if (deleteConfirmName.value.trim() !== target.name) {
    message.warning('请完整输入世界名称以确认删除')
    return
  }
  deletingInstance.value = true
  try {
    await apiInstance.deleteInstance(target.id)
    showDeleteModal.value = false
    message.success(`已删除世界「${target.name}」`)
    const remaining = instances.value.filter(i => i.id !== target.id)
    instances.value = remaining
    if (remaining.length > 0) {
      const fallback = remaining[0]!
      await persistLastActiveInstanceId(fallback.id)
      await router.replace(desktopWorldLocation(fallback.id, 'overview'))
    }
    else {
      await persistLastActiveInstanceId(null)
      await router.replace(DESKTOP_PATHS.setup)
    }
    await fetchWorkbenchData(true)
  }
  finally {
    deletingInstance.value = false
  }
}
</script>

<template>
  <div class="desktop-workbench flex h-full w-full overflow-hidden bg-[#141210] text-[#F3EDE6]">
    <!-- 唯一左侧栏（224px）：我的世界列表 + 底部快捷入口 -->
    <aside class="flex w-56 shrink-0 flex-col justify-between gap-3 border-r border-[#29231D] bg-[#181512] p-2.5">
      <div class="flex min-h-0 flex-1 flex-col gap-2.5">
        <div class="flex items-center justify-between px-1">
          <span class="text-xs font-medium text-[#9E9388]">
            我的世界 ({{ instances.length }})
          </span>
          <div class="flex items-center gap-1">
            <button
              v-if="hasPermission('backup:import') && instances.length > 0"
              type="button"
              class="cursor-pointer rounded px-1.5 py-0.5 text-xs text-[#D6CBC0] transition-colors hover:bg-[#29231D]"
              @click="openImportLocalModal"
            >
              导入
            </button>
            <button
              v-if="hasPermission('instance:create')"
              type="button"
              class="cursor-pointer rounded bg-[#E8923A] px-2 py-0.5 text-xs font-semibold text-[#1A120A] transition-colors hover:bg-[#F3A14C]"
              @click="router.push(DESKTOP_PATHS.setup)"
            >
              + 新建
            </button>
          </div>
        </div>

        <div class="bsp-scroll min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-0.5">
          <div v-if="loadingList && instances.length === 0" class="flex justify-center py-6">
            <NSpin size="small" />
          </div>
          <div v-else-if="instances.length === 0" class="rounded-lg border border-dashed border-[#2E2822] px-2.5 py-4 text-center text-xs text-[#8D8277]">
            尚未创建任何世界
          </div>
          <button
            v-for="item in instances"
            :key="item.id"
            type="button"
            class="w-full cursor-pointer rounded-lg border px-2.5 py-2 text-left transition-colors"
            :class="isWorldRoute && item.id === activeInstanceId
              ? 'border-[#E8923A]/60 bg-[#E8923A]/15'
              : 'border-transparent hover:bg-[#231E1A]'"
            @click="handleSelectWorld(item.id)"
          >
            <div class="flex items-center justify-between gap-2">
              <div class="flex min-w-0 items-center gap-2">
                <span class="h-2 w-2 shrink-0 rounded-full" :class="getWorldStatusTone(item).dotClass" />
                <span
                  class="truncate text-xs font-medium dst-emoji-text"
                  :class="isWorldRoute && item.id === activeInstanceId ? 'text-[#F8D0A3]' : 'text-[#E5DCD2]'"
                >
                  {{ item.name }}
                </span>
              </div>
              <span class="shrink-0 text-[11px] text-[#8D8277]">
                {{ formatSidebarRightTag(item) }}
              </span>
            </div>
            <div
              class="mt-1 truncate pl-4 text-[11px]"
              :class="sidebarSubLineClass(item)"
            >
              {{ formatSidebarSubLine(item) }}
            </div>
          </button>
        </div>
      </div>

      <div class="space-y-1 border-t border-[#29231D] pt-2.5">
        <button
          type="button"
          class="flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-2 text-xs transition-colors"
          :class="isGalleryRoute ? 'bg-[#E8923A]/16 text-[#F8D0A3]' : 'text-[#C7BDB2] hover:bg-[#241F1B]'"
          @click="router.push(DESKTOP_PATHS.gallery)"
        >
          <span>全部世界总览</span>
          <span class="text-[#7C7268]">{{ instances.length }}</span>
        </button>
        <button
          v-if="hasPermission('lobby:read')"
          type="button"
          class="flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-2 text-xs transition-colors"
          :class="isLobbyRoute ? 'bg-[#E8923A]/16 text-[#F8D0A3]' : 'text-[#C7BDB2] hover:bg-[#241F1B]'"
          @click="router.push(DESKTOP_PATHS.lobby)"
        >
          <span>联机大厅</span>
          <span class="text-[11px] text-[#7C7268]">Klei</span>
        </button>
        <button
          v-if="hasPermission('tunnel:read') && anyTunnelEnabled"
          type="button"
          class="flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-2 text-xs transition-colors"
          :class="isTunnelRoute ? 'bg-[#E8923A]/16 text-[#F8D0A3]' : 'text-[#C7BDB2] hover:bg-[#241F1B]'"
          @click="router.push({ path: DESKTOP_PATHS.tunnel, query: { tab: !tunnelEnabled && frpEnabled ? 'frp' : 'easytier' } })"
        >
          <span>联机开黑</span>
          <span
            class="h-2 w-2 rounded-full"
            :class="anyTunnelRunning ? 'bg-[#55C77A]' : 'bg-[#6D645B]'"
          />
        </button>
        <button
          type="button"
          class="flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-2 text-xs transition-colors"
          :class="isSettingsRoute ? 'bg-[#E8923A]/16 text-[#F8D0A3]' : 'text-[#C7BDB2] hover:bg-[#241F1B]'"
          @click="router.push(DESKTOP_PATHS.settings)"
        >
          <span>桌面设置</span>
          <span
            class="rounded px-1.5 py-0.5 text-[11px]"
            :class="lanStatusBadge.enabled ? 'bg-[#E8923A]/20 text-[#F5B36B]' : 'bg-[#27211C] text-[#9E9388]'"
          >
            {{ lanStatusBadge.text }}
          </span>
        </button>
      </div>
    </aside>

    <!-- 右侧主区：控制条 + 7 Tab + 主内容区 + Teleport 固定栏宿主 -->
    <main
      class="flex min-w-0 flex-1 flex-col overflow-hidden"
      style="background: radial-gradient(circle at 80% 0%, rgba(232, 146, 58, 0.06) 0%, #141210 55%);"
    >
      <header v-if="isWorldRoute && activeInstance" class="shrink-0 border-b border-[#29231D] px-5 pt-3.5">
        <div class="flex flex-wrap items-center justify-between gap-3 pb-3">
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-2.5">
              <h2 class="m-0 max-w-md truncate text-lg font-semibold text-[#FAF4EE] dst-emoji-text">
                {{ activeInstance.name }}
              </h2>
              <button
                v-if="activeStartupFailure && activeWorldTab !== 'overview'"
                type="button"
                class="inline-flex cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs transition-opacity hover:opacity-85"
                :class="getWorldStatusTone(activeInstance).badgeClass"
                title="点击查看概览详情"
                @click="handleStatusBadgeClick"
              >
                <span class="h-1.5 w-1.5 rounded-full" :class="getWorldStatusTone(activeInstance).dotClass" />
                {{ getWorldStatusTone(activeInstance).label }}
              </button>
              <span
                v-else
                class="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs"
                :class="getWorldStatusTone(activeInstance).badgeClass"
              >
                <span class="h-1.5 w-1.5 rounded-full" :class="getWorldStatusTone(activeInstance).dotClass" />
                {{ getWorldStatusTone(activeInstance).label }}
              </span>
              <span v-if="activeHeaderMeta" class="text-xs text-[#A99E93]">
                {{ activeHeaderMeta }}
              </span>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <NButton
              v-if="activeStartupFailure?.kind === 'token_invalid' && hasPermission('room:write')"
              size="small"
              type="primary"
              @click="handlePrimaryAction"
            >
              更新 Klei 令牌
            </NButton>
            <NButton
              v-else-if="hasPermission('instance:lifecycle')"
              size="small"
              :type="activeInstance.status === 'running' ? 'warning' : 'primary'"
              :secondary="activeInstance.status === 'running'"
              :loading="lifecycleBusy"
              :disabled="activeInstance.status === 'installing' || activeInstance.status === 'pending_install'"
              @click="handlePrimaryAction"
            >
              {{ activePrimaryActionLabel }}
            </NButton>

            <NButton
              v-if="activeStartupFailure?.scope === 'instance' && activeStartupFailure.kind !== 'token_invalid' && hasPermission('instance.console:read')"
              size="small"
              @click="handleSelectTab('console')"
            >
              查看控制台
            </NButton>
            <NButton
              v-if="tunnelEnabled && tunnelRunning && tunnelRole === 'host' && hasPermission('tunnel:read')"
              size="small"
              type="primary"
              secondary
              @click="router.push(DESKTOP_PATHS.tunnel)"
            >
              邀请好友
            </NButton>
            <NButtonGroup size="small" class="shrink-0">
              <NButton
                class="whitespace-nowrap"
                :disabled="activeInstance.status !== 'running'"
                @click="handleCopyConnectCode()"
              >
                {{ activeConnectButtonLabel }}
              </NButton>
              <NDropdown
                trigger="click"
                placement="bottom-end"
                :disabled="activeInstance.status !== 'running'"
                :options="connectDropdownOptions"
                @select="k => handleConnectDropdownSelect(String(k))"
              >
                <NButton
                  class="!px-1.5"
                  :disabled="activeInstance.status !== 'running'"
                  aria-label="切换直连命令类型"
                >
                  <FaIcon name="i-lucide:chevron-down" class="size-3.5" />
                </NButton>
              </NDropdown>
            </NButtonGroup>
            <NButton v-if="bridge && activeInstance.installPath" size="small" @click="handleOpenInstallDir">
              打开目录
            </NButton>
            <NDropdown v-if="moreDropdownOptions.length > 0" trigger="click" :options="moreDropdownOptions" @select="k => handleMoreSelect(String(k))">
              <NButton size="small" aria-label="更多世界操作">
                ⋯
              </NButton>
            </NDropdown>
          </div>
        </div>

        <nav class="-mb-px flex items-center gap-1 overflow-x-auto whitespace-nowrap" aria-label="世界工作台页签">
          <button
            v-for="tab in worldTabs"
            :key="tab.key"
            type="button"
            class="cursor-pointer border-b-2 px-3.5 py-2 text-xs font-medium transition-colors"
            :class="activeWorldTab === tab.key
              ? 'border-[#E8923A] text-[#F5B36B]'
              : 'border-transparent text-[#9E9388] hover:text-[#E5DCD2]'"
            @click="handleSelectTab(tab.key)"
          >
            {{ tab.label }}
          </button>
        </nav>
      </header>

      <div id="fixed-content-before-area" class="shrink-0 empty:hidden border-b border-[#29231D]" />

      <div
        ref="mainScrollRef"
        class="desktop-workbench-content bsp-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-3 md:p-4"
        :style="contentHeightVars"
      >
        <RouterView v-slot="{ Component, route: childRoute }">
          <KeepAlive :include="DESKTOP_KEEP_ALIVE_COMPONENTS" :max="6">
            <Component :is="Component" :key="resolveRouterViewKey(childRoute)" />
          </KeepAlive>
        </RouterView>
      </div>

      <div id="fixed-content-after-area" class="shrink-0 empty:hidden border-t border-[#29231D] bg-[#181512]" />
    </main>

    <!-- 导入本机客户端存档弹窗 -->
    <NModal
      v-model:show="showImportModal"
      preset="card"
      title="导入本机客户端存档"
      style="width: 540px; max-width: 94vw;"
      :mask-closable="!importingId"
      :closable="!importingId"
      :close-on-esc="!importingId"
    >
      <div class="flex flex-col gap-5">
        <div v-if="instances.length > 0" class="flex flex-col gap-1.5">
          <span class="text-xs text-[#A99E93]">目标世界</span>
          <NSelect
            v-model:value="importTargetId"
            :disabled="Boolean(importingId)"
            :options="instances.map(i => ({ label: i.name, value: i.id }))"
          />
          <span class="text-xs text-[#7D7268]">导入会覆盖该世界存档，覆盖前自动备份</span>
        </div>
        <div class="flex flex-col gap-2">
          <span class="text-xs text-[#A99E93]">
            本机存档<template v-if="!scanningSaves && localSaves.length > 0"> · {{ localSaves.length }}</template>
          </span>
          <div v-if="scanningSaves" class="flex justify-center py-8">
            <NSpin size="small" />
          </div>
          <div v-else-if="localSaves.length === 0" class="rounded border border-dashed border-[#322B24] py-6 text-center text-xs text-[#8C8075]">
            未在文档或 OneDrive 目录检测到 Klei 存档
          </div>
          <div v-else class="max-h-80 space-y-2 overflow-y-auto">
            <div
              v-for="save in localSaves"
              :key="save.id"
              class="flex items-center justify-between gap-4 rounded border border-[#2E2721] bg-[#1A1613] px-3.5 py-3 transition-colors hover:border-[#4A3F35]"
            >
              <div class="min-w-0 space-y-1">
                <div class="truncate text-sm font-medium text-[#E8DED3] dst-emoji-text">
                  {{ save.clusterName || save.clusterDirName }}
                </div>
                <div class="truncate text-xs text-[#8C8075]">
                  {{ save.hasCaves ? '地面+洞穴' : '仅地面' }} · {{ save.modCount }} Mod · {{ save.sourceLabel }}
                </div>
              </div>
              <NButton
                v-if="hasPermission('backup:import')"
                size="small"
                type="primary"
                :loading="importingId === save.id"
                :disabled="Boolean(importingId)"
                @click="handleImportSave(save)"
              >
                导入
              </NButton>
            </div>
          </div>
        </div>
      </div>
    </NModal>

    <!-- 更新 Klei 服务器令牌弹窗 -->
    <NModal v-model:show="showTokenModal" preset="card" title="更新 Klei 服务器令牌" style="width: 440px; max-width: 94vw;">
      <div class="space-y-3">
        <NInput
          v-model:value="tokenInput"
          type="password"
          show-password-on="click"
          placeholder="粘贴新的 pds-g^KU_... 令牌"
        />
        <div class="flex justify-end gap-2">
          <NButton @click="showTokenModal = false">
            取消
          </NButton>
          <NButton v-if="hasPermission('room:write')" type="primary" :loading="savingToken" @click="handleSaveFixedToken">
            保存令牌
          </NButton>
        </div>
      </div>
    </NModal>

    <!-- 防火墙放行检测弹窗 -->
    <NModal v-model:show="showFirewallModal" preset="card" title="Windows 防火墙联机放行" style="width: 460px; max-width: 94vw;">
      <div class="space-y-3 text-sm text-[#D6CBC0]">
        <div>公开大厅或局域网联机需确保 Windows 防火墙已放行饥荒服务端入站流量。</div>
        <div class="flex items-center justify-between rounded border border-[#322B24] bg-[#161311] p-3">
          <span>防火墙入站规则</span>
          <NTag v-if="firewallAllowed === true" type="success" size="small">
            已放行
          </NTag>
          <NButton v-else size="small" type="primary" :loading="firewallBusy" @click="handleFixFirewall">
            一键授权放行
          </NButton>
        </div>
      </div>
    </NModal>

    <!-- 连接与加入详情弹窗 -->
    <NModal
      v-model:show="showConnectDetailModal"
      preset="card"
      title="连接与加入详情"
      style="width: 560px; max-width: 94vw;"
    >
      <ConsoleConnectCard
        :connect-info="activeConnectInfo"
        :loading="connectDetailLoading"
        :tunnel-command="activeTunnelCommand"
        :tunnel-virtual-ip="activeTunnelInfo?.virtualIp ?? null"
      />
    </NModal>

    <!-- 删除世界二次确认弹窗 -->
    <NModal v-model:show="showDeleteModal" preset="card" title="删除世界" style="width: 440px; max-width: 94vw;">
      <div v-if="activeInstance" class="space-y-3 text-sm">
        <NAlert type="error" :bordered="false" class="dst-emoji-text">
          将永久删除「{{ activeInstance.name }}」及其世界存档与服务端文件，此操作不可恢复。
        </NAlert>
        <div>
          <div class="mb-1 text-xs text-muted-foreground dst-emoji-text">
            请输入世界名称「{{ activeInstance.name }}」以确认删除：
          </div>
          <NInput v-model:value="deleteConfirmName" class="dst-emoji-input" :placeholder="activeInstance.name" />
        </div>
        <div class="flex justify-end gap-2">
          <NButton @click="showDeleteModal = false">
            取消
          </NButton>
          <NButton
            v-if="hasPermission('instance:delete')"
            type="error"
            :loading="deletingInstance"
            :disabled="deleteConfirmName.trim() !== activeInstance.name"
            @click="handleConfirmDeleteInstance"
          >
            确认删除
          </NButton>
        </div>
      </div>
    </NModal>

    <DesktopReleaseNotesModal
      v-model:show="releaseNotesModalOpen"
      :state="releaseNotesState"
      :loading="releaseNotesLoading"
      @seen="handleReleaseNotesSeen"
    />

    <AiFloatingWidget variant="desktop" />
  </div>
</template>

<style scoped>
.desktop-workbench-content {
  scrollbar-gutter: stable;
}

.bsp-scroll::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}

.bsp-scroll::-webkit-scrollbar-thumb {
  background: #362f28;
  border-radius: 999px;
}
</style>
