<script setup lang="ts">
import { NAlert, NButton, NInput, NInputNumber, NSwitch, NTag, useMessage } from 'naive-ui'
import AdminSettingsSection from '@/components/AdminSettingsSection.vue'
import apiSystem, { type DesktopNetworkSettings } from '@/api/modules/system'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import { getDesktopBridge, isDesktopShell } from '@/utils/desktop-bridge'
import type { DesktopUpdateStatus } from '../../../shared/contracts/desktop-ipc'

defineOptions({
  name: 'DesktopNetworkSection',
})

const message = useMessage()
const { auth: hasPermission } = useAppAuth()
const bridge = getDesktopBridge()
const visible = isDesktopShell()

const loading = ref(false)
const saving = ref(false)
const restarting = ref(false)
const settings = ref<DesktopNetworkSettings | null>(null)
const lanAccessEnabled = ref(false)
const lanPort = ref<number>(8888)
const newPassword = ref('')
const restartRequired = ref(false)
const saveError = ref('')

const followSystemProxy = ref(true)
const detectedProxy = ref<string | null>(null)
const updateStatus = ref<DesktopUpdateStatus | null>(null)
const checkingUpdate = ref(false)
const downloadingUpdate = ref(false)
const installingUpdate = ref(false)
let unsubscribeUpdateStatus: (() => void) | null = null

const isUpdateDownloading = computed(() =>
  Boolean(downloadingUpdate.value || updateStatus.value?.stage === 'downloading' || updateStatus.value?.downloading),
)
const isUpdateDownloaded = computed(() =>
  Boolean(updateStatus.value?.stage === 'downloaded' || updateStatus.value?.downloaded),
)
const isUpdateInstalling = computed(() =>
  Boolean(installingUpdate.value || updateStatus.value?.stage === 'installing'),
)

async function loadDesktopControls() {
  if (!visible || !hasPermission('settings:read')) return
  loading.value = true
  try {
    const [netRes, proxyRes] = await Promise.all([
      apiSystem.getDesktopNetworkSettings(),
      bridge?.getSystemProxyStatus() ?? Promise.resolve(null),
    ])
    settings.value = netRes.data
    lanAccessEnabled.value = netRes.data.lanAccessEnabled
    lanPort.value = netRes.data.port || 8888
    restartRequired.value = Boolean(netRes.data.restartRequired)
    if (proxyRes) {
      followSystemProxy.value = proxyRes.followSystem
      detectedProxy.value = proxyRes.detectedProxy
    }
  }
  catch {
    // 非桌面运行时忽略
  }
  finally {
    loading.value = false
  }
}

onMounted(() => {
  void loadDesktopControls()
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

async function handleSaveDesktopNetwork() {
  if (!hasPermission('settings:write')) return
  saving.value = true
  saveError.value = ''
  try {
    const res = await apiSystem.saveDesktopNetworkSettings({
      lanAccessEnabled: lanAccessEnabled.value,
      port: lanPort.value,
      ...(newPassword.value.trim() ? { newPassword: newPassword.value.trim() } : {}),
    })
    settings.value = res.data
    restartRequired.value = Boolean(res.data.restartRequired)
    newPassword.value = ''
    message.success('局域网设置已保存')
  }
  catch (err) {
    saveError.value = err instanceof Error ? err.message : '保存局域网设置失败'
  }
  finally {
    saving.value = false
  }
}

async function handleRestartBackend() {
  if (!bridge) return
  restarting.value = true
  try {
    const res = await bridge.restartBackend()
    if (res.ok) {
      restartRequired.value = false
      message.success('本地服务已重启')
      await loadDesktopControls()
    }
    else if (res.error) {
      message.error(res.error)
    }
  }
  finally {
    restarting.value = false
  }
}

async function handleToggleProxy(next: boolean) {
  followSystemProxy.value = next
  if (!bridge) return
  await bridge.setFollowSystemProxy(next)
  const proxy = await bridge.getSystemProxyStatus()
  detectedProxy.value = proxy.detectedProxy
}

async function handleCheckDesktopUpdate() {
  if (!bridge || checkingUpdate.value) return
  checkingUpdate.value = true
  try {
    updateStatus.value = await bridge.checkAppUpdate()
    if (updateStatus.value?.error) {
      message.warning(updateStatus.value.error)
    }
  }
  catch (err) {
    message.error(err instanceof Error ? err.message : '检查桌面端更新失败')
  }
  finally {
    checkingUpdate.value = false
  }
}

async function handleDownloadDesktopUpdate() {
  if (!bridge || isUpdateDownloading.value) return
  if (updateStatus.value?.isPortable) {
    await handleOpenDesktopReleasePage()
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
        message.success(`新版本 v${next.latestVersion ?? ''} 已下载完成`)
      }
    }
    else {
      await bridge.downloadAndInstallUpdate()
    }
  }
  catch (err) {
    message.error(err instanceof Error ? err.message : '下载桌面端更新失败')
  }
  finally {
    downloadingUpdate.value = false
  }
}

async function handleCancelDesktopDownload() {
  if (!bridge?.cancelAppUpdateDownload) return
  try {
    updateStatus.value = await bridge.cancelAppUpdateDownload()
    message.info('已取消更新下载')
  }
  catch (err) {
    message.error(err instanceof Error ? err.message : '取消下载失败')
  }
}

