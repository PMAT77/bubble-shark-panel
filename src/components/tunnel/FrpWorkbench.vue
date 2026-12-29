<script setup lang="ts">
import {
  NButton,
  NCheckbox,
  NCollapse,
  NCollapseItem,
  NInput,
  NInputNumber,
  NSelect,
  NSpin,
  NSwitch,
  NTag,
  useMessage,
} from 'naive-ui'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type {
  FrpProxyMappingInput,
  FrpRuntimeProxyStatus,
  FrpSelectableInstance,
  FrpStatusSnapshot,
  FrpTomlParseResult,
  FrpTransportProtocol,
} from '../../../shared/contracts/frp'
import type { InstanceEndpointProbeResult, TunnelAssetStatus, TunnelCheckItem } from '../../../shared/contracts/tunnel'
import apiFrp from '@/api/modules/frp'
import { apiErrorMessage } from '@/utils/apiErrorMessage'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import { getDesktopBridge } from '@/utils/desktop-bridge'
import FrpTomlImportModal from './FrpTomlImportModal.vue'
import FrpsWizardModal from './FrpsWizardModal.vue'
import TunnelAssetModal, { type TunnelAssetApiAdapter } from './TunnelAssetModal.vue'

defineOptions({
  name: 'FrpWorkbench',
})

const props = withDefaults(defineProps<{
  variant?: 'desktop' | 'web'
  installPaths?: string[]
}>(), {
  variant: 'desktop',
  installPaths: () => [],
})

const message = useMessage()
const { auth: hasPermission } = useAppAuth()
const desktopBridge = getDesktopBridge()
const isDesktop = computed(() => props.variant === 'desktop')
const canRead = computed(() => hasPermission('tunnel:read'))
const canManage = computed(() => hasPermission('tunnel:manage'))
const canEnablePlugin = computed(() => hasPermission('plugin:manage') && hasPermission('tunnel:manage'))

const loading = ref(true)
const busy = ref(false)
const enabling = ref(false)
const savingConfig = ref(false)
const savingProxies = ref(false)
const firewallBusy = ref(false)
const snapshot = ref<FrpStatusSnapshot | null>(null)

// 连接表单状态
const formServerAddr = ref('')
const formServerPort = ref<number>(7000)
const formAuthToken = ref('')
const formClearToken = ref(false)
const formProtocol = ref<FrpTransportProtocol>('tcp')
const formTlsEnable = ref(true)
const formUser = ref('')
const formMetaRows = ref<Array<{ key: string, value: string }>>([])
const formDirty = ref(false)

// 本地编辑态的映射表（避免轮询覆盖用户正在输入的 remotePort）
const draftRemotePorts = ref<Record<string, number>>({})
const draftEnabledKeys = ref<Set<string>>(new Set())
const proxiesDirty = ref(false)
const expandedAuxInstances = ref<Set<string>>(new Set())

const assetVisible = ref(false)
const wizardVisible = ref(false)
const tomlImportVisible = ref(false)
const pendingStartAfterAsset = ref(false)

const frpAssetAdapter: TunnelAssetApiAdapter = {
  getStatus: () => apiFrp.getFrpAssetStatus(),
  download: () => apiFrp.downloadFrpAsset(),
  importArchive: (file: File) => apiFrp.importFrpAsset(file),
}

const protocolOptions = [
  { label: 'TCP（兼容性最佳，默认）', value: 'tcp' },
  { label: 'QUIC（跨网丢包可试，注意 UDP QoS）', value: 'quic' },
  { label: 'KCP（低延迟，流量偏高）', value: 'kcp' },
]

let pollTimer: ReturnType<typeof setInterval> | null = null

function mappingKey(instanceId: string, portId: string, protocol: string): string {
  return `${instanceId}::${portId}::${protocol}`
}

function lightDotClass(light: TunnelCheckItem['light']): string {
  if (light === 'green') return 'bg-[#55C77A]'
  if (light === 'yellow') return 'bg-[#E8923A]'
  if (light === 'red') return 'bg-[#EF6B6B]'
  return 'bg-[#6D645B]'
}

function syncFormFromSnapshot(data: FrpStatusSnapshot, force = false) {
  if (!force && formDirty.value) return
  formServerAddr.value = data.config.serverAddr
  formServerPort.value = data.config.serverPort || 7000
  formAuthToken.value = ''
  formClearToken.value = false
  formProtocol.value = data.config.protocol
  formTlsEnable.value = data.config.tlsEnable
  formUser.value = data.config.user
  formMetaRows.value = Object.entries(data.config.metadatas).map(([key, value]) => ({ key, value }))
  formDirty.value = false
}

