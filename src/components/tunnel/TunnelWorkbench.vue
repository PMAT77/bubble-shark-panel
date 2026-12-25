<script setup lang="ts">
import { NButton, NSpin, useMessage } from 'naive-ui'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type {
  TunnelAssetStatus,
  TunnelConfigPayload,
  TunnelSharePayload,
  TunnelStatusSnapshot,
} from '../../../shared/contracts/tunnel'
import apiTunnel from '@/api/modules/tunnel'
import { apiErrorMessage } from '@/utils/apiErrorMessage'
import TunnelAssetModal from './TunnelAssetModal.vue'
import TunnelHostView from './TunnelHostView.vue'
import TunnelJoinView from './TunnelJoinView.vue'
import TunnelShareModal from './TunnelShareModal.vue'

defineOptions({
  name: 'TunnelWorkbench',
})

const props = withDefaults(defineProps<{
  variant?: 'desktop' | 'web'
  initialMode?: 'host' | 'join'
  installPaths?: string[]
}>(), {
  variant: 'desktop',
  initialMode: 'host',
  installPaths: () => [],
})

const emit = defineEmits<{
  (e: 'open-ai'): void
}>()

const message = useMessage()
const { auth: hasPermission } = useAppAuth()
const isDesktop = computed(() => props.variant === 'desktop')
const canRead = computed(() => hasPermission('tunnel:read'))
const canManage = computed(() => hasPermission('tunnel:manage'))
const canEnablePlugin = computed(() => hasPermission('plugin:manage') && hasPermission('tunnel:manage'))

const mode = ref<'host' | 'join'>(props.initialMode)
const modeInitializedByStatus = ref(false)
const loading = ref(true)
const busy = ref(false)
const enabling = ref(false)
const snapshot = ref<TunnelStatusSnapshot | null>(null)

const shareVisible = ref(false)
const shareLoading = ref(false)
const sharePayload = ref<TunnelSharePayload | null>(null)
const assetVisible = ref(false)
const pendingAfterAsset = ref<
  | { kind: 'host', config?: Partial<TunnelConfigPayload> }
  | { kind: 'guest', code: string }
  | null
>(null)

let pollTimer: ReturnType<typeof setInterval> | null = null

watch(() => props.initialMode, (next) => {
  mode.value = next
})

watch(assetVisible, (visible) => {
  if (!visible && !snapshot.value?.asset.ready) {
    pendingAfterAsset.value = null
  }
})

async function fetchStatus(silent = false) {
  if (!canRead.value) {
    loading.value = false
    return
  }
  if (!silent) loading.value = true
  try {
    const res = await apiTunnel.getTunnelStatus()
    snapshot.value = res.data
    if (!modeInitializedByStatus.value) {
      modeInitializedByStatus.value = true
      if (res.data.role === 'guest') {
        mode.value = 'join'
      }
    }
  }
  catch (err) {
    if (!silent) {
      message.error(apiErrorMessage(err, '读取联机状态失败'))
    }
  }
  finally {
    loading.value = false
  }
}

async function handleEnablePlugin() {
  if (!canEnablePlugin.value || enabling.value) return
  enabling.value = true
  try {
    await apiTunnel.enableTunnelPlugin()
    message.success('外网联机插件已启用')
    await fetchStatus(false)
  }
  catch (err) {
    message.error(apiErrorMessage(err, '启用插件失败'))
  }
  finally {
    enabling.value = false
  }
}

function ensureAssetReady(): boolean {
  if (!snapshot.value?.asset.ready) {
    assetVisible.value = true
    return false
  }
  return true
}

async function handleStartHost(config?: Partial<TunnelConfigPayload>) {
  if (!ensureAssetReady()) {
    pendingAfterAsset.value = { kind: 'host', config }
    return
  }
  if (busy.value) return
  busy.value = true
  try {
    const res = await apiTunnel.startTunnelHost(config)
    snapshot.value = res.data
    message.success('组网房间已开启')
  }
  catch (err) {
    message.error(apiErrorMessage(err, '开启联机失败'))
  }
  finally {
    busy.value = false
  }
}

async function handleStopHost() {
  if (busy.value) return
  busy.value = true
  try {
    const res = await apiTunnel.stopTunnelHost()
    snapshot.value = res.data
    message.info('已停止联机')
  }
  catch (err) {
    message.error(apiErrorMessage(err, '停止联机失败'))
  }
  finally {
    busy.value = false
  }
}

async function handleSaveConfig(config: Partial<TunnelConfigPayload>) {
  if (busy.value) return
  busy.value = true
  try {
    const res = await apiTunnel.saveTunnelConfig(config)
    snapshot.value = res.data
    message.success('联机设置已保存')
  }
  catch (err) {
    message.error(apiErrorMessage(err, '保存配置失败'))
  }
  finally {
    busy.value = false
  }
}

async function handleOpenShare() {
  if (!canManage.value) {
    message.warning('仅拥有联机管理权限的成员可查看完整房间码')
    return
  }
  shareVisible.value = true
  shareLoading.value = true
  try {
    const res = await apiTunnel.getTunnelSharePayload()
    sharePayload.value = res.data
  }
  catch (err) {
    message.error(apiErrorMessage(err, '获取分享参数失败'))
    shareVisible.value = false
  }
  finally {
    shareLoading.value = false
  }
}

async function handleRotateCode() {
  try {
    const res = await apiTunnel.rotateTunnelRoomCode()
    sharePayload.value = res.data.share
    snapshot.value = res.data.status
    message.success('已刷新房间码，旧码已失效')
  }
  catch (err) {
    message.error(apiErrorMessage(err, '刷新房间码失败'))
  }
}