async function handleQuitAndInstallDesktopUpdate() {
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

async function handleOpenDesktopReleasePage() {
  if (!bridge) return
  const url = updateStatus.value?.releaseUrl || 'https://github.com/PMAT77/bubble-shark-panel/releases/latest'
  try {
    await bridge.openExternalUrl(url)
  }
  catch (err) {
    message.error(err instanceof Error ? err.message : '打开下载页面失败')
  }
}

async function copyLanUrl(url: string) {
  if (await copyTextToClipboard(url)) {
    message.success('已复制访问地址')
  }
}
</script>

<template>
  <AdminSettingsSection v-if="visible" title="桌面局域网共享与更新">
    <div class="space-y-4">
      <div class="flex items-center justify-between max-w-md">
        <span class="text-sm">允许局域网设备访问面板</span>
        <NSwitch
          v-model:value="lanAccessEnabled"
          aria-label="允许局域网设备访问面板"
          :disabled="!hasPermission('settings:write') || loading || saving"
        />
      </div>

      <div v-if="lanAccessEnabled" class="space-y-3 max-w-md">
        <div>
          <label class="text-xs text-muted-foreground block mb-1">固定访问端口</label>
          <NInputNumber
            v-model:value="lanPort"
            :min="1024"
            :max="65535"
            :disabled="!hasPermission('settings:write') || saving"
          />
        </div>

        <div v-if="!settings?.hasCustomPassword">
          <label class="text-xs text-muted-foreground block mb-1">设置管理员密码（首次开启局域网访问必填）</label>
          <NInput
            v-model:value="newPassword"
            type="password"
            show-password-on="click"
            placeholder="至少 8 位，包含字母和数字"
          />
        </div>
      </div>

      <NAlert v-if="saveError" type="error" class="max-w-md">
        {{ saveError }}
      </NAlert>

      <div v-if="hasPermission('settings:write')" class="flex flex-wrap gap-2">
        <NButton type="primary" size="small" :loading="saving" @click="handleSaveDesktopNetwork">
          保存局域网设置
        </NButton>
        <NButton v-if="restartRequired" size="small" type="warning" :loading="restarting" @click="handleRestartBackend">
          立即重启本地服务
        </NButton>
      </div>

      <div v-if="settings?.lanAccessEnabled && settings.lanAddresses.length > 0" class="flex flex-wrap items-center gap-2 text-xs">
        <span class="text-muted-foreground">局域网地址：</span>
        <NTag
          v-for="addr in settings.lanAddresses"
          :key="addr"
          size="small"
          class="cursor-pointer"
          @click="copyLanUrl(`http://${addr}:${settings.port}`)"
        >
          http://{{ addr }}:{{ settings.port }}
        </NTag>
      </div>

      <div class="flex items-center justify-between max-w-md pt-2 border-t border-border/50">
        <div class="flex items-center gap-2 text-sm">
          <span>跟随 Windows 系统代理</span>
          <NTag size="small">
            {{ detectedProxy || '直连' }}
          </NTag>
        </div>
        <NSwitch
          :value="followSystemProxy"
          :disabled="!hasPermission('settings:write')"
          @update:value="handleToggleProxy"
        />
      </div>

      <div class="flex flex-wrap items-center gap-2 pt-2">
        <NButton
          v-if="!isUpdateDownloading && !isUpdateInstalling"
          size="small"
          :loading="checkingUpdate"
          @click="handleCheckDesktopUpdate"
        >
          检查桌面端更新
        </NButton>
        <NButton
          v-if="isUpdateDownloading"
          size="small"
          secondary
          @click="handleCancelDesktopDownload"
        >
          取消下载（{{ updateStatus?.progressPercent ?? 0 }}%）
        </NButton>
        <NButton
          v-else-if="isUpdateDownloaded && !updateStatus?.isPortable"
          size="small"
          type="primary"
          :loading="isUpdateInstalling"
          @click="handleQuitAndInstallDesktopUpdate"
        >
          {{ isUpdateInstalling ? '准备安装…' : `重启并安装 ${updateStatus?.latestVersion ?? ''}`.trim() }}
        </NButton>
        <NButton
          v-else-if="updateStatus?.updateAvailable"
          size="small"
          type="primary"
          @click="handleDownloadDesktopUpdate"
        >
          {{ updateStatus.isPortable ? `前往下载 ${updateStatus.latestVersion}` : updateStatus.stage === 'error' ? '重试下载' : `下载更新 ${updateStatus.latestVersion}` }}
        </NButton>
        <NButton
          v-if="updateStatus?.stage === 'error' && updateStatus.releaseUrl"
          size="small"
          secondary
          @click="handleOpenDesktopReleasePage"
        >
          浏览器手动下载
        </NButton>
        <span v-else-if="isUpdateDownloaded" class="text-xs text-emerald-500">
          v{{ updateStatus?.latestVersion }} 已下载完成，等待重启安装
        </span>
        <span v-else-if="updateStatus && !updateStatus.checking && !updateStatus.error && !updateStatus.updateAvailable" class="text-xs text-muted-foreground">
          已是最新版本 ({{ updateStatus.currentVersion }})
        </span>
        <span v-else-if="updateStatus?.error" class="text-xs text-amber-500">
          {{ updateStatus.error }}
        </span>
      </div>
    </div>
  </AdminSettingsSection>
</template>
