<script setup lang="ts">
import {
  darkTheme,
  NAlert,
  NButton,
  NCard,
  NConfigProvider,
  NDropdown,
  NEmpty,
  NInput,
  NModal,
  NSpin,
  NTag,
  useMessage,
} from 'naive-ui'
import apiBackup from '@/api/modules/backup'
import apiCluster from '@/api/modules/cluster'
import apiInstance, { type InstanceConnectInfo, type InstanceItem } from '@/api/modules/instance'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import { getDesktopBridge } from '@/utils/desktop-bridge'
import { FRONTEND_ROUTE_PATHS } from '../../../shared/constants/frontend-routes'
import type { LocalKleiSaveCandidate } from '../../../shared/contracts/desktop-ipc'

defineOptions({
  name: 'DesktopWorldGallery',
})

const router = useRouter()
const message = useMessage()
const { auth: hasPermission } = useAppAuth()
const bridge = getDesktopBridge()

const loading = ref(true)
const instances = ref<InstanceItem[]>([])
const connectMap = ref<Record<string, InstanceConnectInfo>>({})
const actionBusyId = ref<string | null>(null)
const keyword = ref('')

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

const themeOverrides = {
  common: {
    primaryColor: '#E8923A',
    primaryColorHover: '#F3A14C',
    primaryColorPressed: '#CF7E28',
    cardColor: '#1E1A16',
    modalColor: '#1E1A16',
    bodyColor: '#161412',
  },
}

const filteredInstances = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  const list = instances.value
  if (!kw) return list
  return list.filter(item => item.name.toLowerCase().includes(kw))
})

function isTokenInvalidError(item: InstanceItem): boolean {
  const err = item.lastError ?? ''
  return err.includes('DST_CLUSTER_TOKEN_INVALID') || /令牌无效|Invalid cluster token|E_INVALID_TOKEN/i.test(err)
}

