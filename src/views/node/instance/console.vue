<script setup lang="ts">
import { downloadBlob } from '@/utils/downloadBlob'
import ConsoleCommandCatalogDrawer from './components/ConsoleCommandCatalogDrawer.vue'
import ConsoleCommandFeed from './components/ConsoleCommandFeed.vue'
import ConsoleCommandInputBar from './components/ConsoleCommandInputBar.vue'
import ConsoleLogHistoryModal from './components/ConsoleLogHistoryModal.vue'
import ConsoleMaintenanceTab from './components/ConsoleMaintenanceTab.vue'
import ConsoleTopBar from './components/ConsoleTopBar.vue'
import { createConsoleRealtime } from './consoleRealtime'
import { createConsoleLogBuffer } from './consoleLogBuffer'
import type {
  ConsoleExecuteBody,
  InstanceConnectInfo,
  InstanceConsoleLogFilter,
  InstanceConsoleLogLine,
  InstanceItem,
} from '@/api/modules/instance'
import apiInstance from '@/api/modules/instance'
import apiPlayer, { type PlayerOnlineEntry } from '@/api/modules/player'
import { routeToNodeInstance } from '@/navigation/game-routes'
import { isConsoleRouteName, isDesktopRouteName } from '@/views/desktop/desktop-routes'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import {
  consoleLogStreamClass,
  consoleLogWorldLabel,
  filterConsoleLines,
  formatConsoleLogLineForCopy,
  isCommandEcho,
} from './consoleLogDisplay'
import {
  ALL_RUNNING_WORLDS_VALUE,
  CONSOLE_COMMANDS,
  type ConsoleCommandDef,
  type ConsoleCommandSubmitPayload,
  type ConsoleFavoriteCustom,
  type ConsoleFavoriteItem,
} from './consoleCommands'
import {
  type ConsoleCommandHistoryRecord,
  addCustomFavorite,
  clearConsoleHistory,
  loadConsoleFavorites,
  loadConsoleHistory,
  removeFavorite,
  saveConsoleFavorites,
  saveConsoleHistory,
  toggleBuiltinFavorite,
} from './consoleHistoryStorage'
import { formatDateTime } from './utils'
import { getInstanceState, resolveRuntimeReadinessView } from './instanceDisplay'
import { useInstanceStartup } from './composables/useInstanceStartup'
import { useAiAssistant } from '@/composables/useAiAssistant'
import {
  NButton,
  NRadioButton,
  NRadioGroup,
  NSelect,
  NSpace,
  NSwitch,
  NTabPane,
  NTabs,
  useDialog,
} from 'naive-ui'

defineOptions({
  name: 'NodeInstanceConsole',
})

type ConsoleTab = 'commands' | 'announce' | 'logs'

/** 当前账号的权限判定；按钮级隐藏用，后端仍是唯一的安全边界 */
const { auth: hasPermission } = useAppAuth()
const dialog = useDialog()
const aiAssistant = useAiAssistant()

function openConsoleAiDiagnose() {
  if (!instanceId.value) return
  aiAssistant.openAiDiagnose({
    instanceId: instanceId.value,
    prompt: '请结合实时日志与实例状态分析当前是否存在异常或 Mod 冲突',
    autoSubmit: true,
  })
}

const route = useRoute()
const router = useRouter()
const appAccountStore = useAppAccountStore()

const instanceId = computed(() => String(route.params.instanceId ?? ''))
const instanceName = ref('')
const instanceStatus = ref<InstanceItem['status'] | null>(null)
const consoleInstances = ref<InstanceItem[]>([])
const { syncStartupPolling, stopStartupPolling } = useInstanceStartup(consoleInstances, (id, startup) => {
  consoleInstances.value = consoleInstances.value.map(item => item.id === id ? { ...item, startup } : item)
}, () => { if (ownsCurrentPage()) void loadInstanceMeta() })
const consoleState = computed(() => consoleInstances.value[0] ? getInstanceState(consoleInstances.value[0]) : null)
const startupReadiness = computed(() => consoleInstances.value[0] ? resolveRuntimeReadinessView(consoleInstances.value[0]) : null)
const statusTagTone = computed<'success' | 'warning' | 'error' | 'default'>(() => {
  if (consoleState.value?.tone === 'warning') return 'warning'
  if (consoleState.value?.tone === 'error') return 'error'
  return running.value ? 'success' : 'default'
})
const statusLabel = computed(() => consoleState.value?.label ?? (running.value ? '进程运行中' : '未运行'))

