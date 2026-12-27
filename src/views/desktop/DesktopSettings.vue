<script setup lang="ts">
import {
  NAlert,
  NButton,
  NCard,
  NCheckbox,
  NCollapseTransition,
  NInput,
  NInputNumber,
  NModal,
  NProgress,
  NSwitch,
  NTabPane,
  NTabs,
  NTag,
  useMessage,
} from 'naive-ui'
import { computed, inject, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { routeLocationKey } from 'vue-router'
import apiInstance, { type InstanceItem } from '@/api/modules/instance'
import apiSystem, { type DesktopNetworkSettings } from '@/api/modules/system'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import { getDesktopBridge, isDesktopShell } from '@/utils/desktop-bridge'
import { keyboardTabProps } from '@/utils/keyboardTab'
import MembersSection from '@/views/system/MembersSection.vue'
import RolesSection from '@/views/system/RolesSection.vue'
import AiBrandIcon from '@/components/ai/AiBrandIcon.vue'
import AiModelSettingsSection from '@/views/system/AiModelSettingsSection.vue'
import LobbyTokenSettingsSection from '@/views/system/LobbyTokenSettingsSection.vue'
import McpAccessSection from '@/views/system/McpAccessSection.vue'
import PluginsSection from '@/views/system/PluginsSection.vue'
import type {
  DesktopDataRootInspectResult,
  DesktopPreferencesSnapshot,
  DesktopReleaseNotesState,
  DesktopUpdateStatus,
  ReleaseNoteVersionEntry,
} from '../../../shared/contracts/desktop-ipc'
import { PASSWORD_POLICY_MESSAGE, isStrongPassword } from '../../../shared/constants/password'
import { isSameWindowsPath, joinWindowsPath } from '../../../shared/desktop-path'
import DesktopReleaseNotesModal from './DesktopReleaseNotesModal.vue'
import { DESKTOP_WORKBENCH_REFRESH_KEY } from './desktop-preferences'

defineOptions({
  name: 'DesktopSettings',
})

type DesktopSettingsSection = 'general' | 'model' | 'mcp' | 'plugins'

const message = useMessage()
const { auth: hasPermission } = useAppAuth()
const route = inject(routeLocationKey, null)
const bridge = getDesktopBridge()
const desktopShell = isDesktopShell()
const refreshWorkbench = inject(DESKTOP_WORKBENCH_REFRESH_KEY, null)

function resolveRequestedSection(tab: unknown): DesktopSettingsSection {
  if ((tab === 'model' || tab === 'ai') && hasPermission('settings:read')) {
    return 'model'
  }
  if (tab === 'mcp' && hasPermission('settings:read')) {
    return 'mcp'
  }
  if (tab === 'plugins' && hasPermission('plugin:read')) {
    return 'plugins'
  }
  return 'general'
}

const activeSection = ref<DesktopSettingsSection>(resolveRequestedSection(route?.query?.tab))

watch(
  () => route?.query?.tab,
  (tab) => {
    if (tab !== undefined) {
      activeSection.value = resolveRequestedSection(tab)
    }
  },
)

const navItems = computed(() => {
  const items: Array<{ id: DesktopSettingsSection; label: string; icon: string }> = [
    { id: 'general', label: '通用设置', icon: 'ri:settings-3-line' },
  ]
  if (hasPermission('settings:read')) {
    items.push({ id: 'model', label: 'AI 模型', icon: '' })
    items.push({ id: 'mcp', label: 'AI 连接 / MCP', icon: 'ri:plug-line' })
  }
  if (hasPermission('plugin:read')) {
    items.push({ id: 'plugins', label: '插件管理', icon: 'ri:puzzle-line' })
  }
  return items
})

const loading = ref(false)
const savingLan = ref(false)
const restarting = ref(false)
const restartRequired = ref(false)
const lanErrors = reactive({
  port: false,
  password: false,
})
const lanPortInputRef = ref<InstanceType<typeof NInputNumber> | null>(null)
const lanPasswordInputRef = ref<InstanceType<typeof NInput> | null>(null)

const networkSettings = ref<DesktopNetworkSettings | null>(null)
const lanAccessEnabled = ref(false)
const lanPort = ref(8888)
const newPassword = ref('')

const prefs = ref<DesktopPreferencesSnapshot | null>(null)
const instancesList = ref<InstanceItem[]>([])
const detectedProxy = ref<string | null>(null)
const savingWorldRoot = ref(false)
const changingDataRoot = ref(false)
const showDataRootModal = ref(false)
const dataRootModalMode = ref<'migrate' | 'attach'>('migrate')
const pendingDataRoot = ref('')
const pendingDataRootInspect = ref<DesktopDataRootInspectResult | null>(null)
const syncWorldRootOnDataChange = ref(true)
const savingPrefs = ref(false)

const activeInstancesBusy = computed(() =>
  instancesList.value.some(item => item.status === 'running' || item.status === 'installing' || item.status === 'pending_install'),
)
const suggestedSyncedWorldRoot = computed(() =>
  pendingDataRoot.value ? joinWindowsPath(pendingDataRoot.value, 'instances') : '',
)

const firewallAllowed = ref<boolean | null>(null)
const firewallMissingCount = ref(0)
const firewallBusy = ref(false)

const updateStatus = ref<DesktopUpdateStatus | null>(null)
const checkingUpdate = ref(false)
const downloadingUpdate = ref(false)
const installingUpdate = ref(false)
let unsubscribeUpdateStatus: (() => void) | null = null
const releaseNotesModalOpen = ref(false)
const releaseNotesLoading = ref(false)
const releaseNotesState = ref<DesktopReleaseNotesState | null>(null)
const previewUpdateNotes = ref<ReleaseNoteVersionEntry | null>(null)

const subAccountsExpanded = ref(false)
const canManageSubAccounts = computed(() =>
  Boolean(networkSettings.value?.lanAccessEnabled)
  && (hasPermission('member:read') || hasPermission('role:read')),
)
const activeSubAccountTab = ref<'members' | 'roles'>(hasPermission('member:read') ? 'members' : 'roles')

async function loadAll() {
  loading.value = true
  try {
    const [netRes, prefsRes, proxyRes, instancesRes] = await Promise.all([
      hasPermission('settings:read') ? apiSystem.getDesktopNetworkSettings().catch(() => null) : Promise.resolve(null),
      bridge ? bridge.getDesktopPreferences().catch(() => null) : Promise.resolve(null),
      bridge ? bridge.getSystemProxyStatus().catch(() => null) : Promise.resolve(null),
      hasPermission('instance:read') ? apiInstance.getInstanceList().catch(() => null) : Promise.resolve(null),
    ])

    if (netRes?.data) {
      networkSettings.value = netRes.data
      lanAccessEnabled.value = netRes.data.lanAccessEnabled
      lanPort.value = netRes.data.port || 8888
      restartRequired.value = Boolean(netRes.data.restartRequired)
    }

    if (prefsRes) {
      prefs.value = prefsRes
    }
    if (proxyRes) {
      detectedProxy.value = proxyRes.detectedProxy
    }
    if (Array.isArray(instancesRes?.data)) {
      instancesList.value = instancesRes.data as InstanceItem[]
    }

    if (bridge) {
      const paths = ((instancesRes?.data ?? []) as InstanceItem[])
        .map(item => item.installPath)
        .filter((p): p is string => Boolean(p))
      const fw = await bridge.checkFirewallStatus(paths).catch(() => null)
      if (fw) {
        firewallAllowed.value = fw.allowed
        firewallMissingCount.value = fw.missingPaths.length
      }
    }
  }
  finally {
    loading.value = false
  }
}

onMounted(() => {
  void loadAll()
  if (bridge?.getUpdateStatus) {
    void bridge.getUpdateStatus().then((status) => {
      updateStatus.value = status
    }).catch(() => {})
  }
  if (bridge?.onUpdateStatusChange) {
    unsubscribeUpdateStatus = bridge.onUpdateStatusChange((next) => {
      updateStatus.value = next
    })
  }
})

onBeforeUnmount(() => {
  unsubscribeUpdateStatus?.()
  unsubscribeUpdateStatus = null
})

const lanStatusText = computed(() => {
  if (restartRequired.value && !networkSettings.value?.lanAccessEnabled) {
    return '已关闭局域网共享，点击「立即重启本地服务」后切回仅本机访问'
  }
  if (restartRequired.value && networkSettings.value?.lanAccessEnabled) {
    return `已保存局域网设置（端口 ${networkSettings.value.port}），点击「立即重启本地服务」后生效`
  }
  if (networkSettings.value?.lanAccessEnabled) {
    return `当前监听：0.0.0.0:${networkSettings.value.port}`
  }
  return '默认仅限本机 127.0.0.1 访问，局域网设备不可连接'
})

watch(lanPort, () => {
  lanErrors.port = false
})

watch(newPassword, () => {
  lanErrors.password = false
})

watch(lanAccessEnabled, (enabled) => {
  lanErrors.port = false
  lanErrors.password = false
  if (!enabled) {
    newPassword.value = ''
  }
})

async function handleSaveLanSettings() {
  if (!hasPermission('settings:write')) return
  lanErrors.port = false
  lanErrors.password = false
  const trimmedPassword = newPassword.value.trim()

  if (lanAccessEnabled.value) {
    let firstWarning = ''
    if (!Number.isInteger(lanPort.value) || lanPort.value < 1024 || lanPort.value > 65535) {
      lanErrors.port = true
      firstWarning = '固定访问端口必须为 1024-65535 之间的整数'
    }
    if (!networkSettings.value?.hasCustomPassword && !trimmedPassword) {
      lanErrors.password = true
      if (!firstWarning) firstWarning = '首次开启局域网必须设置管理员密码'
    }
    else if (trimmedPassword && !isStrongPassword(trimmedPassword)) {
      lanErrors.password = true
      if (!firstWarning) firstWarning = PASSWORD_POLICY_MESSAGE
    }
    if (lanErrors.port || lanErrors.password) {
      if (lanErrors.port) lanPortInputRef.value?.focus()
      else lanPasswordInputRef.value?.focus()
      message.warning(firstWarning)
      return
    }
  }

  savingLan.value = true
  try {
    const res = await apiSystem.saveDesktopNetworkSettings({
      lanAccessEnabled: lanAccessEnabled.value,
      port: lanPort.value,
      ...(lanAccessEnabled.value && trimmedPassword ? { newPassword: trimmedPassword } : {}),
    })
    networkSettings.value = res.data
    restartRequired.value = Boolean(res.data.restartRequired)
    newPassword.value = ''
    const restartTip = res.data.restartRequired && bridge ? '，点击「立即重启本地服务」后生效' : ''
    if (!lanAccessEnabled.value) {
      message.success(`已关闭局域网共享${restartTip}`)
    }
    else {
      message.success(`${trimmedPassword ? '局域网设置与管理员密码已保存' : '局域网设置已保存'}${restartTip}`)
    }
    await refreshWorkbench?.()
  }
  catch {
    // 接口错误已由全局请求拦截器统一提示，避免页面内残留大块错误横幅
  }
  finally {
    savingLan.value = false
  }
}

async function handleRestartBackend() {
  if (!bridge || !hasPermission('settings:write')) return
  restarting.value = true
  try {
    const res = await bridge.restartBackend()
    if (res.ok) {
      restartRequired.value = false
      message.success('本地面板服务已重启，新局域网设置已生效')
      await loadAll()
      await refreshWorkbench?.()
    }
    else if (res.error) {
      message.error(res.error)
    }
  }
  finally {
    restarting.value = false
  }
}

async function copyLanUrl(url: string) {
  if (await copyTextToClipboard(url)) {
    message.success('已复制局域网访问地址')
  }
}

async function handleOpenDataRoot() {
  if (!bridge || !prefs.value?.dataRoot) return
  try {
    await bridge.openPathInExplorer(prefs.value.dataRoot)
  }
  catch (err) {
    message.error(err instanceof Error ? err.message : '打开数据目录失败')
  }
}

async function handleOpenWorldRoot() {
  if (!bridge || !prefs.value?.defaultWorldRoot) return
  try {
    await bridge.openPathInExplorer(prefs.value.defaultWorldRoot)
  }
  catch (err) {
    message.error(err instanceof Error ? err.message : '打开默认世界目录失败')
  }
}

async function handlePickNewDataRoot() {
  if (!bridge || !hasPermission('settings:write') || changingDataRoot.value || activeInstancesBusy.value) return
  const picked = await bridge.pickAsciiDirectory(prefs.value?.dataRoot)
  if (!picked.ok) {
    if (picked.error && picked.error !== '已取消选择') {
      message.warning(picked.error)
    }
    return
  }
  if (!picked.path) return
  if (prefs.value?.dataRoot && isSameWindowsPath(picked.path, prefs.value.dataRoot)) {
    message.info('当前已在使用该数据目录')
    return
  }

  pendingDataRoot.value = picked.path
  pendingDataRootInspect.value = null
  const currentDefaultWorld = prefs.value?.defaultWorldRoot ?? ''
  const currentAutoWorld = prefs.value?.dataRoot ? joinWindowsPath(prefs.value.dataRoot, 'instances') : ''
  syncWorldRootOnDataChange.value = Boolean(currentDefaultWorld && currentAutoWorld && isSameWindowsPath(currentDefaultWorld, currentAutoWorld))

  if (bridge.inspectDataRoot) {
    try {
      const inspect = await bridge.inspectDataRoot(picked.path)
      if (!inspect.ok) {
        message.error(inspect.error || '目标目录不可用')
        return
      }
      if (inspect.hasDatabase) {
        dataRootModalMode.value = 'attach'
        pendingDataRootInspect.value = inspect
        syncWorldRootOnDataChange.value = true
        showDataRootModal.value = true
        return
      }
      if (!inspect.isEmpty) {
        message.warning('目标目录非空且未检测到面板数据库，请选择空目录或包含旧版数据的目录')
        return
      }
    }
    catch (err) {
      message.error(err instanceof Error ? err.message : '探测目标目录失败')
      return
    }
  }

  dataRootModalMode.value = 'migrate'
  showDataRootModal.value = true
}

async function handleConfirmChangeDataRoot() {
  if (!bridge || !hasPermission('settings:write') || changingDataRoot.value || !pendingDataRoot.value) return
  const mode = dataRootModalMode.value
  changingDataRoot.value = true
  try {
    const res = await bridge.changeDataRoot({
      nextDataRoot: pendingDataRoot.value,
      syncDefaultWorldRoot: syncWorldRootOnDataChange.value,
      mode,
    })
    if (!res.ok || !res.preferences) {
      message.error(res.error || (mode === 'attach' ? '关联已有数据目录失败' : '迁移面板数据目录失败'))
      return
    }
    prefs.value = res.preferences
    showDataRootModal.value = false
    pendingDataRootInspect.value = null
    if (mode === 'attach') {
      message.success('已关联并恢复已有面板数据目录')
    }
    else {
      message.success(
        res.cleanedPreviousRoot
          ? '面板数据目录已迁移并生效'
          : '面板数据目录已迁移并生效（原目录文件已保留，核对无误后可手动清理）',
      )
    }
    await Promise.all([loadAll(), refreshWorkbench?.()])
  }
  catch (err) {
    message.error(err instanceof Error ? err.message : (mode === 'attach' ? '关联已有数据目录失败' : '迁移面板数据目录失败'))
  }
  finally {
    changingDataRoot.value = false
  }
}

async function handleChangeDefaultWorldRoot() {
  if (!bridge || !hasPermission('settings:write') || savingWorldRoot.value) return
  const picked = await bridge.pickAsciiDirectory(prefs.value?.defaultWorldRoot || prefs.value?.dataRoot)
  if (!picked.ok) {
    if (picked.error && picked.error !== '已取消选择') {
      message.warning(picked.error)
    }
    return
  }
  if (!picked.path) return

  savingWorldRoot.value = true
  try {
    prefs.value = await bridge.updateDesktopPreferences({ defaultWorldRoot: picked.path })
    message.success('默认世界安装目录已更新（仅用于新建世界，已有世界与数据保持不变）')
  }
  catch (err) {
    message.error(err instanceof Error ? err.message : '更新默认世界安装目录失败')
  }
  finally {
    savingWorldRoot.value = false
  }
}

async function handleToggleFollowProxy(next: boolean) {
  if (!bridge || !hasPermission('settings:write') || savingPrefs.value) return
  savingPrefs.value = true
  try {
    prefs.value = await bridge.updateDesktopPreferences({ followSystemProxy: next })
    const proxy = await bridge.getSystemProxyStatus()
    detectedProxy.value = proxy.detectedProxy
    message.success(next ? '已开启跟随 Windows 系统代理' : '已关闭系统代理透传')
  }
  catch (err) {
    message.error(err instanceof Error ? err.message : '更新代理设置失败')
  }
  finally {
    savingPrefs.value = false
  }
}

async function handleToggleMinimizeToTray(next: boolean) {
  if (!bridge || !hasPermission('settings:write') || savingPrefs.value) return
  savingPrefs.value = true
  try {
    prefs.value = await bridge.updateDesktopPreferences({ minimizeToTray: next })
    message.success(next ? '关闭窗口时将收进系统托盘后台运行' : '关闭窗口时将直接退出桌面端')
  }
  catch (err) {
    message.error(err instanceof Error ? err.message : '更新托盘设置失败')
  }
  finally {
    savingPrefs.value = false
  }
}

async function handleConfigureFirewall() {
  if (!bridge || firewallBusy.value) return
  firewallBusy.value = true
  try {
    const instancesRes = hasPermission('instance:read')
      ? await apiInstance.getInstanceList().catch(() => ({ data: [] as InstanceItem[] }))
      : { data: [] as InstanceItem[] }
    const paths = ((instancesRes.data ?? []) as InstanceItem[])
      .map(item => item.installPath)
      .filter((p): p is string => Boolean(p))
    const res = await bridge.configureFirewallWithUac(paths)
    if (res.ok) {
      firewallAllowed.value = true
      firewallMissingCount.value = 0
      message.success('Windows 防火墙规则已放行')
    }
    else if (!res.cancelled && res.error) {
      message.warning(res.error)
    }
  }
  finally {
    firewallBusy.value = false
  }
}

function formatUpdateBytes(bytes?: number | null): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatUpdateSpeed(bytesPerSecond?: number | null): string {
  if (typeof bytesPerSecond !== 'number' || !Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return ''
  if (bytesPerSecond < 1024 * 1024) return `${Math.round(bytesPerSecond / 1024)} KB/s`
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`
}

const isUpdateDownloading = computed(() =>
  Boolean(downloadingUpdate.value || updateStatus.value?.stage === 'downloading' || updateStatus.value?.downloading),
)

const isUpdateDownloaded = computed(() =>
  Boolean(updateStatus.value?.stage === 'downloaded' || updateStatus.value?.downloaded),
)

const isUpdateInstalling = computed(() =>
  Boolean(installingUpdate.value || updateStatus.value?.stage === 'installing'),
)

const updateProgressDetail = computed(() => {
  const s = updateStatus.value
  if (!s) return ''
  const parts: string[] = []
  if (s.transferredBytes !== null && s.totalBytes !== null && s.totalBytes > 0) {
    parts.push(`${formatUpdateBytes(s.transferredBytes)} / ${formatUpdateBytes(s.totalBytes)}`)
  }
  else if (s.transferredBytes !== null && s.transferredBytes > 0) {
    parts.push(`已下载 ${formatUpdateBytes(s.transferredBytes)}`)
  }
  const speed = formatUpdateSpeed(s.bytesPerSecond)
  if (speed) parts.push(speed)
  return parts.join(' · ')
})

async function handleCheckUpdate() {
  if (!bridge || checkingUpdate.value) return
  checkingUpdate.value = true
  try {
    updateStatus.value = await bridge.checkAppUpdate()
    if (updateStatus.value?.error) {
      message.warning(updateStatus.value.error)
    }
  }
  catch (err) {
    message.error(err instanceof Error ? err.message : '检查更新失败')
  }
  finally {
    checkingUpdate.value = false
  }
}

async function handleDownloadUpdate() {
  if (!bridge || isUpdateDownloading.value) return
  if (updateStatus.value?.isPortable) {
    await handleOpenManualDownload()
    return
  }
  downloadingUpdate.value = true
  try {
    if (bridge.downloadAppUpdate) {
      const next = await bridge.downloadAppUpdate()
      updateStatus.value = next
      if (next.stage === 'error' && next.error) {
        message.error(next.error)
      }
      else if (next.downloaded) {
        message.success(`新版本 v${next.latestVersion ?? ''} 已下载完成，点击「重启并安装」即可升级`)
      }
    }
    else {
      await bridge.downloadAndInstallUpdate()
    }
  }
  catch (err) {
    message.error(err instanceof Error ? err.message : '下载更新失败')
  }
  finally {
    downloadingUpdate.value = false
  }
}

async function handleCancelUpdateDownload() {
  if (!bridge?.cancelAppUpdateDownload) return
  try {
    updateStatus.value = await bridge.cancelAppUpdateDownload()
    message.info('已取消更新下载')
  }
  catch (err) {
    message.error(err instanceof Error ? err.message : '取消下载失败')
  }
}

async function handleQuitAndInstall() {
  if (!bridge || isUpdateInstalling.value) return
  installingUpdate.value = true
  try {
    const res = bridge.quitAndInstallUpdate
      ? await bridge.quitAndInstallUpdate()
      : (await bridge.downloadAndInstallUpdate(), { ok: true })
    if (!res.ok && !res.cancelled && res.error) {
      message.error(res.error)
    }
  }
  catch (err) {
    message.error(err instanceof Error ? err.message : '启动安装程序失败')
  }
  finally {
    installingUpdate.value = false
  }
}

async function handleOpenManualDownload() {
  if (!bridge) return
  const url = updateStatus.value?.releaseUrl || 'https://github.com/PMAT77/bubble-shark-panel/releases/latest'
  try {
    await bridge.openExternalUrl(url)
  }
  catch (err) {
    message.error(err instanceof Error ? err.message : '打开下载页面失败')
  }
}

async function openReleaseNotes() {
  previewUpdateNotes.value = null
  releaseNotesModalOpen.value = true
  if (!bridge?.getReleaseNotes) return
  releaseNotesLoading.value = true
  try {
    releaseNotesState.value = await bridge.getReleaseNotes()
  }
  finally {
    releaseNotesLoading.value = false
  }
}

function openAvailableUpdateNotes() {
  if (!updateStatus.value?.releaseNotes) return
  previewUpdateNotes.value = updateStatus.value.releaseNotes
  releaseNotesModalOpen.value = true
}

async function handleReleaseNotesSeen() {
  if (previewUpdateNotes.value) {
    previewUpdateNotes.value = null
    return
  }
  if (!releaseNotesState.value?.hasUnread || !bridge?.markReleaseNotesSeen) return
  try {
    releaseNotesState.value = await bridge.markReleaseNotesSeen(releaseNotesState.value.currentVersion)
  }
  catch {
    // 忽略标记失败
  }
}
</script>

<template>
  <div class="mx-auto max-w-5xl space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#29231D]">
      <h1 class="m-0 text-lg font-semibold text-[#F6EFE8]">
        桌面设置
      </h1>
      <NTag v-if="bridge" size="small" :bordered="false">
        {{ bridge.isPortable ? '便携版' : '安装版' }} · v{{ bridge.version }}
      </NTag>
    </div>

    <div class="flex flex-col gap-5 md:flex-row md:items-start">
      <!-- 左侧精简分类栏（窄屏自动切为横向） -->
      <nav aria-label="设置分类" class="flex w-full shrink-0 flex-row gap-1 md:w-44 md:flex-col">
        <button
          v-for="item in navItems"
          :key="item.id"
          type="button"
          class="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors"
          :class="activeSection === item.id
            ? 'bg-[#2C241D] font-medium text-[#F6EFE8]'
            : 'text-[#9E9388] hover:bg-[#1F1A15] hover:text-[#E5DCD2]'"
          @click="activeSection = item.id"
        >
          <AiBrandIcon
            v-if="item.id === 'model'"
            class="size-[17px] shrink-0"
            :class="activeSection === item.id ? 'text-[#FAF4EC]' : 'opacity-80'"
          />
          <FaIcon
            v-else
            :name="item.icon"
            class="size-4 shrink-0"
            :class="activeSection === item.id ? 'text-[#E8923A]' : ''"
          />
          <span>{{ item.label }}</span>
        </button>
      </nav>

      <!-- 右侧内容区 -->
      <div class="min-w-0 flex-1 space-y-4">
        <template v-if="activeSection === 'general'">
          <NAlert v-if="!desktopShell" type="warning" :bordered="false">
            当前页面未检测到桌面主进程桥接，部分系统级设置仅在 Windows 桌面客户端内生效。
          </NAlert>

          <!-- 1. 局域网共享与管理员密码 -->
          <NCard v-if="hasPermission('settings:read')" title="局域网共享与访问控制" size="small">
            <div class="space-y-4">
              <div class="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div class="text-sm font-medium">
                    允许局域网设备访问管理页面
                  </div>
                  <div class="mt-0.5 text-xs text-muted-foreground">
                    {{ lanStatusText }}
                  </div>
                </div>
                <NSwitch
                  v-model:value="lanAccessEnabled"
                  aria-label="允许局域网设备访问管理页面"
                  :disabled="!hasPermission('settings:write') || loading || savingLan"
                />
              </div>

              <div v-if="lanAccessEnabled" class="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div>
                  <label class="mb-1 block text-xs text-muted-foreground">固定访问端口</label>
                  <NInputNumber
                    ref="lanPortInputRef"
                    v-model:value="lanPort"
                    :min="1024"
                    :max="65535"
                    class="w-full"
                    :status="lanErrors.port ? 'error' : undefined"
                    :disabled="!hasPermission('settings:write') || savingLan"
                  />
                </div>

                <div v-if="!networkSettings?.hasCustomPassword || networkSettings?.lanAccessEnabled">
                  <label class="mb-1 block text-xs text-muted-foreground">
                    {{ !networkSettings?.hasCustomPassword ? '设置管理员密码（首次开启局域网必填）' : '修改管理员密码（可选，留空保持不变）' }}
                  </label>
                  <NInput
                    ref="lanPasswordInputRef"
                    v-model:value="newPassword"
                    type="password"
                    show-password-on="click"
                    :status="lanErrors.password ? 'error' : undefined"
                    :disabled="!hasPermission('settings:write') || savingLan"
                    :placeholder="!networkSettings?.hasCustomPassword ? '至少 8 位，包含大小写字母、数字与特殊字符' : '输入新密码以随时重置管理员密码'"
                  />
                </div>
              </div>

              <div v-if="hasPermission('settings:write')" class="flex flex-wrap items-center gap-2">
                <NButton type="primary" size="small" :loading="savingLan" @click="handleSaveLanSettings">
                  保存局域网设置
                </NButton>
                <NButton v-if="restartRequired && bridge" size="small" type="warning" :loading="restarting" @click="handleRestartBackend">
                  立即重启本地服务
                </NButton>
              </div>

              <div v-if="networkSettings?.lanAccessEnabled && networkSettings.lanAddresses.length > 0" class="flex flex-wrap items-center gap-2 border-t border-border/50 pt-3 text-xs">
                <span class="text-muted-foreground">局域网访问地址（点击复制）：</span>
                <NTag
                  v-for="addr in networkSettings.lanAddresses"
                  :key="addr"
                  size="small"
                  class="cursor-pointer"
                  @click="copyLanUrl(`http://${addr}:${networkSettings.port}`)"
                >
                  http://{{ addr }}:{{ networkSettings.port }}
                </NTag>
              </div>
            </div>
          </NCard>

          <!-- 2. 局域网多账号 / 子账号管理（仅开启局域网后显现） -->
          <NCard
            v-if="canManageSubAccounts"
            size="small"
            class="border-[#e8923a]/40"
          >
            <div
              class="flex cursor-pointer items-center justify-between gap-3 select-none"
              role="button"
              tabindex="0"
              :aria-expanded="subAccountsExpanded"
              @click="subAccountsExpanded = !subAccountsExpanded"
              @keydown.enter.prevent="subAccountsExpanded = !subAccountsExpanded"
              @keydown.space.prevent="subAccountsExpanded = !subAccountsExpanded"
            >
              <div>
                <div class="text-sm font-semibold text-[#f5b36b]">
                  多账号 / 子账号管理
                </div>
                <div class="mt-0.5 text-xs text-muted-foreground">
                  为局域网内联机朋友分配只读预览或控制台操作权限
                </div>
              </div>
              <NButton size="small" secondary class="shrink-0">
                <template #icon>
                  <FaIcon :name="subAccountsExpanded ? 'ri:arrow-up-s-line' : 'ri:arrow-down-s-line'" class="size-3.5" />
                </template>
                {{ subAccountsExpanded ? '收起' : '展开' }}
              </NButton>
            </div>

            <NCollapseTransition :show="subAccountsExpanded">
              <div v-if="subAccountsExpanded" class="mt-4 border-t border-border pt-3">
                <NTabs v-model:value="activeSubAccountTab" type="line" size="small">
                  <NTabPane
                    v-if="hasPermission('member:read')"
                    name="members"
                    tab="成员账号"
                    display-directive="if"
                    :tab-props="keyboardTabProps(activeSubAccountTab === 'members')"
                  >
                    <MembersSection />
                  </NTabPane>
                  <NTabPane
                    v-if="hasPermission('role:read')"
                    name="roles"
                    tab="角色权限"
                    display-directive="if"
                    :tab-props="keyboardTabProps(activeSubAccountTab === 'roles')"
                  >
                    <RolesSection />
                  </NTabPane>
                </NTabs>
              </div>
            </NCollapseTransition>
          </NCard>

          <div v-else-if="!networkSettings?.lanAccessEnabled" class="px-1 text-xs text-[#8D8277]">
            关闭局域网共享时默认单人本机免密使用；开启局域网共享后，此处会显示多账号与子账号权限管理。
          </div>

          <!-- 3. 目录与存储 -->
          <NCard v-if="bridge" title="目录与存储" size="small">
            <div class="space-y-3 text-sm">
              <div class="flex flex-wrap items-center justify-between gap-3 border-b border-border/50 pb-3">
                <div class="min-w-0 flex-1">
                  <div class="font-medium">
                    当前面板数据目录
                  </div>
                  <div class="mt-0.5 truncate font-mono text-xs text-muted-foreground" :title="prefs?.dataRoot">
                    {{ prefs?.dataRoot || '加载中…' }}
                  </div>
                  <div v-if="activeInstancesBusy" class="mt-1 text-xs text-amber-400">
                    存在运行中或安装中的世界，请先安全停服后再迁移数据目录。
                  </div>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <NButton size="small" :disabled="!prefs?.dataRoot" @click="handleOpenDataRoot">
                    打开目录
                  </NButton>
                  <NButton
                    v-if="hasPermission('settings:write')"
                    size="small"
                    :loading="changingDataRoot"
                    :disabled="changingDataRoot || activeInstancesBusy"
                    @click="handlePickNewDataRoot"
                  >
                    更改 / 迁移目录
                  </NButton>
                </div>
              </div>

              <div class="flex flex-wrap items-center justify-between gap-3">
                <div class="min-w-0 flex-1">
                  <div class="font-medium">
                    默认世界安装目录
                  </div>
                  <div class="mt-0.5 truncate font-mono text-xs text-muted-foreground" :title="prefs?.defaultWorldRoot">
                    {{ prefs?.defaultWorldRoot || '加载中…' }}
                  </div>
                  <div class="mt-1 text-xs text-muted-foreground">
                    新建世界与后端实例根目录实时同步，已有世界数据不受影响。
                  </div>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <NButton size="small" :disabled="!prefs?.defaultWorldRoot" @click="handleOpenWorldRoot">
                    打开目录
                  </NButton>
                  <NButton
                    v-if="hasPermission('settings:write')"
                    size="small"
                    :loading="savingWorldRoot"
                    @click="handleChangeDefaultWorldRoot"
                  >
                    更改目录
                  </NButton>
                </div>
              </div>
            </div>
          </NCard>

          <!-- 4. 代理、托盘与防火墙 -->
          <NCard v-if="bridge" title="网络与桌面运行选项" size="small">
            <div class="space-y-4 text-sm">
              <div class="flex flex-wrap items-center justify-between gap-3 border-b border-border/50 pb-3">
                <div class="flex items-center gap-2">
                  <span>跟随 Windows 系统代理</span>
                  <NTag size="small" :bordered="false">
                    {{ detectedProxy || '直连' }}
                  </NTag>
                </div>
                <NSwitch
                  :value="prefs?.followSystemProxy ?? true"
                  :disabled="!hasPermission('settings:write') || savingPrefs"
                  @update:value="handleToggleFollowProxy"
                />
              </div>

              <div class="flex flex-wrap items-center justify-between gap-3 border-b border-border/50 pb-3">
                <div>
                  <div>关闭窗口时最小化到系统托盘</div>
                  <div class="mt-0.5 text-xs text-muted-foreground">
                    开启后点击右上角 ✕ 仅隐藏主窗口，运行中的饥荒世界会继续在后台托管。
                  </div>
                </div>
                <NSwitch
                  :value="prefs?.minimizeToTray ?? true"
                  :disabled="!hasPermission('settings:write') || savingPrefs"
                  @update:value="handleToggleMinimizeToTray"
                />
              </div>

              <div class="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div>Windows 防火墙入站放行</div>
                  <div class="mt-0.5 text-xs text-muted-foreground">
                    {{ firewallAllowed === true ? '当前已知服务端可执行文件均已放行入站 UDP/TCP 流量' : firewallMissingCount > 0 ? `检测到 ${firewallMissingCount} 个目录尚未配置放行规则` : '公网大厅或局域网联机需放行饥荒服务端入站规则' }}
                  </div>
                </div>
                <div class="flex items-center gap-2">
                  <NTag v-if="firewallAllowed === true" size="small" type="success" :bordered="false">
                    已放行
                  </NTag>
                  <NButton size="small" type="primary" :loading="firewallBusy" @click="handleConfigureFirewall">
                    一键放行（UAC）
                  </NButton>
                </div>
              </div>
            </div>
          </NCard>

          <NCard v-if="hasPermission('settings:read') || hasPermission('lobby:read')" title="Klei 联机大厅查询令牌（可选）" size="small">
            <LobbyTokenSettingsSection />
          </NCard>

          <!-- 5. 桌面端版本与更新 -->
          <NCard v-if="bridge" title="桌面客户端更新" size="small">
            <div class="space-y-3 text-sm">
              <div class="flex flex-wrap items-center justify-between gap-3">
                <div class="min-w-0 flex-1">
                  <div>当前版本：v{{ bridge.version }}</div>
                  <div v-if="updateStatus?.stage === 'error' && updateStatus.error" class="mt-0.5 text-xs text-amber-400">
                    {{ updateStatus.error }}
                  </div>
                  <div v-else-if="isUpdateInstalling" class="mt-0.5 text-xs text-[#F5B36B]">
                    正在安全停服并启动安装程序，请勿强制结束进程…
                  </div>
                  <div v-else-if="isUpdateDownloaded" class="mt-0.5 text-xs text-emerald-400">
                    v{{ updateStatus?.latestVersion }} 已下载并校验完成，重启后将静默升级
                  </div>
                  <div v-else-if="isUpdateDownloading" class="mt-0.5 text-xs text-muted-foreground">
                    后台下载中，不影响正在运行的世界{{ updateProgressDetail ? ` · ${updateProgressDetail}` : '' }}
                  </div>
                  <div v-else-if="updateStatus?.updateAvailable" class="mt-0.5 text-xs text-[#F5B36B]">
                    发现新版本 v{{ updateStatus.latestVersion }}
                  </div>
                  <div v-else-if="updateStatus && !updateStatus.checking && !updateStatus.updateAvailable" class="mt-0.5 text-xs text-muted-foreground">
                    当前已是最新版本
                  </div>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <NButton size="small" @click="openReleaseNotes">
                    更新日志
                  </NButton>
                  <NButton
                    v-if="updateStatus?.updateAvailable && updateStatus.releaseNotes"
                    size="small"
                    secondary
                    @click="openAvailableUpdateNotes"
                  >
                    查看新版本内容
                  </NButton>
                  <NButton
                    v-if="!isUpdateDownloading && !isUpdateInstalling"
                    size="small"
                    :loading="checkingUpdate"
                    @click="handleCheckUpdate"
                  >
                    检查更新
                  </NButton>
                  <NButton
                    v-if="isUpdateDownloading"
                    size="small"
                    secondary
                    @click="handleCancelUpdateDownload"
                  >
                    取消下载
                  </NButton>
                  <NButton
                    v-else-if="isUpdateDownloaded && !updateStatus?.isPortable"
                    size="small"
                    type="primary"
                    :loading="isUpdateInstalling"
                    @click="handleQuitAndInstall"
                  >
                    {{ isUpdateInstalling ? '准备安装…' : `重启并安装 ${updateStatus?.latestVersion ?? ''}`.trim() }}
                  </NButton>
                  <NButton
                    v-else-if="updateStatus?.updateAvailable"
                    size="small"
                    type="primary"
                    @click="handleDownloadUpdate"
                  >
                    {{ updateStatus.isPortable ? `前往下载 ${updateStatus.latestVersion}` : updateStatus.stage === 'error' ? '重试下载' : `下载更新 ${updateStatus.latestVersion}` }}
                  </NButton>
                  <NButton
                    v-if="updateStatus?.stage === 'error' && updateStatus.releaseUrl"
                    size="small"
                    secondary
                    @click="handleOpenManualDownload"
                  >
                    浏览器手动下载
                  </NButton>
                </div>
              </div>

              <NProgress
                v-if="isUpdateDownloading"
                type="line"
                :percentage="updateStatus?.progressPercent ?? 0"
                :height="6"
                color="#E8923A"
              />
            </div>
          </NCard>
        </template>

        <AiModelSettingsSection
          v-else-if="activeSection === 'model' && hasPermission('settings:read')"
          variant="desktop"
        />

        <McpAccessSection
          v-else-if="activeSection === 'mcp' && hasPermission('settings:read')"
          variant="desktop"
        />

        <PluginsSection
          v-else-if="activeSection === 'plugins' && hasPermission('plugin:read')"
          variant="desktop"
        />
      </div>
    </div>

    <DesktopReleaseNotesModal
      v-model:show="releaseNotesModalOpen"
      :state="releaseNotesState"
      :loading="releaseNotesLoading"
      :preview-entry="previewUpdateNotes"
      @seen="handleReleaseNotesSeen"
    />

    <NModal
      v-model:show="showDataRootModal"
      preset="card"
      :title="dataRootModalMode === 'attach' ? '确认关联已有面板数据目录' : '确认迁移面板数据目录'"
      style="width: 500px; max-width: 94vw;"
    >
      <div class="space-y-3 text-sm">
        <div class="rounded border border-border/60 bg-black/20 p-3 text-xs space-y-1.5">
          <div>
            <span class="text-muted-foreground">{{ dataRootModalMode === 'attach' ? '当前目录：' : '原目录：' }}</span>
            <span class="font-mono break-all">{{ prefs?.dataRoot }}</span>
          </div>
          <div>
            <span class="text-muted-foreground">{{ dataRootModalMode === 'attach' ? '关联目录：' : '新目录：' }}</span>
            <span class="font-mono break-all text-amber-400">{{ pendingDataRoot }}</span>
          </div>
          <div v-if="dataRootModalMode === 'attach' && pendingDataRootInspect" class="pt-1 text-[#82d99d]">
            检测到有效面板数据库 · {{ pendingDataRootInspect.instanceCount }} 个世界目录
            <span v-if="pendingDataRootInspect.backupCount > 0"> · {{ pendingDataRootInspect.backupCount }} 个备份</span>
            <span v-if="pendingDataRootInspect.updatedAt" class="text-muted-foreground">
              （更新于 {{ new Date(pendingDataRootInspect.updatedAt).toLocaleString() }}）
            </span>
          </div>
        </div>
        <NCheckbox v-model:checked="syncWorldRootOnDataChange">
          同时将默认世界安装目录设为 <span class="font-mono text-xs">{{ suggestedSyncedWorldRoot }}</span>
        </NCheckbox>
        <p class="text-xs text-muted-foreground">
          {{
            dataRootModalMode === 'attach'
              ? '将短暂重启本地服务并直接接管该目录中的数据库与世界配置，不会覆盖或删除任何原文件。'
              : '迁移期间会短暂重启本地服务；数据库、备份、SteamCMD 与日志将复制到新目录，已有世界文件保留在原安装路径不动。'
          }}
        </p>
      </div>
      <template #footer>
        <div class="flex justify-end gap-2">
          <NButton :disabled="changingDataRoot" @click="showDataRootModal = false">
            取消
          </NButton>
          <NButton type="primary" :loading="changingDataRoot" @click="handleConfirmChangeDataRoot">
            {{ dataRootModalMode === 'attach' ? '确认关联并恢复' : '确认迁移' }}
          </NButton>
        </div>
      </template>
    </NModal>
  </div>
</template>
