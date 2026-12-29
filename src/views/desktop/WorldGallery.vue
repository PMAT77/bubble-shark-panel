<script setup lang="ts">
import {
  NAlert,
  NButton,
  NButtonGroup,
  NCard,
  NDropdown,
  NInput,
  NModal,
  NSelect,
  NSpin,
  NTag,
  useMessage,
} from 'naive-ui'
import type { DropdownOption } from 'naive-ui'
import { computed, h, inject, onBeforeUnmount, onMounted, ref } from 'vue'
import apiBackup from '@/api/modules/backup'
import apiCluster from '@/api/modules/cluster'
import apiInstance, { type InstanceConnectInfo, type InstanceItem } from '@/api/modules/instance'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import { getDesktopBridge } from '@/utils/desktop-bridge'
import {
  type ConnectCopyMode,
  extractConnectEndpoint,
  getAvailableConnectModes,
  getConnectModeMeta,
  resolveActiveConnectMode,
  resolveConnectCommand,
  resolveConnectEmptyHint,
} from '@/views/node/instance/connectCommand'
import type { LocalKleiSaveCandidate } from '../../../shared/contracts/desktop-ipc'
import { DESKTOP_WORKBENCH_REFRESH_KEY, persistLastActiveInstanceId } from './desktop-preferences'
import { DESKTOP_PATHS, desktopWorldLocation } from './desktop-routes'
import WorldEmptyIllustration from './components/WorldEmptyIllustration.vue'
import { getCurrentStartupFailure } from '@/views/node/instance/startupPresentation'
import {
  dismissStartupFailure,
  getStartupFailureSignature,
  isStartupFailureDismissed,
} from '@/views/node/instance/startupFailureDismissal'

defineOptions({
  name: 'DesktopWorldGallery',
})

const router = useRouter()
const message = useMessage()
const { auth: hasPermission } = useAppAuth()
const bridge = getDesktopBridge()
const refreshWorkbench = inject(DESKTOP_WORKBENCH_REFRESH_KEY, null)

const loading = ref(true)
const instances = ref<InstanceItem[]>([])
const connectMap = ref<Record<string, InstanceConnectInfo>>({})
const connectModeMap = ref<Record<string, ConnectCopyMode>>({})
const actionBusyId = ref<string | null>(null)
const keyword = ref('')
const dismissedStartupFailureSignatures = ref<Record<string, string>>({})

const showImportModal = ref(false)
const scanningSaves = ref(false)
const localSaves = ref<LocalKleiSaveCandidate[]>([])
const importTargetId = ref('')
const importingId = ref<string | null>(null)

const showTokenModal = ref(false)
const tokenTargetInstance = ref<InstanceItem | null>(null)
const tokenInput = ref('')
const savingToken = ref(false)

const showNetworkModal = ref(false)
const firewallAllowed = ref<boolean | null>(null)
const firewallBusy = ref(false)

let pollTimer: ReturnType<typeof setInterval> | null = null

const filteredInstances = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  const list = instances.value
  if (!kw) return list
  return list.filter(item => item.name.toLowerCase().includes(kw))
})

function resolveStatusTag(item: InstanceItem): { label: string, type: 'success' | 'warning' | 'error' | 'default' } {
  const failure = getCurrentStartupFailure(item)
  if (failure) return { label: failure.badge, type: failure.tone === 'error' ? 'error' : 'warning' }
  if (item.status === 'running') {
    return item.runtimeReadyAt
      ? { label: '运行中', type: 'success' }
      : { label: '启动加载中', type: 'warning' }
  }
  if (item.status === 'installing') return { label: '安装中', type: 'warning' }
  if (item.status === 'error') return { label: '异常', type: 'error' }
  if (item.status === 'pending_install') return { label: '待安装', type: 'default' }
  return { label: '已停止', type: 'default' }
}

function getVisibleStartupFailure(item: InstanceItem) {
  const signature = getStartupFailureSignature(item)
  if (!signature
    || dismissedStartupFailureSignatures.value[item.id] === signature
    || isStartupFailureDismissed(item)) return null
  return getCurrentStartupFailure(item)
}

function closeStartupFailure(item: InstanceItem) {
  const signature = getStartupFailureSignature(item)
  if (!signature) return
  dismissedStartupFailureSignatures.value = { ...dismissedStartupFailureSignatures.value, [item.id]: signature }
  dismissStartupFailure(item)
}