function syncProxiesFromSnapshot(data: FrpStatusSnapshot, force = false) {
  if (!force && proxiesDirty.value) return
  const nextEnabled = new Set<string>()
  const nextRemote: Record<string, number> = {}
  for (const inst of data.instances) {
    for (const ep of inst.endpoints) {
      if (ep.exposure === 'internal') continue
      nextRemote[mappingKey(inst.instanceId, ep.id, ep.protocol)] = ep.port
    }
  }
  for (const proxy of data.proxies) {
    const key = mappingKey(proxy.instanceId, proxy.portId, proxy.protocol)
    nextRemote[key] = proxy.remotePort
    if (proxy.enabled) nextEnabled.add(key)
  }
  draftEnabledKeys.value = nextEnabled
  draftRemotePorts.value = nextRemote
  proxiesDirty.value = false
}

const exposedEndpointsOf = (inst: FrpSelectableInstance): InstanceEndpointProbeResult[] =>
  inst.endpoints.filter(ep => ep.exposure !== 'internal')

const defaultEndpointsOf = (inst: FrpSelectableInstance): InstanceEndpointProbeResult[] => {
  const exposed = exposedEndpointsOf(inst)
  const preferred = exposed.filter(ep => ep.defaultForward !== false)
  return preferred.length > 0 ? preferred : exposed
}

const auxEndpointsOf = (inst: FrpSelectableInstance): InstanceEndpointProbeResult[] => {
  const exposed = exposedEndpointsOf(inst)
  const defaults = new Set(defaultEndpointsOf(inst).map(ep => ep.id))
  return exposed.filter(ep => !defaults.has(ep.id))
}

function isInstanceChecked(inst: FrpSelectableInstance): boolean {
  const defaults = defaultEndpointsOf(inst)
  return defaults.length > 0 && defaults.every(ep => draftEnabledKeys.value.has(mappingKey(inst.instanceId, ep.id, ep.protocol)))
}

function isInstanceIndeterminate(inst: FrpSelectableInstance): boolean {
  const exposed = exposedEndpointsOf(inst)
  const count = exposed.filter(ep => draftEnabledKeys.value.has(mappingKey(inst.instanceId, ep.id, ep.protocol))).length
  return count > 0 && !isInstanceChecked(inst)
}

function toggleInstance(inst: FrpSelectableInstance, checked: boolean) {
  const next = new Set(draftEnabledKeys.value)
  const targets = checked ? defaultEndpointsOf(inst) : exposedEndpointsOf(inst)
  for (const ep of targets) {
    const key = mappingKey(inst.instanceId, ep.id, ep.protocol)
    if (checked) {
      next.add(key)
      if (!draftRemotePorts.value[key]) {
        draftRemotePorts.value[key] = ep.port
      }
    }
    else {
      next.delete(key)
    }
  }
  draftEnabledKeys.value = next
  proxiesDirty.value = true
}

function toggleEndpoint(inst: FrpSelectableInstance, ep: InstanceEndpointProbeResult, checked: boolean) {
  const next = new Set(draftEnabledKeys.value)
  const key = mappingKey(inst.instanceId, ep.id, ep.protocol)
  if (checked) {
    next.add(key)
    if (!draftRemotePorts.value[key]) {
      draftRemotePorts.value[key] = ep.port
    }
  }
  else {
    next.delete(key)
  }
  draftEnabledKeys.value = next
  proxiesDirty.value = true
}

function updateRemotePort(inst: FrpSelectableInstance, ep: InstanceEndpointProbeResult, value: number | null) {
  const key = mappingKey(inst.instanceId, ep.id, ep.protocol)
  draftRemotePorts.value = {
    ...draftRemotePorts.value,
    [key]: value && value >= 1 && value <= 65535 ? Math.floor(value) : ep.port,
  }
  proxiesDirty.value = true
}

function toggleAuxExpand(instanceId: string) {
  const next = new Set(expandedAuxInstances.value)
  if (next.has(instanceId)) next.delete(instanceId)
  else next.add(instanceId)
  expandedAuxInstances.value = next
}

function isParityMismatch(inst: FrpSelectableInstance, ep: InstanceEndpointProbeResult): boolean {
  const key = mappingKey(inst.instanceId, ep.id, ep.protocol)
  if (!draftEnabledKeys.value.has(key) || !ep.requiresPortParity) return false
  return (draftRemotePorts.value[key] ?? ep.port) !== ep.port
}