const logs = ref<InstanceConsoleLogLine[]>([])
const connectInfo = ref<InstanceConnectInfo | null>(null)
const connectInfoLoading = ref(false)
const running = ref(false)
const activeTab = ref<ConsoleTab>(hasPermission('console:command') ? 'commands' : 'logs')

const commandInput = ref('')
const commandShard = ref<string | null>('master')
let commandTargetInitialized = false
const commandSending = ref(false)
const quickSaving = ref(false)
const activeCommandDef = ref<ConsoleCommandDef | null>(null)
const catalogOpen = ref(false)
const historyRecords = ref<ConsoleCommandHistoryRecord[]>([])
const favorites = ref<ConsoleFavoriteItem[]>(loadConsoleFavorites())

const onlinePlayers = ref<PlayerOnlineEntry[]>([])
const onlinePlayersLoading = ref(false)

const commandInputBarRef = ref<InstanceType<typeof ConsoleCommandInputBar> | null>(null)
const commandFeedRef = ref<InstanceType<typeof ConsoleCommandFeed> | null>(null)
const maintenanceTabRef = ref<InstanceType<typeof ConsoleMaintenanceTab> | null>(null)
const autoScroll = ref(true)
const logViewportRef = ref<HTMLElement | null>(null)

let connectInfoRequest: Promise<void> | null = null
let logsRefreshRequest: Promise<void> | null = null
let initializing = false

/**
 * 路由对本页开启了 keepAlive：离开控制台时组件不会卸载，在途请求与 watch 都还活着。
 * 只有「本页正被激活」且「当前路由就是控制台」时才允许它自己导航或重连，
 * 否则用户会在别的页面上被后台逻辑顶回实例管理列表。
 */
let pageActive = true
const isDesktopEmbedded = computed(() => isDesktopRouteName(route.name))
const isConsoleRouteActive = computed(() => isConsoleRouteName(route.name))

function ownsCurrentPage() {
  return pageActive && isConsoleRouteActive.value
}

const pageTitle = computed(() => instanceName.value
  ? `实例控制台 · ${instanceName.value}`
  : '实例控制台')

const logFilter = ref<InstanceConsoleLogFilter>('all')
const logWorld = ref<string | null>(null)

const displayedLogs = computed(() => filterConsoleLines(logs.value, logFilter.value, logWorld.value))

const consoleShards = computed(() => connectInfo.value?.consoleShards)

const worldNames = computed<Record<string, string>>(() =>
  Object.fromEntries((connectInfo.value?.consoleWorlds ?? []).map(world => [world.id, world.displayName])),
)

const commandWorldOptions = computed(() => connectInfo.value?.consoleWorlds?.map(world => ({
  value: world.id,
  label: `${world.displayName}${!world.enabled ? '（已停用）' : world.state === 'unknown' ? '（状态未知）' : world.state === 'stopped' ? '（未运行）' : ''}`,
  disabled: !world.enabled || world.state !== 'running',
})) ?? [
  { value: 'master', label: '地上', disabled: !consoleShards.value?.masterRunning },
  { value: 'caves', label: '洞穴', disabled: !consoleShards.value?.cavesConfigured || !consoleShards.value?.cavesRunning },
])

const runningWorldOptions = computed(() => commandWorldOptions.value.filter(world => !world.disabled))

const commandTargetOptions = computed(() => {
  if (runningWorldOptions.value.length >= 2) {
    return [
      { value: ALL_RUNNING_WORLDS_VALUE, label: `全部世界 (${runningWorldOptions.value.length})`, disabled: false },
      ...commandWorldOptions.value,
    ]
  }
  return commandWorldOptions.value
})

const commandTargetAvailable = computed(() => {
  if (!connectInfo.value) return false
  if (commandShard.value === ALL_RUNNING_WORLDS_VALUE) {
    return runningWorldOptions.value.length > 0
  }
  return commandWorldOptions.value.some(world => world.value === commandShard.value && !world.disabled)
})