async function fetchGallery(silent = false) {
  if (!silent) loading.value = true
  try {
    const res = await apiInstance.getInstanceList()
    const list = (res.data ?? []) as InstanceItem[]
    instances.value = list

    if (!silent && list.length === 0 && bridge && sessionStorage.getItem('bspDesktopSkippedWizard') !== '1') {
      await router.replace(DESKTOP_PATHS.setup)
      return
    }

    const running = list.filter(i => i.status === 'running')
    const pairs = await Promise.all(
      running.map(async (item) => {
        try {
          const info = await apiInstance.getInstanceConnectInfo(item.id)
          return [item.id, info.data] as const
        }
        catch {
          return null
        }
      }),
    )
    const nextMap: Record<string, InstanceConnectInfo> = {}
    for (const pair of pairs) {
      if (pair) nextMap[pair[0]] = pair[1]
    }
    connectMap.value = nextMap
  }
  finally {
    loading.value = false
  }
}

onMounted(() => {
  void fetchGallery(false)
  pollTimer = setInterval(() => {
    void fetchGallery(true)
  }, 5000)
})

onBeforeUnmount(() => {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
})

async function handleToggleRun(item: InstanceItem) {
  if (!hasPermission('instance:lifecycle')) {
    message.error('当前账号缺少启停权限')
    return
  }
  actionBusyId.value = item.id
  try {
    if (item.status === 'running') {
      await apiInstance.stopInstance(item.id)
      message.success(`${item.name} 正在安全保存并停服`)
    }
    else {
      await apiInstance.startInstance(item.id, { autoAllocatePorts: true })
      message.success(`${item.name} 正在启动`)
    }
    await Promise.all([fetchGallery(true), refreshWorkbench?.()])
  }
  finally {
    actionBusyId.value = null
  }
}

function getActiveConnectMode(item: InstanceItem): ConnectCopyMode {
  return resolveActiveConnectMode(
    connectMap.value[item.id] ?? null,
    connectModeMap.value[item.id] ?? null,
    { gamePort: item.gamePort },
  )
}

function getConnectButtonLabel(item: InstanceItem): string {
  if (item.status !== 'running') return '复制直连'
  return `复制${getConnectModeMeta(getActiveConnectMode(item)).shortLabel}直连`
}

function getConnectOptions(item: InstanceItem): DropdownOption[] {
  const info = connectMap.value[item.id] ?? null
  const selectedMode = getActiveConnectMode(item)
  return getAvailableConnectModes().map((mode) => {
    const meta = getConnectModeMeta(mode)
    const command = resolveConnectCommand(info, mode, { gamePort: item.gamePort })
    const endpoint = extractConnectEndpoint(command)
    const isSelected = mode === selectedMode
    return {
      key: mode,
      disabled: !command,
      label: () => h(
        'div',
        { class: 'flex min-w-[208px] items-center justify-between gap-4 py-0.5' },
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
            { class: 'max-w-[140px] truncate font-mono text-[11px] opacity-65' },
            endpoint || resolveConnectEmptyHint(info, mode),
          ),
        ],
      ),
    }
  })
}

async function handleCopyConnect(item: InstanceItem, targetMode?: ConnectCopyMode) {
  let info: InstanceConnectInfo | null = connectMap.value[item.id] ?? null
  if (!info && item.status === 'running') {
    const res = await apiInstance.getInstanceConnectInfo(item.id).catch(() => null)
    if (res?.data) {
      info = res.data
      connectMap.value = { ...connectMap.value, [item.id]: res.data }
    }
  }
  const mode = targetMode ?? resolveActiveConnectMode(
    info,
    connectModeMap.value[item.id] ?? null,
    { gamePort: item.gamePort },
  )
  if (targetMode) {
    connectModeMap.value = { ...connectModeMap.value, [item.id]: mode }
  }
  const text = resolveConnectCommand(info, mode, { gamePort: item.gamePort })
  if (!text) {
    message.warning('世界启动就绪后可复制直连代码')
    return
  }
  const ok = await copyTextToClipboard(text)
  if (ok) {
    message.success(`已复制${getConnectModeMeta(mode).copyLabel}命令`)
  }
}

async function handleConnectSelect(key: string, item: InstanceItem) {
  if (key === 'local' || key === 'lan' || key === 'public') {
    await handleCopyConnect(item, key)
  }
}

async function openWorkbench(item: InstanceItem) {
  await persistLastActiveInstanceId(item.id)
  await router.push(desktopWorldLocation(item.id, 'overview'))
}

async function openConsole(item: InstanceItem) {
  await persistLastActiveInstanceId(item.id)
  await router.push(desktopWorldLocation(item.id, 'console'))
}