function resolveStatusTag(item: InstanceItem): { label: string, type: 'success' | 'warning' | 'error' | 'default' } {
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

async function fetchGallery(silent = false) {
  if (!silent) loading.value = true
  try {
    const res = await apiInstance.getInstanceList()
    const list = (res.data ?? []) as InstanceItem[]
    instances.value = list

    if (!silent && list.length === 0 && bridge && sessionStorage.getItem('bspDesktopSkippedWizard') !== '1') {
      await router.replace('/desktop/setup')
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
    await fetchGallery(true)
  }
  finally {
    actionBusyId.value = null
  }
}

async function handleCopyConnect(item: InstanceItem) {
  const info = connectMap.value[item.id]
  const text = info?.command || info?.localCommand || (item.gamePort ? `c_connect("127.0.0.1", ${item.gamePort})` : '')
  if (!text) {
    message.warning('世界启动就绪后可复制直连代码')
    return
  }
  const ok = await copyTextToClipboard(text)
  if (ok) {
    message.success('已复制控制台直连代码')
  }
}

function openRoomManagement(item: InstanceItem) {
  void router.push(`/games/dst/rooms/${item.id}/settings`)
}

function getMoreOptions(item: InstanceItem) {
  return [
    { label: '实例控制台与详情', key: 'detail' },
    { label: '导出云端迁移包', key: 'export', disabled: !hasPermission('backup:read') },
    { label: '打开存档与安装目录', key: 'folder', disabled: !bridge || !item.installPath },
    { label: '联机与防火墙诊断', key: 'network' },
  ]
}

async function handleMoreSelect(key: string, item: InstanceItem) {
  if (key === 'detail') {
    await router.push(`/node/instance/detail/${item.id}`)
    return
  }
  if (key === 'export') {
    await router.push({ path: FRONTEND_ROUTE_PATHS.opsBackups, query: { instanceId: item.id } })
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
    await fetchGallery(true)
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
    await fetchGallery(true)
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
  <NConfigProvider :theme="darkTheme" :theme-overrides="themeOverrides">
    <div class="gallery-shell">
      <header class="gallery-header">
        <div class="flex items-center gap-3">
          <span class="flame-badge">
            <FaIcon name="i-lucide:flame" class="text-lg text-[#E8923A]" />
          </span>
          <h1 class="m-0 text-lg font-semibold text-[#F6EFE8]">
            世界画廊
          </h1>
          <NInput v-model:value="keyword" clearable size="small" placeholder="筛选世界" class="w-44" />
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <NButton size="small" @click="router.push('/desktop/setup')">
            新建世界向导
          </NButton>
          <NButton
            v-if="hasPermission('backup:import') && instances.length > 0"
            size="small"
            @click="openImportLocalModal()"
          >
            导入本机存档
          </NButton>
          <NButton size="small" secondary @click="router.push(FRONTEND_ROUTE_PATHS.dstRooms)">
            高级管理面板
          </NButton>
          <NButton size="small" quaternary @click="router.push(FRONTEND_ROUTE_PATHS.systemSettings)">
            系统设置
          </NButton>
        </div>
      </header>

      <main class="gallery-main">
        <div v-if="loading" class="flex justify-center py-20">
          <NSpin size="large" />
        </div>

        <div v-else-if="filteredInstances.length === 0" class="py-20">
          <NEmpty description="尚未配置饥荒世界">
            <template #extra>
              <NButton type="primary" @click="router.push('/desktop/setup')">
                开始引导创建
              </NButton>
            </template>
          </NEmpty>
        </div>

        <div v-else class="world-grid">
          <NCard v-for="item in filteredInstances" :key="item.id" class="world-card">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <div class="text-base font-semibold text-[#F7EFE7] truncate">
                  {{ item.name }}
                </div>
                <div class="text-xs text-[#9C8F82] mt-1">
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

            <NAlert v-if="isTokenInvalidError(item)" type="warning" class="mt-3">
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs">Klei 服务器令牌已失效</span>
                <NButton v-if="hasPermission('room:write')" size="tiny" type="warning" @click="openFixTokenModal(item)">
                  更新令牌
                </NButton>
              </div>
            </NAlert>
            <div v-else-if="item.lastError" class="mt-3 text-xs text-red-400 truncate" :title="item.lastError">
              {{ item.lastError }}
            </div>

            <div class="card-actions mt-4">
              <NButton
                v-if="hasPermission('instance:lifecycle')"
                size="small"
                :type="item.status === 'running' ? 'warning' : 'primary'"
                :loading="actionBusyId === item.id"
                :disabled="item.status === 'installing'"
                @click="handleToggleRun(item)"
              >
                {{ item.status === 'running' ? '安全停服' : '启动' }}
              </NButton>
              <NButton size="small" :disabled="item.status !== 'running'" @click="handleCopyConnect(item)">
                复制直连
              </NButton>
              <NButton size="small" secondary @click="openRoomManagement(item)">
                管理
              </NButton>
              <NDropdown trigger="click" :options="getMoreOptions(item)" @select="k => handleMoreSelect(String(k), item)">
                <NButton size="small" quaternary>
                  更多
                </NButton>
              </NDropdown>
            </div>
          </NCard>
        </div>
      </main>

      <!-- 导入本机存档弹窗 -->
      <NModal v-model:show="showImportModal" preset="card" title="导入本机客户端存档" style="width: 520px;">
        <div v-if="scanningSaves" class="flex justify-center py-8">
          <NSpin />
        </div>
        <div v-else-if="localSaves.length === 0" class="text-sm text-[#A5988B] py-4">
          未在文档或 OneDrive 目录检测到本机 Klei 存档。
        </div>
        <div v-else class="space-y-2 max-h-80 overflow-y-auto">
          <div v-for="save in localSaves" :key="save.id" class="flex items-center justify-between gap-3 p-2.5 rounded border border-[#322B24]">
            <div class="min-w-0">
              <div class="text-sm font-medium truncate">
                {{ save.clusterName || save.clusterDirName }}
              </div>
              <div class="text-xs text-[#9E9184] truncate">
                {{ save.sourceLabel }} · {{ save.hasCaves ? '地面+洞穴' : '仅地面' }} · {{ save.modCount }} Mod
              </div>
            </div>
            <NButton
              v-if="hasPermission('backup:import')"
              size="small"
              type="primary"
              :loading="importingId === save.id"
              @click="handleImportSave(save)"
            >
              导入
            </NButton>
          </div>
        </div>
      </NModal>

      <!-- 更新失效令牌弹窗 -->
      <NModal v-model:show="showTokenModal" preset="card" title="更新 Klei 服务器令牌" style="width: 440px;">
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
      <NModal v-model:show="showNetworkModal" preset="card" title="联机与 Windows 防火墙" style="width: 460px;">
        <div class="space-y-3 text-sm text-[#D6CBC0]">
          <div>公开大厅、好友通过 Steam 加入需确保 Windows 防火墙已放行游戏服务端入站 UDP 流量。</div>
          <div class="flex items-center justify-between p-3 rounded border border-[#322B24] bg-[#161311]">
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
  </NConfigProvider>
</template>

<style scoped>
.gallery-shell {
  min-height: 100vh;
  background: radial-gradient(circle at 30% 10%, #241d17 0%, #161412 68%);
  color: #f3ede6;
}

.gallery-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 24px;
  border-bottom: 1px solid #2b251f;
  background: rgba(24, 21, 18, 0.9);
}

.flame-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 9px;
  background: rgba(232, 146, 58, 0.16);
}

.gallery-main {
  max-width: 1200px;
  margin: 0 auto;
  padding: 24px;
}

.world-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(310px, 1fr));
  gap: 16px;
}

.world-card {
  border-color: #322b24;
  background: #1d1916;
}

.card-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
</style>