const logWorldOptions = computed(() =>
  commandWorldOptions.value.map(world => ({ value: world.value, label: worldNames.value[world.value] ?? world.label })),
)

const emptyLogHint = '暂无日志，启动实例后显示'

function targetLabelForSubmit(targetMode: 'single' | 'all'): string {
  if (targetMode === 'all') {
    return `全部世界 (${runningWorldOptions.value.length})`
  }
  const id = commandShard.value ?? 'master'
  return worldNames.value[id] ?? (id === 'caves' ? '洞穴' : '地上')
}

function scrollToBottom(force = false) {
  if (!force && !autoScroll.value) {
    return
  }
  nextTick(() => {
    const el = logViewportRef.value
    if (el) {
      el.scrollTop = el.scrollHeight
    }
  })
}

const logBuffer = createConsoleLogBuffer<InstanceConsoleLogLine>((lines) => {
  logs.value = lines
  if (activeTab.value === 'logs') scrollToBottom()
})
const appendLines = logBuffer.append

async function loadInstanceMeta() {
  const res = await apiInstance.getInstanceList()
  const list = res.data as InstanceItem[]
  const target = list.find((item: InstanceItem) => item.id === instanceId.value)
  if (!target) {
    if (ownsCurrentPage()) {
      faToast.warning('实例不存在或已删除')
      router.replace(routeToNodeInstance())
    }
    return
  }
  instanceName.value = target.name
  instanceStatus.value = target.status
  consoleInstances.value = [target]
}

async function loadConnectInfo(options?: { silent?: boolean }) {
  if (!instanceId.value) return
  if (connectInfoRequest) return connectInfoRequest
  const targetInstanceId = instanceId.value
  const request = (async () => {
    if (!options?.silent) connectInfoLoading.value = true
    try {
      const res = await apiInstance.getInstanceConnectInfo(targetInstanceId)
      if (targetInstanceId !== instanceId.value) return
      connectInfo.value = res.data
      running.value = res.data.running
    }
    catch {
      if (targetInstanceId === instanceId.value) connectInfo.value = null
    }
    finally {
      if (!options?.silent) connectInfoLoading.value = false
    }
  })()
  connectInfoRequest = request
  try {
    await request
  }
  finally {
    if (connectInfoRequest === request) connectInfoRequest = null
  }
}

async function refreshOnlinePlayers() {
  if (!hasPermission('player:read') || !running.value || !instanceId.value || onlinePlayersLoading.value) {
    return
  }
  const targetId = instanceId.value
  onlinePlayersLoading.value = true
  try {
    const res = await apiPlayer.getOnlinePlayers(targetId)
    if (targetId !== instanceId.value) return
    onlinePlayers.value = res.data.players ?? []
  }
  catch {
    // 玩家查询失败不阻塞控制台正常发指令
  }
  finally {
    onlinePlayersLoading.value = false
  }
}

async function refreshLogs() {
  if (!instanceId.value) return
  if (logsRefreshRequest) return logsRefreshRequest
  const targetInstanceId = instanceId.value
  const request = (async () => {
    const lastId = logs.value.at(-1)?.id ?? 0
    const res = await apiInstance.getInstanceConsoleLogs(targetInstanceId, lastId, 'all')
    if (targetInstanceId !== instanceId.value) return
    running.value = res.data.running
    appendLines(res.data.lines)
  })()
  logsRefreshRequest = request
  try {
    await request
  }
  finally {
    if (logsRefreshRequest === request) logsRefreshRequest = null
  }
}

const realtime = createConsoleRealtime({
  api: apiInstance,
  instanceId: () => instanceId.value,
  isLoggedIn: () => appAccountStore.isLogin,
  setRunning: value => { running.value = value },
  appendLine: line => appendLines([line]),
  refreshLogs,
  refreshConnectInfo: () => loadConnectInfo({ silent: true }),
  syncStartup: () => { if (hasPermission('instance:read')) syncStartupPolling() },
})

function stopRealtimeJobs() {
  stopStartupPolling()
  logBuffer.flush()
  realtime.stop()
}

function resetInstanceRuntimeState() {
  consoleInstances.value = []
  instanceName.value = ''
  instanceStatus.value = null
  logBuffer.clear()
  connectInfo.value = null
  running.value = false
  maintenanceTabRef.value?.reset()
  commandInput.value = ''
  commandShard.value = 'master'
  commandTargetInitialized = false
  activeCommandDef.value = null
  onlinePlayers.value = []
  logWorld.value = null
  historyRecords.value = loadConsoleHistory(instanceId.value)
}