async function handleGuestConnect(code: string) {
  if (!ensureAssetReady()) {
    pendingAfterAsset.value = { kind: 'guest', code }
    return
  }
  if (busy.value) return
  busy.value = true
  try {
    const res = await apiTunnel.connectTunnelGuest({ code })
    snapshot.value = res.data
    message.success('正在接入好友房间…')
  }
  catch (err) {
    message.error(apiErrorMessage(err, '加入房间失败'))
  }
  finally {
    busy.value = false
  }
}

async function handleGuestDisconnect() {
  if (busy.value) return
  busy.value = true
  try {
    const res = await apiTunnel.disconnectTunnelGuest()
    snapshot.value = res.data
    message.info('已断开好友房间')
  }
  catch (err) {
    message.error(apiErrorMessage(err, '断开失败'))
  }
  finally {
    busy.value = false
  }
}

function handleAssetUpdated(nextAsset: TunnelAssetStatus) {
  if (snapshot.value) {
    snapshot.value = { ...snapshot.value, asset: nextAsset }
  }
}

function handleAssetReady(nextAsset: TunnelAssetStatus) {
  handleAssetUpdated(nextAsset)
  const pending = pendingAfterAsset.value
  pendingAfterAsset.value = null
  if (!pending) return
  if (pending.kind === 'host') {
    void handleStartHost(pending.config)
  }
  else {
    void handleGuestConnect(pending.code)
  }
}

function handleVisibilityChange() {
  if (document.hidden) {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }
  else {
    void fetchStatus(true)
    startPolling()
  }
}

function startPolling() {
  if (pollTimer || !canRead.value) return
  pollTimer = setInterval(() => {
    if (!document.hidden) {
      void fetchStatus(true)
    }
  }, 5000)
}

onMounted(() => {
  void fetchStatus(false)
  startPolling()
  document.addEventListener('visibilitychange', handleVisibilityChange)
})

onBeforeUnmount(() => {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  document.removeEventListener('visibilitychange', handleVisibilityChange)
})
</script>

<template>
  <div class="space-y-4">
    <div v-if="!canRead" class="py-12 text-center text-sm opacity-65">
      当前账号无权查看外网联机状态
    </div>

    <div v-else-if="loading && !snapshot" class="flex justify-center py-12">
      <NSpin size="small" />
    </div>

    <div
      v-else-if="snapshot && !snapshot.pluginEnabled"
      class="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed py-12 text-center"
      :class="isDesktop ? 'border-[#332B24] bg-[#181512]' : 'border-border bg-card'"
    >
      <FaIcon name="i-lucide:network" class="size-8 text-[#E8923A] opacity-85" />
      <div class="text-sm font-semibold">
        外网联机插件未启用
      </div>
      <div class="max-w-sm text-xs opacity-65">
        启用官方 EasyTier 插件后，无需公网 IP 即可通过 12 位房间码与好友低延迟组网联机。
      </div>
      <NButton
        v-if="canEnablePlugin"
        size="small"
        type="primary"
        :loading="enabling"
        @click="handleEnablePlugin"
      >
        启用外网联机插件
      </NButton>
    </div>

    <template v-else-if="snapshot">
      <!-- 顶部互斥角色分段胶囊 -->
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div
          class="inline-flex rounded-xl border p-1"
          :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-muted/40'"
        >
          <button
            type="button"
            class="cursor-pointer rounded-lg px-4 py-1.5 text-xs font-medium transition-colors"
            :class="mode === 'host'
              ? (isDesktop ? 'bg-[#E8923A] text-[#1A120A] font-semibold' : 'bg-background text-foreground shadow-sm')
              : (isDesktop ? 'text-[#A99E93] hover:text-[#FAF4EE]' : 'text-muted-foreground hover:text-foreground')"
            @click="mode = 'host'"
          >
            我是房主
          </button>
          <button
            type="button"
            class="cursor-pointer rounded-lg px-4 py-1.5 text-xs font-medium transition-colors"
            :class="mode === 'join'
              ? (isDesktop ? 'bg-[#E8923A] text-[#1A120A] font-semibold' : 'bg-background text-foreground shadow-sm')
              : (isDesktop ? 'text-[#A99E93] hover:text-[#FAF4EE]' : 'text-muted-foreground hover:text-foreground')"
            @click="mode = 'join'"
          >
            加入朋友
          </button>
        </div>

        <NButton size="tiny" quaternary @click="fetchStatus(false)">
          <template #icon><FaIcon name="i-lucide:refresh-cw" class="size-3.5" /></template>
          刷新
        </NButton>
      </div>

      <TunnelHostView
        v-if="mode === 'host'"
        :snapshot="snapshot"
        :busy="busy"
        :variant="variant"
        :install-paths="installPaths"
        @start="handleStartHost"
        @stop="handleStopHost"
        @open-share="handleOpenShare"
        @open-asset="assetVisible = true"
        @save-config="handleSaveConfig"
        @open-ai="emit('open-ai')"
      />

      <TunnelJoinView
        v-else
        :snapshot="snapshot"
        :busy="busy"
        :variant="variant"
        @connect="handleGuestConnect"
        @disconnect="handleGuestDisconnect"
        @open-asset="assetVisible = true"
      />
    </template>

    <TunnelShareModal
      v-model:show="shareVisible"
      :payload="sharePayload"
      :loading="shareLoading"
      :can-manage="canManage"
      :variant="variant"
      @rotate="handleRotateCode"
    />

    <TunnelAssetModal
      v-model:show="assetVisible"
      :asset="snapshot?.asset ?? null"
      :variant="variant"
      @updated="handleAssetUpdated"
      @ready="handleAssetReady"
    />
  </div>
</template>
