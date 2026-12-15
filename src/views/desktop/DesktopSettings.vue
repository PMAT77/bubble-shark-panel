<script setup lang="ts">
import {
  NAlert,
  NButton,
  NCard,
  NCollapseTransition,
  NInput,
  NInputNumber,
  NSwitch,
  NTabPane,
  NTabs,
  NTag,
  useMessage,
} from 'naive-ui'
import { computed, inject, onMounted, ref } from 'vue'
import apiInstance, { type InstanceItem } from '@/api/modules/instance'
import apiSystem, { type DesktopNetworkSettings } from '@/api/modules/system'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import { getDesktopBridge, isDesktopShell } from '@/utils/desktop-bridge'
import { keyboardTabProps } from '@/utils/keyboardTab'
import MembersSection from '@/views/system/MembersSection.vue'
import RolesSection from '@/views/system/RolesSection.vue'
import type {
  DesktopPreferencesSnapshot,
  DesktopReleaseNotesState,
  DesktopUpdateStatus,
  ReleaseNoteVersionEntry,
} from '../../../shared/contracts/desktop-ipc'
import DesktopReleaseNotesModal from './DesktopReleaseNotesModal.vue'
import { DESKTOP_WORKBENCH_REFRESH_KEY } from './desktop-preferences'

defineOptions({
  name: 'DesktopSettings',
})

const message = useMessage()
const { auth: hasPermission } = useAppAuth()
const bridge = getDesktopBridge()
const desktopShell = isDesktopShell()
const refreshWorkbench = inject(DESKTOP_WORKBENCH_REFRESH_KEY, null)

const loading = ref(false)
const savingLan = ref(false)
const restarting = ref(false)
const lanError = ref('')
const restartRequired = ref(false)

const networkSettings = ref<DesktopNetworkSettings | null>(null)
const lanAccessEnabled = ref(false)
const lanPort = ref(8888)
const newPassword = ref('')

const prefs = ref<DesktopPreferencesSnapshot | null>(null)
const detectedProxy = ref<string | null>(null)
const savingWorldRoot = ref(false)
const savingPrefs = ref(false)

const firewallAllowed = ref<boolean | null>(null)
const firewallMissingCount = ref(0)
const firewallBusy = ref(false)

const updateStatus = ref<DesktopUpdateStatus | null>(null)
const checkingUpdate = ref(false)
const installingUpdate = ref(false)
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
})

async function handleSaveLanSettings() {
  if (!hasPermission('settings:write')) return
  savingLan.value = true
  lanError.value = ''
  try {
    const trimmedPassword = newPassword.value.trim()
    const res = await apiSystem.saveDesktopNetworkSettings({
      lanAccessEnabled: lanAccessEnabled.value,
      port: lanPort.value,
      ...(trimmedPassword ? { newPassword: trimmedPassword } : {}),
    })
    networkSettings.value = res.data
    restartRequired.value = Boolean(res.data.restartRequired)
    newPassword.value = ''
    message.success(trimmedPassword ? '局域网设置与管理员密码已保存' : '局域网设置已保存')
    await refreshWorkbench?.()
  }
  catch (err) {
    lanError.value = err instanceof Error ? err.message : '保存局域网设置失败'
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

async function handleCheckUpdate() {
  if (!bridge || checkingUpdate.value) return
  checkingUpdate.value = true
  try {
    updateStatus.value = await bridge.checkAppUpdate()
  }
  finally {
    checkingUpdate.value = false
  }
}

async function handleInstallUpdate() {
  if (!bridge || installingUpdate.value) return
  installingUpdate.value = true
  try {
    await bridge.downloadAndInstallUpdate()
  }
  finally {
    installingUpdate.value = false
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
  <div class="mx-auto max-w-4xl space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h1 class="m-0 text-lg font-semibold text-[#F6EFE8]">
          桌面设置
        </h1>
        <p class="mt-0.5 text-xs text-[#A99E93]">
          局域网共享、默认世界安装目录、系统代理与桌面运行选项
        </p>
      </div>
      <NTag v-if="bridge" size="small" :bordered="false">
        {{ bridge.isPortable ? '便携版' : '安装版' }} · v{{ bridge.version }}
      </NTag>
    </div>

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
              {{ networkSettings?.lanAccessEnabled ? `当前监听：0.0.0.0:${networkSettings.port}` : '默认仅限本机 127.0.0.1 访问，局域网设备不可连接' }}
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
              v-model:value="lanPort"
              :min="1024"
              :max="65535"
              class="w-full"
              :disabled="!hasPermission('settings:write') || savingLan"
            />
          </div>

          <div v-if="!networkSettings?.hasCustomPassword || networkSettings?.lanAccessEnabled">
            <label class="mb-1 block text-xs text-muted-foreground">
              {{ !networkSettings?.hasCustomPassword ? '设置管理员密码（首次开启局域网必填）' : '修改管理员密码（可选，留空保持不变）' }}
            </label>
            <NInput
              v-model:value="newPassword"
              type="password"
              show-password-on="click"
              :disabled="!hasPermission('settings:write') || savingLan"
              :placeholder="!networkSettings?.hasCustomPassword ? '至少 8 位，包含大小写字母、数字与特殊字符' : '输入新密码以随时重置管理员密码'"
            />
          </div>
        </div>

        <NAlert v-if="lanError" type="error" :bordered="false">
          {{ lanError }}
        </NAlert>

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
        <NButton size="tiny" secondary>
          {{ subAccountsExpanded ? '收起 ▲' : '展开 ▼' }}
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
          </div>
          <NButton size="small" :disabled="!prefs?.dataRoot" @click="handleOpenDataRoot">
            打开当前数据目录
          </NButton>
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
              仅作为新建世界向导的默认安装根路径，不会影响现有数据库、已有世界或 SteamCMD。
            </div>
          </div>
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

    <!-- 5. 桌面端版本与更新 -->
    <NCard v-if="bridge" title="桌面客户端更新" size="small">
      <div class="flex flex-wrap items-center justify-between gap-3 text-sm">
        <div>
          <div>当前版本：v{{ bridge.version }}</div>
          <div v-if="updateStatus?.error" class="mt-0.5 text-xs text-amber-400">
            {{ updateStatus.error }}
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
          <NButton size="small" :loading="checkingUpdate" @click="handleCheckUpdate">
            检查更新
          </NButton>
          <NButton
            v-if="updateStatus?.updateAvailable"
            size="small"
            type="primary"
            :loading="installingUpdate"
            @click="handleInstallUpdate"
          >
            {{ updateStatus.isPortable ? `前往下载 ${updateStatus.latestVersion}` : `下载并安装 ${updateStatus.latestVersion}` }}
          </NButton>
        </div>
      </div>
    </NCard>

    <DesktopReleaseNotesModal
      v-model:show="releaseNotesModalOpen"
      :state="releaseNotesState"
      :loading="releaseNotesLoading"
      :preview-entry="previewUpdateNotes"
      @seen="handleReleaseNotesSeen"
    />
  </div>
</template>
