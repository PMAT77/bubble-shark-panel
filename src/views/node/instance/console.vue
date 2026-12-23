<script setup lang="ts">
import { downloadBlob } from '@/utils/downloadBlob'
import DstEmojiPicker from '@/components/DstEmojiPicker.vue'
import WorldMaintenancePanel from '@/components/WorldMaintenancePanel.vue'
import type { DstEmojiItem } from '@/constants/dstEmoji'
import { createDstEmojiInserter } from '@/utils/dstEmojiInsert'
import ConsoleConnectCard from './components/ConsoleConnectCard.vue'
import ConsoleLogHistoryModal from './components/ConsoleLogHistoryModal.vue'
import ConsoleMaintenanceTab from './components/ConsoleMaintenanceTab.vue'
import { createConsoleRealtime } from './consoleRealtime'
import { createConsoleLogBuffer } from './consoleLogBuffer'
import type { InstanceConnectInfo, InstanceConsoleLogFilter, InstanceConsoleLogLine, InstanceItem } from '@/api/modules/instance'
import apiInstance from '@/api/modules/instance'
import { routeToNodeInstance } from '@/navigation/game-routes'
import { isConsoleRouteName, isDesktopRouteName } from '@/views/desktop/desktop-routes'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import { consoleLogStreamClass, consoleLogWorldLabel, filterConsoleLines, formatConsoleLogLineForCopy, isCommandEcho } from './consoleLogDisplay'
import { formatDateTime } from './utils'
import { getInstanceState, resolveRuntimeReadinessView } from './instanceDisplay'
import { useInstanceStartup } from './composables/useInstanceStartup'
import { useAiAssistant } from '@/composables/useAiAssistant'
import {
  NButton,
  NInput,
  NRadioButton,
  NRadioGroup,
  NSelect,
  NSpace,
  NSwitch,
  NTabPane,
  NTabs,
  NTag,
} from 'naive-ui'

defineOptions({
  name: 'NodeInstanceConsole',
})

type ConsoleTab = 'console' | 'maintenance'

/** 当前账号的权限判定；按钮级隐藏用，后端仍是唯一的安全边界 */
const { auth: hasPermission } = useAppAuth()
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
const logs = ref<InstanceConsoleLogLine[]>([])
const connectInfo = ref<InstanceConnectInfo | null>(null)
const connectInfoLoading = ref(false)
const running = ref(false)
const activeTab = ref<ConsoleTab>('console')
const commandInput = ref('')
const commandInputRef = ref<InstanceType<typeof NInput> | null>(null)
const commandInputEmoji = createDstEmojiInserter({
  getValue: () => commandInput.value,
  setValue: (next) => {
    commandInput.value = next
  },
  getInputRef: () => commandInputRef.value,
})
function handleInsertConsoleCommandEmoji(emoji: DstEmojiItem) {
  commandInputEmoji.insert(emoji.char)
}
const commandShard = ref<string | null>('master')
let commandTargetInitialized = false
const commandSending = ref(false)
const maintenanceBusy = ref(false)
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

/**
 * 日志流推的是全量行（面板消息 + 游戏输出），这里的过滤只作用于展示与复制。
 * 命令回显与它的执行结果因此落在同一视图内，不再需要来回切换页签。
 */
const logFilter = ref<InstanceConsoleLogFilter>('all')
const logWorld = ref<string | null>(null)

const displayedLogs = computed(() => filterConsoleLines(logs.value, logFilter.value, logWorld.value))

const consoleShards = computed(() => connectInfo.value?.consoleShards)

const worldNames = computed(() => Object.fromEntries((connectInfo.value?.consoleWorlds ?? []).map(world => [world.id, world.displayName])))
const commandWorldOptions = computed(() => connectInfo.value?.consoleWorlds?.map(world => ({
  value: world.id, label: `${world.displayName}${!world.enabled ? '（已停用）' : world.state === 'unknown' ? '（状态未知）' : world.state === 'stopped' ? '（未运行）' : ''}`,
  disabled: !world.enabled || world.state !== 'running',
})) ?? [
  { value: 'master', label: '地上', disabled: !consoleShards.value?.masterRunning },
  { value: 'caves', label: '洞穴', disabled: !consoleShards.value?.cavesConfigured || !consoleShards.value?.cavesRunning },
])
const commandTargetAvailable = computed(() => !!connectInfo.value && commandWorldOptions.value.some(world => world.value === commandShard.value && !world.disabled))
const logWorldOptions = computed(() => commandWorldOptions.value.map(world => ({ value: world.value, label: worldNames.value[world.value] ?? world.label })))

const emptyLogHint = '暂无日志，启动实例后显示'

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
  if (activeTab.value === 'console') scrollToBottom()
})
const appendLines = logBuffer.append