function buildRuntimeProxyStatus(inst: FrpSelectableInstance, ep: InstanceEndpointProbeResult) {
  return snapshot.value?.proxies.find(
    p => p.instanceId === inst.instanceId && p.portId === ep.id && p.protocol === ep.protocol,
  ) ?? null
}

function runtimeProxyTagMeta(status: FrpRuntimeProxyStatus | undefined): {
  type: 'success' | 'error' | 'warning' | 'default'
  label: string
} {
  if (status === 'running') return { type: 'success', label: '在线' }
  if (status === 'error') return { type: 'error', label: '异常' }
  if (status === 'starting') return { type: 'warning', label: '同步中' }
  return { type: 'default', label: '待启动' }
}

function buildDraftProxyPayload(): FrpProxyMappingInput[] {
  const list: FrpProxyMappingInput[] = []
  for (const inst of snapshot.value?.instances ?? []) {
    for (const ep of exposedEndpointsOf(inst)) {
      const key = mappingKey(inst.instanceId, ep.id, ep.protocol)
      const enabled = draftEnabledKeys.value.has(key)
      const remotePort = draftRemotePorts.value[key] ?? ep.port
      if (enabled) {
        list.push({
          instanceId: inst.instanceId,
          portId: ep.id,
          protocol: ep.protocol,
          localPort: ep.port,
          remotePort,
          enabled: true,
        })
      }
    }
  }
  return list
}

const directTargets = computed(() =>
  (snapshot.value?.instances ?? []).filter(inst => Boolean(inst.directCommand || inst.directAddress)),
)

async function fetchStatus(silent = false, forceSyncDraft = false) {
  if (!canRead.value) {
    loading.value = false
    return
  }
  if (!silent) loading.value = true
  try {
    const res = await apiFrp.getFrpStatus()
    snapshot.value = res.data
    syncFormFromSnapshot(res.data, forceSyncDraft)
    syncProxiesFromSnapshot(res.data, forceSyncDraft)
  }
  catch (err) {
    if (!silent) message.error(apiErrorMessage(err, '读取 FRP 状态失败'))
  }
  finally {
    loading.value = false
  }
}