async function initInstanceConsole() {
  if (!instanceId.value) {
    if (ownsCurrentPage()) goBack()
    return
  }
  historyRecords.value = loadConsoleHistory(instanceId.value)
  favorites.value = loadConsoleFavorites()
  await loadInstanceMeta()
  if (!ownsCurrentPage()) return
  await loadConnectInfo()
  await maintenanceTabRef.value?.load()
  await refreshLogs()
  if (running.value && hasPermission('player:read')) {
    void refreshOnlinePlayers()
  }
}

async function activateConsole() {
  if (realtime.active || initializing || !instanceId.value) return
  initializing = true
  try {
    await initInstanceConsole()
    if (!ownsCurrentPage()) return
    realtime.start()
  }
  finally {
    initializing = false
  }
}

function upsertHistoryRecord(record: ConsoleCommandHistoryRecord) {
  const idx = historyRecords.value.findIndex(item => item.id === record.id)
  if (idx >= 0) {
    const next = [...historyRecords.value]
    next[idx] = record
    historyRecords.value = next
  }
  else {
    historyRecords.value = [...historyRecords.value, record].slice(-50)
  }
  if (!record.pending) {
    saveConsoleHistory(instanceId.value, historyRecords.value)
  }
}

async function handleCommandSubmit(payload: ConsoleCommandSubmitPayload, options?: { keepInput?: boolean }) {
  if (!hasPermission('console:command') || commandSending.value || !running.value) return
  const text = payload.command.trim()
  if (!text) return
  if (payload.targetMode === 'single' && !commandTargetAvailable.value) return
  if (payload.targetMode === 'all' && runningWorldOptions.value.length === 0) return

  const recordId = `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  const targetLabel = targetLabelForSubmit(payload.targetMode)
  const pendingRecord: ConsoleCommandHistoryRecord = {
    id: recordId,
    at: new Date().toISOString(),
    title: payload.title,
    command: text,
    ...(payload.commandId ? { commandId: payload.commandId } : {}),
    targetLabel,
    pending: true,
    results: [],
  }
  activeTab.value = 'commands'
  upsertHistoryRecord(pendingRecord)
  commandSending.value = true

  try {
    let requestBody: ConsoleExecuteBody
    if (payload.targetMode === 'all') {
      requestBody = {
        instanceId: instanceId.value,
        command: text,
        targetAllRunning: true,
      }
    }
    else if (connectInfo.value?.consoleWorlds) {
      requestBody = {
        instanceId: instanceId.value,
        command: text,
        worldId: commandShard.value ?? 'master',
      }
    }
    else {
      requestBody = {
        instanceId: instanceId.value,
        command: text,
        shard: commandShard.value === 'caves' ? 'caves' : 'master',
      }
    }

    const res = await apiInstance.executeInstanceConsoleCommand(requestBody)
    upsertHistoryRecord({
      ...pendingRecord,
      pending: false,
      results: res.data.results,
    })
    if (!options?.keepInput) {
      commandInput.value = ''
    }
  }
  catch (error) {
    const message = error instanceof Error ? error.message : '命令发送失败，请稍后重试'
    upsertHistoryRecord({
      ...pendingRecord,
      pending: false,
      results: [{
        worldId: payload.targetMode === 'all' ? 'all' : (commandShard.value ?? 'master'),
        worldName: targetLabel,
        status: 'error',
        output: '',
        rawError: message,
        friendlyMessage: message,
        durationMs: 0,
      }],
    })
  }
  finally {
    commandSending.value = false
  }
}

async function handleQuickSave() {
  if (!hasPermission('console:command') || !running.value || quickSaving.value) return
  const saveDef = CONSOLE_COMMANDS.find(cmd => cmd.id === 'world-save')
  if (!saveDef) return
  quickSaving.value = true
  try {
    await handleCommandSubmit(
      {
        command: saveDef.buildLua({}),
        title: saveDef.name,
        commandId: saveDef.id,
        targetMode: runningWorldOptions.value.length >= 2 ? 'all' : 'single',
      },
      { keepInput: true },
    )
  }
  finally {
    quickSaving.value = false
  }
}

function handleClearHistory() {
  dialog.warning({
    title: '清空本机执行记录',
    content: '只清空当前浏览器保存的命令执行记录，不影响游戏存档与原始日志。',
    positiveText: '清空',
    negativeText: '取消',
    onPositiveClick: () => {
      clearConsoleHistory(instanceId.value)
      historyRecords.value = []
      faToast.success('执行记录已清空')
    },
  })
}

function handleRefillFromHistory(record: ConsoleCommandHistoryRecord) {
  activeCommandDef.value = null
  commandInput.value = record.command
  commandInputBarRef.value?.focusInput()
}

function handleRerunFromHistory(record: ConsoleCommandHistoryRecord) {
  if (!hasPermission('console:command') || !running.value) return
  const targetMode = runningWorldOptions.value.length >= 2 && record.targetLabel.startsWith('全部世界')
    ? 'all'
    : 'single'
  void handleCommandSubmit(
    {
      command: record.command,
      title: record.title,
      ...(record.commandId ? { commandId: record.commandId } : {}),
      targetMode,
    },
    { keepInput: true },
  )
}

function handleFavoriteRecord(record: ConsoleCommandHistoryRecord) {
  if (record.commandId) {
    favorites.value = toggleBuiltinFavorite(favorites.value, record.commandId)
    saveConsoleFavorites(favorites.value)
    const exists = favorites.value.some(f => f.kind === 'builtin' && f.commandId === record.commandId)
    faToast.success(exists ? '已收藏到我的常用' : '已取消收藏')
    return
  }
  const existingCustom = favorites.value.find(f => f.kind === 'custom' && f.command === record.command)
  if (existingCustom) {
    favorites.value = removeFavorite(favorites.value, existingCustom.id)
    saveConsoleFavorites(favorites.value)
    faToast.success('已从我的常用移除')
    return
  }
  favorites.value = addCustomFavorite(favorites.value, {
    name: record.title,
    command: record.command,
  })
  saveConsoleFavorites(favorites.value)
  faToast.success('已收藏到我的常用')
}

function handleUseBuiltinFromCatalog(def: ConsoleCommandDef) {
  catalogOpen.value = false
  activeTab.value = 'commands'
  commandInputBarRef.value?.applyCommandDef(def)
}

function handleUseCustomFromCatalog(fav: ConsoleFavoriteCustom) {
  catalogOpen.value = false
  activeTab.value = 'commands'
  activeCommandDef.value = null
  commandInput.value = fav.command
  commandInputBarRef.value?.focusInput()
}

function handleToggleBuiltinFavorite(commandId: string) {
  favorites.value = toggleBuiltinFavorite(favorites.value, commandId)
  saveConsoleFavorites(favorites.value)
}

function handleAddCustomFavorite(payload: { name: string, command: string, description: string }) {
  favorites.value = addCustomFavorite(favorites.value, payload)
  saveConsoleFavorites(favorites.value)
}

function handleRemoveFavorite(id: string) {
  favorites.value = removeFavorite(favorites.value, id)
  saveConsoleFavorites(favorites.value)
}

function handleAutoSelectWorld(worldId: string) {
  if (commandShard.value === worldId) return
  const matched = commandWorldOptions.value.find(option => option.value === worldId && !option.disabled)
  if (matched) {
    commandShard.value = worldId
    faToast.info(`已自动切换目标世界为「${worldNames.value[worldId] ?? (worldId === 'caves' ? '洞穴' : '地上')}」`)
  }
}

async function clearLogs() {
  if (!hasPermission('console:clear')) return
  await apiInstance.clearInstanceConsoleLogs(instanceId.value)
  logBuffer.clear()
}

async function copyLogs() {
  const source = displayedLogs.value
  const text = source.map(line => formatConsoleLogLineForCopy(line, worldNames.value)).join('\n')
  if (!text) {
    faToast.warning('暂无日志可复制')
    return
  }
  const ok = await copyTextToClipboard(text)
  if (!ok) {
    faToast.error('复制失败，请手动选中日志文本复制')
    return
  }
  faToast.success('日志已复制')
}

const logHistoryVisible = ref(false)
const logHistoryLoading = ref(false)
const logHistoryAvailable = ref(false)
const logHistoryContent = ref('')
const logDownloading = ref(false)

async function openLogHistory() {
  if (!instanceId.value) return
  logHistoryVisible.value = true
  logHistoryLoading.value = true
  try {
    const { data } = await apiInstance.getInstanceConsoleLogHistory(instanceId.value)
    logHistoryAvailable.value = data.available
    logHistoryContent.value = data.content
  }
  catch {
    logHistoryAvailable.value = false
    logHistoryContent.value = ''
    faToast.error('读取历史日志失败')
  }
  finally {
    logHistoryLoading.value = false
  }
}

async function downloadLogs() {
  if (!instanceId.value || logDownloading.value) return
  logDownloading.value = true
  try {
    const { data } = await apiInstance.downloadInstanceConsoleLog(instanceId.value)
    downloadBlob(data, `${instanceName.value || instanceId.value}-console.log`)
  }
  catch {
    faToast.error('下载日志失败：实例还没启动过，或日志文件已被清理')
  }
  finally {
    logDownloading.value = false
  }
}

function goBack() {
  router.push(routeToNodeInstance())
}

watch(commandWorldOptions, (worlds) => {
  if (!connectInfo.value) return
  if (!commandTargetInitialized) {
    commandShard.value = connectInfo.value.consoleWorlds?.find(world => world.role === 'master')?.id ?? 'master'
    commandTargetInitialized = true
  }
  else if (
    commandShard.value !== ALL_RUNNING_WORLDS_VALUE
    && !worlds.some(world => world.value === commandShard.value)
  ) {
    commandShard.value = null
  }
})

watch(activeTab, (tab) => {
  if (tab === 'logs') {
    scrollToBottom()
  }
  else if (tab === 'announce') {
    void maintenanceTabRef.value?.load()
  }
  else if (tab === 'commands') {
    commandFeedRef.value?.scrollToBottom()
  }
})

watch([logFilter, logWorld], () => {
  scrollToBottom()
})

watch(running, (value) => {
  if (value) {
    void loadConnectInfo()
    if (hasPermission('player:read')) {
      void refreshOnlinePlayers()
    }
  }
})

watch(instanceId, async (nextId, prevId) => {
  if (!ownsCurrentPage() || !nextId || nextId === prevId) return
  stopRealtimeJobs()
  resetInstanceRuntimeState()
  await activateConsole()
})

watch(() => route.name, (name) => {
  if (!isConsoleRouteName(name)) deactivate()
})

function activate() {
  pageActive = true
  historyRecords.value = loadConsoleHistory(instanceId.value)
  favorites.value = loadConsoleFavorites()
  void activateConsole()
}

function deactivate() {
  pageActive = false
  stopRealtimeJobs()
}

onMounted(activate)
onActivated(activate)
onDeactivated(deactivate)
onBeforeUnmount(deactivate)
</script>

<template>
  <FaPageMain :title="isDesktopEmbedded ? '' : pageTitle" :class="{ '!m-0': isDesktopEmbedded }">
    <div class="space-y-4">
      <ConsoleTopBar
        :instance-id="instanceId"
        :running="running"
        :is-desktop-embedded="isDesktopEmbedded"
        :status-label="statusLabel"
        :status-tone="statusTagTone"
        :readiness-label="startupReadiness?.label ?? null"
        :connect-info="connectInfo"
        :connect-info-loading="connectInfoLoading"
        :quick-saving="quickSaving"
        @quick-save="handleQuickSave"
        @ai-diagnose="openConsoleAiDiagnose"
        @go-back="goBack"
      />

      <NTabs v-model:value="activeTab" type="line" animated>
        <NTabPane display-directive="show" name="commands" tab="命令交互">
          <div class="mt-3 space-y-3">
            <ConsoleCommandFeed
              ref="commandFeedRef"
              :records="historyRecords"
              :running="running"
              :favorites="favorites"
              @clear="handleClearHistory"
              @refill="handleRefillFromHistory"
              @rerun="handleRerunFromHistory"
              @favorite-record="handleFavoriteRecord"
            />
            <ConsoleCommandInputBar
              ref="commandInputBarRef"
              v-model:target-value="commandShard"
              v-model:draft-input="commandInput"
              v-model:active-command-def="activeCommandDef"
              :running="running"
              :sending="commandSending"
              :target-options="commandTargetOptions"
              :target-available="commandTargetAvailable"
              :favorites="favorites"
              :online-players="onlinePlayers"
              :online-players-loading="onlinePlayersLoading"
              :world-names="worldNames"
              @submit="handleCommandSubmit"
              @open-catalog="catalogOpen = true"
              @refresh-players="refreshOnlinePlayers"
              @auto-select-world="handleAutoSelectWorld"
            />
          </div>
        </NTabPane>

        <NTabPane display-directive="show" name="announce" tab="世界公告">
          <div class="mt-3">
            <ConsoleMaintenanceTab
              ref="maintenanceTabRef"
              :instance-id="instanceId"
              :running="running"
              @pushed="refreshLogs"
            />
          </div>
        </NTabPane>

        <NTabPane display-directive="show" name="logs" tab="原始日志">
          <div class="mt-3 mb-2 flex flex-wrap items-center gap-2">
            <span class="text-xs text-muted-foreground">显示：</span>
            <NRadioGroup v-model:value="logFilter" size="small">
              <NRadioButton value="all" label="全部" />
              <NRadioButton value="panel" label="面板消息" />
              <NRadioButton value="game" label="游戏输出" />
            </NRadioGroup>
            <NSelect
              v-model:value="logWorld"
              :options="logWorldOptions"
              clearable
              aria-label="日志世界"
              placeholder="全部世界"
              class="min-w-0 w-48 max-w-full"
            />
          </div>
          <div class="relative">
            <div
              ref="logViewportRef"
              class="font-mono dst-emoji-mono text-xs leading-5 p-3 pb-14 border rounded-lg bg-zinc-950 text-zinc-100 h-[min(52vh,560px)] overflow-y-auto"
            >
              <p v-if="displayedLogs.length === 0" class="text-zinc-500">
                {{ emptyLogHint }}
              </p>
              <div
                v-for="line in displayedLogs"
                :key="line.id"
                class="whitespace-pre-wrap break-all"
                :class="isCommandEcho(line) ? 'border-l-2 border-amber-400/70 pl-2 -ml-2' : ''"
              >
                <span class="text-zinc-500 mr-2">{{ formatDateTime(line.at) }}</span>
                <span
                  v-if="line.worldId || line.shard"
                  class="text-amber-400/90 mr-1.5"
                >[{{ consoleLogWorldLabel(line, worldNames) }}]</span>
                <span :class="consoleLogStreamClass(line)">{{ line.text }}</span>
              </div>
            </div>
            <NButton
              v-if="displayedLogs.length"
              type="primary"
              size="small"
              class="absolute bottom-3 right-3"
              @click="scrollToBottom(true)"
            >
              回到底部
            </NButton>
          </div>
          <div class="mt-3 flex flex-wrap items-center gap-2">
            <NButton v-if="hasPermission('console:clear')" size="small" @click="clearLogs">
              清空日志
            </NButton>
            <NButton size="small" @click="copyLogs">
              复制日志
            </NButton>
            <NButton size="small" :loading="logDownloading" @click="downloadLogs">
              下载日志
            </NButton>
            <NButton size="small" @click="openLogHistory">
              历史日志
            </NButton>
            <NSpace align="center" :size="8">
              <NSwitch v-model:value="autoScroll" size="small" />
              <span class="text-xs text-muted-foreground">自动滚动</span>
            </NSpace>
          </div>
        </NTabPane>
      </NTabs>

      <p class="text-xs text-muted-foreground">
        实例 ID：{{ instanceId }}
      </p>
    </div>

    <ConsoleCommandCatalogDrawer
      v-model:show="catalogOpen"
      :running="running"
      :favorites="favorites"
      @use-builtin="handleUseBuiltinFromCatalog"
      @use-custom="handleUseCustomFromCatalog"
      @toggle-builtin-favorite="handleToggleBuiltinFavorite"
      @add-custom-favorite="handleAddCustomFavorite"
      @remove-favorite="handleRemoveFavorite"
    />

    <ConsoleLogHistoryModal
      v-model:show="logHistoryVisible"
      :loading="logHistoryLoading"
      :available="logHistoryAvailable"
      :content="logHistoryContent"
    />
  </FaPageMain>
</template>