function primaryActionLabel(item: InstanceItem) {
  if (item.status === 'running') return '安全停服'
  const failure = getCurrentStartupFailure(item)
  return failure && failure.kind !== 'token_invalid' ? '重试启动' : '启动'
}

function getMoreOptions(item: InstanceItem) {
  return [
    { label: '导出云端迁移包', key: 'migration', disabled: !hasPermission('instance.migration:read') },
    { label: '备份与定时', key: 'backups', disabled: !hasPermission('backup:read') && !hasPermission('schedule:read') },
    { label: '打开存档与安装目录', key: 'folder', disabled: !bridge || !item.installPath },
    { label: '联机与防火墙诊断', key: 'network' },
  ]
}

async function handleMoreSelect(key: string, item: InstanceItem) {
  if (key === 'migration') {
    await persistLastActiveInstanceId(item.id)
    await router.push(desktopWorldLocation(item.id, 'overview', { tab: 'migration' }))
    return
  }
  if (key === 'backups') {
    await persistLastActiveInstanceId(item.id)
    await router.push(desktopWorldLocation(item.id, 'backups'))
    return
  }
  if (key === 'folder' && bridge && item.installPath) {
    await bridge.openPathInExplorer(item.installPath)
    return
  }
  if (key === 'network') {
    showNetworkModal.value = true
    firewallAllowed.value = null
    if (bridge) {
      const paths = instances.value.map(i => i.installPath).filter((p): p is string => Boolean(p))
      const status = await bridge.checkFirewallStatus(paths)
      firewallAllowed.value = status.allowed
    }
  }
}

async function openImportLocalModal(targetId?: string) {
  importTargetId.value = targetId || instances.value[0]?.id || ''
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
    message.warning('请先创建并安装一个游戏世界')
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
    await Promise.all([fetchGallery(true), refreshWorkbench?.()])
  }
  finally {
    importingId.value = null
  }
}

function openFixTokenModal(item: InstanceItem) {
  tokenTargetInstance.value = item
  tokenInput.value = ''
  showTokenModal.value = true
}