async function handleEnablePlugin() {
  if (!canEnablePlugin.value || enabling.value) return
  enabling.value = true
  try {
    await apiFrp.enableFrpPlugin()
    message.success('FRP 内网穿透插件已启用')
    await fetchStatus(false, true)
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

function collectMetadatas(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const row of formMetaRows.value) {
    const k = row.key.trim()
    if (k && /^[A-Za-z0-9_.-]{1,48}$/.test(k)) {
      out[k] = row.value.slice(0, 128)
    }
  }
  return out
}

async function handleSaveConfig(applyImmediately = false) {
  if (!canManage.value || savingConfig.value) return
  savingConfig.value = true
  try {
    const res = await apiFrp.saveFrpConfig({
      serverAddr: formServerAddr.value.trim(),
      serverPort: formServerPort.value || 7000,
      ...(formClearToken.value ? { clearAuthToken: true } : (formAuthToken.value ? { authToken: formAuthToken.value } : {})),
      protocol: formProtocol.value,
      tlsEnable: formTlsEnable.value,
      user: formUser.value.trim(),
      metadatas: collectMetadatas(),
      applyImmediately,
    })
    snapshot.value = res.data
    syncFormFromSnapshot(res.data, true)
    if (res.data.restarted) {
      message.success('配置已保存并重启穿透生效')
    }
    else if (res.data.requiresRestart) {
      message.warning('连接配置已变更，需重启穿透进程才能生效')
    }
    else {
      message.success('服务端连接配置已保存')
    }
  }
  catch (err) {
    message.error(apiErrorMessage(err, '保存配置失败'))
  }
  finally {
    savingConfig.value = false
  }
}

async function handleSaveProxies() {
  if (!canManage.value || savingProxies.value) return
  savingProxies.value = true
  try {
    const res = await apiFrp.saveFrpProxies({ proxies: buildDraftProxyPayload() })
    snapshot.value = res.data
    syncProxiesFromSnapshot(res.data, true)
    if (res.data.reloaded) {
      message.success('隧道映射已不断服热重载生效')
    }
    else {
      message.success('隧道映射已保存')
    }
  }
  catch (err) {
    message.error(apiErrorMessage(err, '保存映射失败'))
  }
  finally {
    savingProxies.value = false
  }
}

async function handleStart() {
  if (!canManage.value) return
  if (!ensureAssetReady()) {
    pendingStartAfterAsset.value = true
    return
  }
  if (busy.value) return
  busy.value = true
  try {
    // 若用户改了表单或映射未保存，先自动保存再启动
    if (formDirty.value) {
      await handleSaveConfig(false)
    }
    if (proxiesDirty.value) {
      const saved = await apiFrp.saveFrpProxies({ proxies: buildDraftProxyPayload() })
      snapshot.value = saved.data
      syncProxiesFromSnapshot(saved.data, true)
    }
    const res = await apiFrp.startFrp()
    snapshot.value = res.data
    syncFormFromSnapshot(res.data, true)
    syncProxiesFromSnapshot(res.data, true)
    message.success('FRP 内网穿透已开启')
  }
  catch (err) {
    message.error(apiErrorMessage(err, '开启穿透失败'))
  }
  finally {
    busy.value = false
  }
}

async function handleStop() {
  if (!canManage.value || busy.value) return
  busy.value = true
  try {
    const res = await apiFrp.stopFrp()
    snapshot.value = res.data
    message.info('已停止内网穿透')
  }
  catch (err) {
    message.error(apiErrorMessage(err, '停止穿透失败'))
  }
  finally {
    busy.value = false
  }
}

async function handleReload() {
  if (!canManage.value || busy.value) return
  busy.value = true
  try {
    const res = await apiFrp.reloadFrp()
    snapshot.value = res.data
    syncFormFromSnapshot(res.data, true)
    syncProxiesFromSnapshot(res.data, true)
    message.success(res.data.restarted ? '已重启穿透并应用新配置' : '已热重载穿透配置')
  }
  catch (err) {
    message.error(apiErrorMessage(err, '热重载失败'))
  }
  finally {
    busy.value = false
  }
}

function handleApplyWizardToClient(payload: {
  serverAddr: string
  serverPort: number
  authToken: string
  protocol: FrpTransportProtocol
  tlsEnable: boolean
}) {
  if (payload.serverAddr) formServerAddr.value = payload.serverAddr
  formServerPort.value = payload.serverPort
  formAuthToken.value = payload.authToken
  formClearToken.value = false
  formProtocol.value = payload.protocol
  formTlsEnable.value = payload.tlsEnable
  formDirty.value = true
}

function handleApplyTomlExtracted(extracted: FrpTomlParseResult['extracted']) {
  if (extracted.serverAddr) formServerAddr.value = extracted.serverAddr
  if (extracted.serverPort) formServerPort.value = extracted.serverPort
  if (extracted.authToken !== undefined) {
    formAuthToken.value = extracted.authToken
    formClearToken.value = false
  }
  if (extracted.protocol) formProtocol.value = extracted.protocol
  if (extracted.tlsEnable !== undefined) formTlsEnable.value = extracted.tlsEnable
  if (extracted.user !== undefined) formUser.value = extracted.user
  if (extracted.metadatas) {
    formMetaRows.value = Object.entries(extracted.metadatas).map(([key, value]) => ({ key, value }))
  }
  formDirty.value = true
}

async function handleCheckAction(item: TunnelCheckItem) {
  const action = item.action
  if (!action) return
  if (action.kind === 'copy-command' && action.payload) {
    const ok = await copyTextToClipboard(action.payload)
    if (ok) message.success('命令已复制')
    else message.error('复制失败，请手动复制')
    return
  }
  if (action.kind === 'open-firewall-uac') {
    if (!desktopBridge?.configureGenericFirewallWithUac) {
      message.warning('当前环境不支持桌面一键放行')
      return
    }
    firewallBusy.value = true
    try {
      const res = await desktopBridge.configureGenericFirewallWithUac({
        programs: (props.installPaths ?? []).filter(Boolean),
      })
      if (res.ok) message.success('Windows 防火墙规则已放行')
      else message.warning(res.error || '未能放行防火墙规则')
    }
    finally {
      firewallBusy.value = false
    }
  }
}

async function copyDirect(text: string | null) {
  if (!text) return
  const ok = await copyTextToClipboard(text)
  if (ok) message.success('直连指令已复制')
  else message.error('复制失败，请手动复制')
}

function handleAssetUpdated(nextAsset: TunnelAssetStatus) {
  if (snapshot.value) {
    snapshot.value = { ...snapshot.value, asset: nextAsset }
  }
}

function handleAssetReady(nextAsset: TunnelAssetStatus) {
  handleAssetUpdated(nextAsset)
  if (pendingStartAfterAsset.value) {
    pendingStartAfterAsset.value = false
    void handleStart()
  }
}

function addMetaRow() {
  if (formMetaRows.value.length >= 16) return
  formMetaRows.value.push({ key: '', value: '' })
  formDirty.value = true
}

function removeMetaRow(index: number) {
  formMetaRows.value.splice(index, 1)
  formDirty.value = true
}

function startPolling() {
  if (pollTimer || !canRead.value) return
  pollTimer = setInterval(() => {
    if (!document.hidden) {
      void fetchStatus(true)
    }
  }, 5000)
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

onMounted(() => {
  void fetchStatus(false, true)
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
      当前账号无权查看内网穿透状态
    </div>

    <div v-else-if="loading && !snapshot" class="flex justify-center py-12">
      <NSpin size="small" />
    </div>

    <div
      v-else-if="snapshot && !snapshot.pluginEnabled"
      class="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed py-12 text-center"
      :class="isDesktop ? 'border-[#332B24] bg-[#181512]' : 'border-border bg-card'"
    >
      <FaIcon name="i-lucide:globe" class="size-8 text-[#E8923A] opacity-85" />
      <div class="text-sm font-semibold">
        FRP 内网穿透插件未启用
      </div>
      <div class="max-w-md text-xs opacity-65">
        启用官方 FRP 插件后，配合自建 BGP 或标准兼容 frps 服务端，即可让朋友免装任何软件公网直连入服。
      </div>
      <NButton
        v-if="canEnablePlugin"
        size="small"
        type="primary"
        :loading="enabling"
        @click="handleEnablePlugin"
      >
        启用内网穿透插件
      </NButton>
    </div>

    <template v-else-if="snapshot">
      <!-- 顶部控制条 -->
      <div
        class="flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3"
        :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
      >
        <div class="flex flex-wrap items-center gap-2.5">
          <NButton
            v-if="canManage && snapshot.running"
            size="small"
            type="warning"
            secondary
            :loading="busy"
            @click="handleStop"
          >
            停止穿透
          </NButton>
          <NButton
            v-else-if="canManage"
            size="small"
            type="primary"
            :loading="busy"
            @click="handleStart"
          >
            开启穿透
          </NButton>

          <NButton
            v-if="canManage && snapshot.running"
            size="small"
            secondary
            :loading="busy"
            @click="handleReload"
          >
            {{ snapshot.configDirtyNeedsRestart ? '重启应用新配置' : '热重载' }}
          </NButton>

          <NTag size="small" :bordered="false" :type="snapshot.running ? 'success' : 'default'">
            {{ snapshot.running ? '穿透运行中' : '未启动' }}
          </NTag>

          <NTag v-if="snapshot.configDirtyNeedsRestart" size="small" :bordered="false" type="warning">
            连接参数待重启生效
          </NTag>

          <span v-if="snapshot.serverRttMs !== null" class="font-mono text-[11px] opacity-65">
            RTT {{ snapshot.serverRttMs }} ms
          </span>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <NButton v-if="canManage" size="small" secondary @click="wizardVisible = true">
            自建 BGP 服务端向导
          </NButton>
          <NButton
            v-if="!snapshot.asset.ready"
            size="small"
            secondary
            @click="assetVisible = true"
          >
            准备引擎
          </NButton>
          <NButton size="tiny" quaternary @click="fetchStatus(false)">
            <template #icon><FaIcon name="i-lucide:refresh-cw" class="size-3.5" /></template>
            刷新
          </NButton>
        </div>
      </div>

      <!-- 5:7 双栏：左 5 项红绿灯体检 + 右实例端口映射与直连 -->
      <div class="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <section
          class="space-y-2.5 rounded-xl border p-4 lg:col-span-5"
          :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
        >
          <div class="flex items-center justify-between">
            <h3 class="m-0 text-xs font-semibold tracking-wide" :class="isDesktop ? 'text-[#D6CBC0]' : 'text-foreground'">
              连接体检
            </h3>
            <NTag size="tiny" :bordered="false">
              零特权用户态
            </NTag>
          </div>

          <div class="space-y-2">
            <div
              v-for="item in snapshot.checks"
              :key="item.id"
              class="flex items-start justify-between gap-2 rounded-lg border px-3 py-2.5"
              :class="isDesktop ? 'border-[#29231D] bg-[#141210]' : 'border-border/70 bg-muted/20'"
            >
              <div class="min-w-0 space-y-0.5">
                <div class="flex items-center gap-2 text-xs font-medium">
                  <span class="h-2 w-2 shrink-0 rounded-full" :class="lightDotClass(item.light)" />
                  <span>{{ item.label }}</span>
                </div>
                <div class="pl-4 text-[11px] opacity-75">
                  {{ item.summary }}
                </div>
                <div v-if="item.suggestion" class="pl-4 text-[11px] leading-snug opacity-55">
                  {{ item.suggestion }}
                </div>
              </div>
              <NButton
                v-if="item.action && (item.action.kind !== 'open-firewall-uac' || canManage)"
                size="tiny"
                secondary
                :loading="item.action.kind === 'open-firewall-uac' && firewallBusy"
                class="shrink-0"
                @click="handleCheckAction(item)"
              >
                {{ item.action.label || '处理' }}
              </NButton>
            </div>
          </div>
        </section>

        <section
          class="flex flex-col space-y-3 rounded-xl border p-4 lg:col-span-7"
          :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="space-y-0.5">
              <h3 class="m-0 text-xs font-semibold tracking-wide" :class="isDesktop ? 'text-[#D6CBC0]' : 'text-foreground'">
                实例穿透映射
              </h3>
              <p class="m-0 text-[11px] opacity-55">
                默认勾选游戏主端口/洞穴端口即可；Steam 辅助端口通常无需勾选，多世界建议保持内外端口一致。
              </p>
            </div>
            <NButton
              v-if="canManage"
              size="tiny"
              :type="proxiesDirty ? 'primary' : 'default'"
              :secondary="!proxiesDirty"
              :disabled="!proxiesDirty"
              :loading="savingProxies"
              @click="handleSaveProxies"
            >
              {{ proxiesDirty ? (snapshot.running ? '保存并热重载' : '保存映射') : '映射已保存' }}
            </NButton>
          </div>

          <div
            v-if="snapshot.instances.length === 0"
            class="flex flex-1 flex-col items-center justify-center rounded-lg border border-dashed py-8 text-center text-xs opacity-60"
            :class="isDesktop ? 'border-[#2E2720]' : 'border-border'"
          >
            尚未检测到可授权的游戏实例
          </div>

          <div v-else class="space-y-2.5">
            <div
              v-for="inst in snapshot.instances"
              :key="inst.instanceId"
              class="space-y-2 rounded-lg border p-3"
              :class="isDesktop ? 'border-[#29231D] bg-[#141210]' : 'border-border/70 bg-muted/20'"
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <NCheckbox
                    :checked="isInstanceChecked(inst)"
                    :indeterminate="isInstanceIndeterminate(inst)"
                    :disabled="!canManage"
                    @update:checked="val => toggleInstance(inst, val)"
                  >
                    <span class="text-xs font-medium">{{ inst.instanceName }}</span>
                  </NCheckbox>
                  <NTag size="tiny" :bordered="false" :type="inst.status === 'running' ? 'success' : 'default'">
                    {{ inst.status === 'running' ? '运行中' : '已停止' }}
                  </NTag>
                </div>

                <NButton
                  v-if="auxEndpointsOf(inst).length > 0"
                  size="tiny"
                  quaternary
                  @click="toggleAuxExpand(inst.instanceId)"
                >
                  {{ expandedAuxInstances.has(inst.instanceId) ? '收起辅助端口' : `辅助端口 (${auxEndpointsOf(inst).length})` }}
                </NButton>
              </div>

              <div class="space-y-1.5 pl-6">
                <div
                  v-for="ep in [...defaultEndpointsOf(inst), ...(expandedAuxInstances.has(inst.instanceId) ? auxEndpointsOf(inst) : [])]"
                  :key="ep.id"
                  class="space-y-1"
                >
                  <div class="flex flex-wrap items-center gap-2 text-[11px]">
                    <NCheckbox
                      :checked="draftEnabledKeys.has(mappingKey(inst.instanceId, ep.id, ep.protocol))"
                      :disabled="!canManage"
                      @update:checked="val => toggleEndpoint(inst, ep, val)"
                    >
                      <span class="opacity-85">{{ ep.label }}</span>
                    </NCheckbox>
                    <code class="font-mono opacity-65">{{ ep.protocol.toUpperCase() }} {{ ep.port }}</code>
                    <span class="opacity-45">→ 公网</span>
                    <NInputNumber
                      :value="draftRemotePorts[mappingKey(inst.instanceId, ep.id, ep.protocol)] ?? ep.port"
                      size="tiny"
                      :min="1"
                      :max="65535"
                      :show-button="false"
                      :disabled="!canManage || !draftEnabledKeys.has(mappingKey(inst.instanceId, ep.id, ep.protocol))"
                      style="width: 74px;"
                      @update:value="val => updateRemotePort(inst, ep, val)"
                    />
                    <template v-if="buildRuntimeProxyStatus(inst, ep)?.enabled">
                      <NTag
                        size="tiny"
                        :bordered="false"
                        :type="runtimeProxyTagMeta(buildRuntimeProxyStatus(inst, ep)?.runtimeStatus).type"
                      >
                        {{ runtimeProxyTagMeta(buildRuntimeProxyStatus(inst, ep)?.runtimeStatus).label }}
                      </NTag>
                    </template>
                  </div>

                  <p
                    v-if="isParityMismatch(inst, ep)"
                    class="m-0 pl-5 text-[11px] text-amber-500"
                  >
                    内外端口不一致（{{ ep.port }} → {{ draftRemotePorts[mappingKey(inst.instanceId, ep.id, ep.protocol)] }}），多世界场景可能导致下洞穴/跨分片掉线，建议将实例端口与公网端口对齐。
                  </p>
                  <p
                    v-if="buildRuntimeProxyStatus(inst, ep)?.runtimeError"
                    class="m-0 pl-5 text-[11px] text-rose-400"
                  >
                    {{ buildRuntimeProxyStatus(inst, ep)?.runtimeError }}
                  </p>
                </div>
              </div>
            </div>
          </div>

          <!-- 公网直连卡片 -->
          <div
            v-if="directTargets.length > 0"
            class="mt-auto space-y-2 border-t pt-3 text-xs"
            :class="isDesktop ? 'border-[#29231D]' : 'border-border/70'"
          >
            <div class="font-medium opacity-80">
              公网直连地址
            </div>
            <div
              v-for="inst in directTargets"
              :key="`direct-${inst.instanceId}`"
              class="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2"
              :class="isDesktop ? 'border-[#29231D] bg-[#12100E]' : 'border-border bg-muted/20'"
            >
              <div class="min-w-0">
                <div class="text-[11px] opacity-65">
                  {{ inst.instanceName }}
                </div>
                <code class="break-all font-mono text-[11px]">{{ inst.directCommand || inst.directAddress }}</code>
              </div>
              <NButton size="tiny" secondary @click="copyDirect(inst.directCommand || inst.directAddress)">
                复制直连
              </NButton>
            </div>
            <p class="m-0 text-[11px] opacity-55">
              FRP 穿透下请直接复制上方直连指令进服，不要在大厅列表里点击加入（大厅默认记录的是家里宽带出口 IP）。
            </p>
          </div>
        </section>
      </div>

      <!-- 服务端连接配置卡（极简 3 项 + 折叠高级项） -->
      <section
        class="space-y-4 rounded-xl border p-4 text-xs"
        :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="space-y-0.5">
            <h3 class="m-0 text-xs font-semibold tracking-wide" :class="isDesktop ? 'text-[#D6CBC0]' : 'text-foreground'">
              FRP 服务端连接（仅支持标准开源 frps）
            </h3>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <NButton v-if="canManage" size="tiny" secondary @click="tomlImportVisible = true">
              从 frpc.toml 提取
            </NButton>
            <NButton size="tiny" secondary @click="assetVisible = true">
              引擎管理
            </NButton>
          </div>
        </div>

        <div class="grid grid-cols-1 gap-3 sm:grid-cols-12">
          <div class="space-y-1 sm:col-span-5">
            <div class="opacity-75">
              服务端地址（serverAddr）
            </div>
            <NInput
              v-model:value="formServerAddr"
              size="small"
              :disabled="!canManage"
              placeholder="例如 1.2.3.4 或 frp.example.com"
              @update:value="() => { formDirty = true }"
            />
          </div>
          <div class="space-y-1 sm:col-span-2">
            <div class="opacity-75">
              端口（serverPort）
            </div>
            <NInputNumber
              v-model:value="formServerPort"
              size="small"
              :min="1"
              :max="65535"
              :show-button="false"
              :disabled="!canManage"
              @update:value="() => { formDirty = true }"
            />
          </div>
          <div class="space-y-1 sm:col-span-5">
            <div class="flex items-center justify-between">
              <span class="opacity-75">认证令牌（auth.token）</span>
              <NTag v-if="snapshot.config.tokenConfigured && !formClearToken" size="tiny" type="success" :bordered="false">
                已加密保存
              </NTag>
            </div>
            <div class="flex items-center gap-1.5">
              <NInput
                v-model:value="formAuthToken"
                size="small"
                type="password"
                show-password-on="click"
                :disabled="!canManage"
                :placeholder="snapshot.config.tokenConfigured && !formClearToken ? '留空保持现有令牌不变' : '请输入服务端 auth.token'"
                @update:value="() => { formClearToken = false; formDirty = true }"
              />
              <NButton
                v-if="canManage && snapshot.config.tokenConfigured && !formClearToken"
                size="small"
                quaternary
                @click="() => { formClearToken = true; formAuthToken = ''; formDirty = true }"
              >
                清除
              </NButton>
            </div>
          </div>
        </div>

        <NCollapse>
          <NCollapseItem title="高级连接设置（传输协议 / TLS / user 前缀 / metadatas）" name="frp-advanced">
            <div class="space-y-3 pt-2">
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div class="space-y-1">
                  <div class="opacity-75">
                    传输协议
                  </div>
                  <NSelect
                    v-model:value="formProtocol"
                    size="small"
                    :options="protocolOptions"
                    :disabled="!canManage"
                    @update:value="() => { formDirty = true }"
                  />
                </div>
                <div class="space-y-1">
                  <div class="opacity-75">
                    user 前缀（防共享节点重名）
                  </div>
                  <NInput
                    v-model:value="formUser"
                    size="small"
                    :disabled="!canManage"
                    placeholder="可选，例如 home-nas"
                    @update:value="() => { formDirty = true }"
                  />
                </div>
                <div class="flex items-center justify-between rounded-lg border px-3 py-2" :class="isDesktop ? 'border-[#29231D] bg-[#141210]' : 'border-border'">
                  <span>启用 TLS 加密</span>
                  <NSwitch
                    v-model:value="formTlsEnable"
                    size="small"
                    :disabled="!canManage"
                    @update:value="() => { formDirty = true }"
                  />
                </div>
              </div>

              <div class="space-y-2">
                <div class="flex items-center justify-between">
                  <span class="opacity-75">metadatas 键值对（可选，最多 16 项）</span>
                  <NButton v-if="canManage && formMetaRows.length < 16" size="tiny" secondary @click="addMetaRow">
                    添加项
                  </NButton>
                </div>
                <div v-for="(row, idx) in formMetaRows" :key="idx" class="flex items-center gap-2">
                  <NInput v-model:value="row.key" size="tiny" placeholder="键名" :disabled="!canManage" @update:value="() => { formDirty = true }" />
                  <NInput v-model:value="row.value" size="tiny" placeholder="值" :disabled="!canManage" @update:value="() => { formDirty = true }" />
                  <NButton v-if="canManage" size="tiny" quaternary type="error" @click="removeMetaRow(idx)">
                    删除
                  </NButton>
                </div>
              </div>
            </div>
          </NCollapseItem>
        </NCollapse>

        <div v-if="canManage" class="flex flex-wrap justify-end gap-2">
          <NButton
            size="small"
            secondary
            :loading="savingConfig"
            @click="handleSaveConfig(false)"
          >
            保存配置
          </NButton>
          <NButton
            v-if="snapshot.running"
            size="small"
            type="primary"
            :loading="savingConfig"
            @click="handleSaveConfig(true)"
          >
            保存并重启应用
          </NButton>
        </div>
      </section>
    </template>

    <FrpsWizardModal
      v-model:show="wizardVisible"
      :default-server-addr="formServerAddr"
      :default-bind-port="formServerPort"
      :default-protocol="formProtocol"
      :variant="variant"
      @apply-client="handleApplyWizardToClient"
    />

    <FrpTomlImportModal
      v-model:show="tomlImportVisible"
      :variant="variant"
      @apply="handleApplyTomlExtracted"
    />

    <TunnelAssetModal
      v-model:show="assetVisible"
      :asset="snapshot?.asset ?? null"
      :variant="variant"
      engine-name="FRP"
      modal-title="准备 FRP 穿透引擎（frpc）"
      :api-adapter="frpAssetAdapter"
      @updated="handleAssetUpdated"
      @ready="handleAssetReady"
    />
  </div>
</template>