async function loadInstanceMeta() {
  const res = await apiInstance.getInstanceList()
  const list = res.data as InstanceItem[]
  const target = list.find((item: InstanceItem) => item.id === instanceId.value)
  if (!target) {
    // 被缓存在别的路由上时保持静默：返回控制台后 onActivated 会重新检测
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
  if (!instanceId.value) {
    return
  }
  if (connectInfoRequest) {
    return connectInfoRequest
  }
  const targetInstanceId = instanceId.value
  const request = (async () => {
    if (!options?.silent) {
      connectInfoLoading.value = true
    }
    try {
      const res = await apiInstance.getInstanceConnectInfo(targetInstanceId)
      if (targetInstanceId !== instanceId.value) {
        return
      }
      connectInfo.value = res.data
      running.value = res.data.running
    }
    catch {
      if (targetInstanceId === instanceId.value) {
        connectInfo.value = null
      }
    }
    finally {
      if (!options?.silent) {
        connectInfoLoading.value = false
      }
    }
  })()
  connectInfoRequest = request
  try {
    await request
  }
  finally {
    if (connectInfoRequest === request) {
      connectInfoRequest = null
    }
  }
}

async function refreshLogs() {
  if (!instanceId.value) {
    return
  }
  if (logsRefreshRequest) {
    return logsRefreshRequest
  }
  const targetInstanceId = instanceId.value
  const request = (async () => {
    const lastId = logs.value.at(-1)?.id ?? 0
    // 固定拉全量：afterId 取的是本地最大 id，若按页签只拉某一类流，
    // 另一类行会被这个 id 永久跳过（实时流断开时表现为丢日志）。
    const res = await apiInstance.getInstanceConsoleLogs(targetInstanceId, lastId, 'all')
    if (targetInstanceId !== instanceId.value) {
      return
    }
    running.value = res.data.running
    appendLines(res.data.lines)
  })()
  logsRefreshRequest = request
  try {
    await request
  }
  finally {
    if (logsRefreshRequest === request) {
      logsRefreshRequest = null
    }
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
  logWorld.value = null
}

async function initInstanceConsole() {
  if (!instanceId.value) {
    if (ownsCurrentPage()) {
      goBack()
    }
    return
  }
  await loadInstanceMeta()
  if (!ownsCurrentPage()) {
    return
  }
  await loadConnectInfo()
  await maintenanceTabRef.value?.load()
  await refreshLogs()
}

async function activateConsole() {
  if (realtime.active || initializing || !instanceId.value) {
    return
  }
  initializing = true
  try {
    await initInstanceConsole()
    // 初始化期间用户可能已离开控制台：此时不要再建连与开轮询
    if (!ownsCurrentPage()) {
      return
    }
    realtime.start()
  }
  finally {
    initializing = false
  }
}

async function sendCommand(command?: string) {
  const text = (command ?? commandInput.value).trim()
  if (!text || commandSending.value || !commandTargetAvailable.value || !commandShard.value) {
    return
  }
  commandSending.value = true
  try {
    if (connectInfo.value?.consoleWorlds) {
      await apiInstance.sendInstanceWorldConsoleCommand(instanceId.value, text, commandShard.value)
    }
    else if (commandShard.value === 'master' || commandShard.value === 'caves') {
      await apiInstance.sendInstanceConsoleCommand(instanceId.value, text, commandShard.value)
    }
    else return
    if (!command) {
      commandInput.value = ''
    }
    faToast.success('命令已发送')
  }
  finally {
    commandSending.value = false
  }
}

async function clearLogs() {
  await apiInstance.clearInstanceConsoleLogs(instanceId.value)
  logBuffer.clear()
}

async function copyLogs() {
  // 复制当前可见内容：所见即所得，过滤档位不同则复制结果不同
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

/** 历史日志：内存里只有最近 2000 行，落盘文件能翻到面板重启之前的记录 */
async function openLogHistory() {
  if (!instanceId.value) {
    return
  }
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
  if (!instanceId.value || logDownloading.value) {
    return
  }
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
  else if (!worlds.some(world => world.value === commandShard.value)) commandShard.value = null
})

watch(activeTab, (tab) => {
  if (tab === 'console') {
    scrollToBottom()
  }
  else if (tab === 'maintenance') {
    void maintenanceTabRef.value?.load()
  }
})

// 切换过滤档位后视图内容整体变化，同样贴到底部看最新几行
watch([logFilter, logWorld], () => {
  scrollToBottom()
})

watch(running, (value) => {
  if (value) {
    void loadConnectInfo()
  }
})

watch(instanceId, async (nextId, prevId) => {
  if (!ownsCurrentPage()) {
    return
  }
  if (!nextId || nextId === prevId) {
    return
  }
  stopRealtimeJobs()
  resetInstanceRuntimeState()
  await activateConsole()
})

watch(() => route.name, (name) => {
  if (!isConsoleRouteName(name)) deactivate()
})

function activate() {
  pageActive = true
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
      <div class="flex flex-wrap gap-2 items-center justify-between">
        <NSpace size="small">
          <NTag :type="consoleState?.tone === 'warning' ? 'warning' : consoleState?.tone === 'error' ? 'error' : running ? 'success' : 'default'" size="small">
            {{ consoleState?.label ?? (running ? '进程运行中' : '未运行') }}
          </NTag>
          <span v-if="startupReadiness" class="text-xs text-muted-foreground">{{ startupReadiness.label }}</span>
        </NSpace>
        <NSpace size="small">
          <NButton
            v-if="hasPermission('ai:diagnose')"
            size="small"
            secondary
            type="warning"
            @click="openConsoleAiDiagnose"
          >
            <template #icon>
              <FaIcon name="ri:sparkling-2-line" class="size-3.5" />
            </template>
            AI 诊断
          </NButton>
          <NButton v-if="!isDesktopEmbedded" size="small" @click="goBack">
            返回实例列表
          </NButton>
        </NSpace>
      </div>

      <ConsoleConnectCard :connect-info="connectInfo" :loading="connectInfoLoading" />

      <NTabs v-model:value="activeTab" type="line" animated>
        <NTabPane display-directive="show" name="console" tab="控制台">
          <div class="flex flex-wrap gap-2 items-center mt-3 mb-2">
            <span class="text-xs text-muted-foreground">显示：</span>
            <NRadioGroup v-model:value="logFilter" size="small">
              <NRadioButton value="all" label="全部" />
              <NRadioButton value="panel" label="面板消息" />
              <NRadioButton value="game" label="游戏输出" />
            </NRadioGroup>
            <NSelect v-model:value="logWorld" :options="logWorldOptions" clearable aria-label="日志世界" placeholder="全部世界" class="min-w-0 w-48 max-w-full" />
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
            <NButton v-if="displayedLogs.length" type="primary" size="small" class="absolute bottom-3 right-3" @click="scrollToBottom(true)">
              回到底部
            </NButton>
          </div>
          <div class="flex flex-wrap gap-2 items-center mt-3">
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

          <div class="mt-6 pt-4 border-t border-border">
            <p class="text-xs text-muted-foreground mb-3">
              命令的执行结果会显示在上方日志中。
            </p>
            <WorldMaintenancePanel :instance-id="instanceId" :instance-name="instanceName" :running="running" class="mb-5" @busy="maintenanceBusy = $event" @refreshed="loadInstanceMeta" />
            <div class="flex flex-wrap gap-2 items-center mb-3">
              <span class="text-xs text-muted-foreground">命令发送到：</span>
              <NSelect v-model:value="commandShard" :options="commandWorldOptions" aria-label="命令目标世界" placeholder="选择世界" class="min-w-0 w-60 max-w-full" />
            </div>
            <p class="text-sm text-muted-foreground mb-4 leading-relaxed">
              修改玩家属性、生成物品时，请选择玩家所在的世界。
            </p>
            <form class="flex gap-2 items-center" @submit.prevent="sendCommand()">
              <NInput
                ref="commandInputRef"
                v-model:value="commandInput"
                :input-props="{ 'aria-label': '游戏控制台命令' }"
                class="flex-1 font-mono dst-emoji-mono"
                placeholder="例如 c_save() 或 TheNet:Announce('hello')"
                :disabled="!running || !commandTargetAvailable || commandSending || maintenanceBusy"
              />
              <DstEmojiPicker
                v-if="hasPermission('console:command')"
                size="medium"
                trigger-label="向控制台命令插入饥荒表情"
                :disabled="!running || !commandTargetAvailable || commandSending || maintenanceBusy"
                @open="commandInputEmoji.captureSelection()"
                @close="commandInputEmoji.clearSelection()"
                @select="handleInsertConsoleCommandEmoji"
              />
              <NButton
                v-if="hasPermission('console:command')"
                attr-type="submit"
                type="primary"
                :loading="commandSending"
                :disabled="!running || !commandTargetAvailable || commandSending || maintenanceBusy"
              >
                发送
              </NButton>
            </form>
          </div>
        </NTabPane>

        <NTabPane display-directive="show" name="maintenance" tab="维护公告">
          <ConsoleMaintenanceTab
            ref="maintenanceTabRef"
            :instance-id="instanceId"
            :running="running"
            @pushed="refreshLogs"
          />
        </NTabPane>
      </NTabs>

      <p class="text-xs text-muted-foreground">
        实例 ID：{{ instanceId }}
      </p>
    </div>

    <ConsoleLogHistoryModal
      v-model:show="logHistoryVisible"
      :loading="logHistoryLoading"
      :available="logHistoryAvailable"
      :content="logHistoryContent"
    />
  </FaPageMain>
</template>