async function handleSaveFixedToken() {
  if (!hasPermission('room:write') || !tokenTargetInstance.value) {
    return
  }
  const trimmed = tokenInput.value.trim()
  if (!trimmed) {
    message.warning('请输入新的 Klei 令牌')
    return
  }
  savingToken.value = true
  try {
    const id = tokenTargetInstance.value.id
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
    await Promise.all([fetchGallery(true), refreshWorkbench?.()])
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
</script>

<template>
  <div class="mx-auto max-w-6xl space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-3">
        <h1 class="m-0 text-lg font-semibold text-[#F6EFE8]">
          全部世界总览
        </h1>
        <NInput
          v-if="instances.length > 0"
          v-model:value="keyword"
          clearable
          size="small"
          placeholder="筛选世界"
          class="w-44"
        />
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <NButton
          v-if="hasPermission('backup:import') && instances.length > 0"
          size="small"
          @click="openImportLocalModal()"
        >
          导入本机存档
        </NButton>
        <NButton v-if="hasPermission('instance:create')" size="small" type="primary" @click="router.push(DESKTOP_PATHS.setup)">
          + 新建世界
        </NButton>
      </div>
    </div>

    <div v-if="loading" class="flex justify-center py-20">
      <NSpin size="large" />
    </div>

    <div
      v-else-if="instances.length === 0"
      class="world-empty-stage flex flex-col items-center justify-center pt-6 pb-16 text-center"
    >
      <WorldEmptyIllustration />
      <p class="mt-4 mb-0 text-base font-medium tracking-wide text-[#E8DFD5]">
        尚未配置饥荒世界
      </p>
      <NButton
        v-if="hasPermission('instance:create')"
        class="mt-5"
        type="primary"
        @click="router.push(DESKTOP_PATHS.setup)"
      >
        开始引导创建
      </NButton>
    </div>

    <div v-else-if="filteredInstances.length === 0" class="flex flex-col items-center justify-center py-20 text-center">
      <p class="m-0 text-sm text-[#A99E93]">
        未找到匹配「{{ keyword.trim() }}」的世界
      </p>
      <NButton class="mt-4" size="small" @click="keyword = ''">
        清空筛选
      </NButton>
    </div>

    <div v-else class="world-grid">
      <NCard v-for="item in filteredInstances" :key="item.id" class="world-card">
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0">
            <div class="truncate text-base font-semibold text-[#F7EFE7] dst-emoji-text">
              {{ item.name }}
            </div>
            <div class="mt-1 text-xs text-[#9C8F82]">
              端口 {{ item.gamePort ?? 10999 }}
              <span v-if="connectMap[item.id]">
                · {{ connectMap[item.id]?.networkModeLabel }}
              </span>
            </div>
          </div>
          <NTag size="small" :type="resolveStatusTag(item).type">
            {{ resolveStatusTag(item).label }}
          </NTag>
        </div>

        <NAlert
          v-if="getVisibleStartupFailure(item)"
          :type="getVisibleStartupFailure(item)?.tone === 'error' ? 'error' : 'warning'"
          class="mt-3"
          closable
          @close="closeStartupFailure(item)"
        >
          <div class="space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-medium">{{ getVisibleStartupFailure(item)?.title }}</span>
              <NButton
                v-if="getVisibleStartupFailure(item)?.kind === 'token_invalid' && hasPermission('room:write')"
                size="tiny"
                type="warning"
                @click="openFixTokenModal(item)"
              >
                更新令牌
              </NButton>
              <NButton
                v-else-if="getVisibleStartupFailure(item)?.kind !== 'token_invalid' && hasPermission('instance.console:read')"
                size="tiny"
                @click="openConsole(item)"
              >
                查看控制台
              </NButton>
            </div>
            <p class="m-0 text-xs opacity-85">
              {{ getVisibleStartupFailure(item)?.message }}
            </p>
          </div>
        </NAlert>
        <div v-else-if="item.status !== 'stopped' && item.lastError && !getCurrentStartupFailure(item)" class="mt-3 truncate text-xs text-red-400" :title="item.lastError">
          {{ item.lastError }}
        </div>

        <div class="card-actions mt-4">
          <NButton size="small" type="primary" @click="openWorkbench(item)">
            进入工作台
          </NButton>
          <NButton
            v-if="hasPermission('instance:lifecycle')"
            size="small"
            :type="item.status === 'running' ? 'warning' : 'default'"
            :secondary="item.status === 'running'"
            :loading="actionBusyId === item.id"
            :disabled="item.status === 'installing'"
            @click="handleToggleRun(item)"
          >
            {{ primaryActionLabel(item) }}
          </NButton>
          <NButtonGroup size="small" class="shrink-0">
            <NButton class="whitespace-nowrap" :disabled="item.status !== 'running'" @click="handleCopyConnect(item)">
              {{ getConnectButtonLabel(item) }}
            </NButton>
            <NDropdown
              trigger="click"
              placement="bottom-end"
              :disabled="item.status !== 'running'"
              :options="getConnectOptions(item)"
              @select="k => handleConnectSelect(String(k), item)"
            >
              <NButton
                class="!px-1.5"
                :disabled="item.status !== 'running'"
                aria-label="切换直连命令类型"
              >
                <FaIcon name="i-lucide:chevron-down" class="size-3.5" />
              </NButton>
            </NDropdown>
          </NButtonGroup>
          <NDropdown trigger="click" :options="getMoreOptions(item)" @select="k => handleMoreSelect(String(k), item)">
            <NButton size="small" quaternary>
              更多
            </NButton>
          </NDropdown>
        </div>
      </NCard>
    </div>

    <!-- 导入本机存档弹窗 -->
    <NModal
      v-model:show="showImportModal"
      preset="card"
      title="导入本机客户端存档"
      style="width: 520px; max-width: 94vw;"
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

    <!-- 更新失效令牌弹窗 -->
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

    <!-- 联机与防火墙说明弹窗 -->
    <NModal v-model:show="showNetworkModal" preset="card" title="联机与 Windows 防火墙" style="width: 460px; max-width: 94vw;">
      <div class="space-y-3 text-sm text-[#D6CBC0]">
        <div>公开大厅、好友通过 Steam 加入需确保 Windows 防火墙已放行游戏服务端入站 UDP 流量。</div>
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
  </div>
</template>

<style scoped>
.world-empty-stage {
  min-height: calc(var(--g-main-content-height, 620px) - 108px);
}

.world-empty-stage:hover :deep(.portal-halo),
.world-empty-stage:focus-within :deep(.portal-halo) {
  opacity: 1;
}

.world-empty-stage:hover :deep(.portal-inner-glow),
.world-empty-stage:focus-within :deep(.portal-inner-glow) {
  opacity: 1;
}

@media (prefers-reduced-motion: no-preference) {
  .world-empty-stage:hover :deep(.portal-spark),
  .world-empty-stage:focus-within :deep(.portal-spark) {
    transform: scale(1.12);
  }
}

.world-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 14px;
}

.world-card {
  border-color: #2e2822;
  background: #1f1b17;
}

.card-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
</style>
