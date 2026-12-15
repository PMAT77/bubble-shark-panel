<script setup lang="ts">
import {
  NAlert,
  NButton,
  NCard,
  NInput,
  NProgress,
  NStep,
  NSteps,
  NSwitch,
  NTag,
  useMessage,
} from 'naive-ui'
import apiBackup from '@/api/modules/backup'
import apiCluster from '@/api/modules/cluster'
import apiInstance from '@/api/modules/instance'
import apiNode from '@/api/modules/node'
import DstEmojiPicker from '@/components/DstEmojiPicker.vue'
import type { DstEmojiItem } from '@/constants/dstEmoji'
import { getDesktopBridge } from '@/utils/desktop-bridge'
import { createDstEmojiInserter } from '@/utils/dstEmojiInsert'
import type { LocalKleiSaveCandidate } from '../../../shared/contracts/desktop-ipc'
import { persistLastActiveInstanceId } from './desktop-preferences'
import { DESKTOP_PATHS, desktopWorldLocation } from './desktop-routes'

defineOptions({
  name: 'DesktopSetupWizard',
})

const router = useRouter()
const message = useMessage()
const { auth: hasPermission } = useAppAuth()
const bridge = getDesktopBridge()

const currentStep = ref(1)
const worldInstallRoot = ref('D:\\BubbleSharkData\\instances')
const freeGb = ref<number | null>(null)
const worldName = ref('MyDSTWorld')
const worldNameInputRef = ref<InstanceType<typeof NInput> | null>(null)
const proxyEnabled = ref(false)
const detectedProxy = ref<string | null>(null)
const followSystemProxy = ref(true)

const preparing = ref(false)

const worldNameEmoji = createDstEmojiInserter({
  getValue: () => worldName.value,
  setValue: (next) => {
    worldName.value = next
  },
  getInputRef: () => worldNameInputRef.value,
  maxLength: 64,
})

function handleInsertWorldNameEmoji(emoji: DstEmojiItem) {
  if (!worldNameEmoji.insert(emoji.char)) {
    message.warning('世界名称已达 64 字符上限')
  }
}
const installPercent = ref(0)
const installPhaseText = ref('')
const installError = ref('')
const createdInstanceId = ref('')
const createdInstallPath = ref('')

const clusterToken = ref('')
const savingToken = ref(false)
const tokenError = ref('')

const scanningSaves = ref(false)
const localSaves = ref<LocalKleiSaveCandidate[]>([])
const importingSaveId = ref<string | null>(null)
const importError = ref('')

let installPollTimer: ReturnType<typeof setInterval> | null = null

const pathError = computed(() => {
  const val = worldInstallRoot.value.trim()
  if (!val) return '请选择目录'
  if (!/^[A-Za-z]:[\\/]/.test(val)) return '需包含 Windows 盘符（如 D:\\BubbleSharkData\\instances）'
  if (/[^\x20-\x7E]|\s/.test(val)) return '目录路径不能包含中文或空格'
  return ''
})

function buildSafeFolderSegment(name: string): string {
  const cleaned = name.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned || `world-${Date.now().toString(36)}`
}

function formatSizeMb(bytes: number): string {
  if (bytes <= 0) return '< 1 MB'
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`
}

onMounted(async () => {
  if (!bridge) return
  try {
    const [prefs, suggested, proxy] = await Promise.all([
      bridge.getDesktopPreferences().catch(() => null),
      bridge.suggestDefaultDataRoot().catch(() => null),
      bridge.getSystemProxyStatus(),
    ])
    if (prefs?.defaultWorldRoot) {
      worldInstallRoot.value = prefs.defaultWorldRoot
    }
    else if (suggested?.path) {
      worldInstallRoot.value = `${suggested.path.replace(/[\\/]+$/, '')}\\instances`
    }
    if (suggested && typeof suggested.freeGb === 'number') {
      freeGb.value = suggested.freeGb
    }
    proxyEnabled.value = proxy.enabled
    detectedProxy.value = proxy.detectedProxy
    followSystemProxy.value = proxy.followSystem
  }
  catch {
    // 使用默认值回退
  }
})

onBeforeUnmount(() => {
  if (installPollTimer) {
    clearInterval(installPollTimer)
    installPollTimer = null
  }
})

async function handlePickDirectory() {
  if (!bridge) return
  const picked = await bridge.pickAsciiDirectory(worldInstallRoot.value)
  if (!picked.ok) {
    if (picked.error && picked.error !== '已取消选择') {
      message.warning(picked.error)
    }
    return
  }
  if (picked.path) {
    worldInstallRoot.value = picked.path
  }
}

async function handleToggleProxy(next: boolean) {
  followSystemProxy.value = next
  if (!bridge) return
  await bridge.setFollowSystemProxy(next)
  const proxy = await bridge.getSystemProxyStatus()
  proxyEnabled.value = proxy.enabled
  detectedProxy.value = proxy.detectedProxy
}

async function pollUntilInstalled(instanceId: string) {
  await new Promise<void>((resolve, reject) => {
    const checkOnce = async () => {
      try {
        const [listRes, logRes] = await Promise.all([
          apiInstance.getInstanceList(),
          apiInstance.getInstanceInstallLog(instanceId, 'summary').catch(() => null),
        ])
        const items = (listRes.data ?? []) as Array<{ id: string, status: string, installPercent: number | null, installLogStatus: string | null, lastError: string | null }>
        const current = items.find(i => i.id === instanceId)
        const progress = logRes?.data?.progress
        if (progress?.phase) {
          installPhaseText.value = progress.phase
        }
        const pct = progress?.overallPercent ?? current?.installPercent
        if (typeof pct === 'number') {
          installPercent.value = Math.max(installPercent.value, Math.min(100, pct))
        }
        if (current && current.status !== 'installing' && current.status !== 'pending_install') {
          if (current.installLogStatus === 'success' || current.status === 'stopped') {
            installPercent.value = 100
            resolve()
            return
          }
          if (current.status === 'error' || current.installLogStatus === 'failed') {
            reject(new Error(current.lastError || progress?.failure?.message || '服务端下载失败'))
            return
          }
        }
      }
      catch (err) {
        reject(err instanceof Error ? err : new Error('轮询安装状态失败'))
      }
    }

    void checkOnce()
    installPollTimer = setInterval(() => {
      void checkOnce()
    }, 2000)
  }).finally(() => {
    if (installPollTimer) {
      clearInterval(installPollTimer)
      installPollTimer = null
    }
  })
}

async function handleStartInstall() {
  if (!hasPermission('instance:create') || !hasPermission('instance:update')) {
    message.error('当前账号缺少创建或更新实例权限')
    return
  }
  if (pathError.value) {
    installError.value = pathError.value
    return
  }
  if (!worldName.value.trim()) {
    installError.value = '请输入世界名称'
    return
  }

  preparing.value = true
  installError.value = ''
  installPercent.value = 5
  installPhaseText.value = '正在准备本地环境'

  try {
    let nodeId = 'local-node'
    const nodesRes = await apiNode.getNodeList().catch(() => null)
    if (nodesRes?.data?.length) {
      nodeId = nodesRes.data[0]!.id
    }
    else {
      const reg = await apiNode.registerLocalNode().catch(() => null)
      if (reg?.data?.id) {
        nodeId = reg.data.id
      }
    }

    const baseRoot = worldInstallRoot.value.replace(/[\\/]+$/, '')
    const folderName = buildSafeFolderSegment(worldName.value)
    const targetInstallPath = `${baseRoot}\\${folderName}`
    if (createdInstanceId.value && createdInstallPath.value === targetInstallPath) {
      installPhaseText.value = '正在重试下载 SteamCMD 与饥荒服务端'
      await apiInstance.updateInstance(createdInstanceId.value, { force: true })
      await pollUntilInstalled(createdInstanceId.value)
    }
    else {
      const createRes = await apiInstance.createInstance({
        nodeId,
        name: worldName.value.trim(),
        gameCode: '343050',
        installPath: targetInstallPath,
      })
      const createdId = (createRes.data as { id?: string })?.id
      if (!createdId) {
        throw new Error('创建实例返回无效')
      }
      createdInstanceId.value = createdId
      createdInstallPath.value = targetInstallPath
      installPhaseText.value = '正在下载 SteamCMD 与饥荒服务端'
      await pollUntilInstalled(createdId)
    }

    currentStep.value = 2
    message.success('服务端已就绪')
  }
  catch (err) {
    installError.value = err instanceof Error ? err.message : '安装初始化失败'
  }
  finally {
    preparing.value = false
  }
}

async function handleOpenKleiTokenPage() {
  if (!bridge) return
  await bridge.openExternalUrl('https://accounts.klei.com/account/game/servers?game=DontStarveTogether')
}

async function handleSaveToken() {
  if (!hasPermission('room:write')) {
    message.error('当前账号缺少保存房间配置权限')
    return
  }
  const trimmed = clusterToken.value.trim()
  if (!trimmed) {
    tokenError.value = '请输入 Klei 服务器令牌'
    return
  }
  savingToken.value = true
  tokenError.value = ''
  try {
    const cfgRes = await apiCluster.getClusterConfig(createdInstanceId.value)
    const cfg = cfgRes.data
    await apiCluster.saveClusterConfig({
      instanceId: createdInstanceId.value,
      networkMode: cfg.networkMode,
      clusterName: worldName.value.trim() || cfg.clusterName,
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
    currentStep.value = 3
    void loadLocalSaves()
  }
  catch (err) {
    tokenError.value = err instanceof Error ? err.message : '保存令牌失败'
  }
  finally {
    savingToken.value = false
  }
}

async function loadLocalSaves() {
  if (!bridge) return
  scanningSaves.value = true
  try {
    localSaves.value = await bridge.scanLocalKleiSaves()
  }
  finally {
    scanningSaves.value = false
  }
}

async function enterCreatedWorkbench() {
  if (createdInstanceId.value) {
    await persistLastActiveInstanceId(createdInstanceId.value)
    await router.replace(desktopWorldLocation(createdInstanceId.value, 'overview'))
    return
  }
  await router.replace(DESKTOP_PATHS.gallery)
}

async function handleImportSave(candidate: LocalKleiSaveCandidate) {
  if (!hasPermission('backup:import')) {
    message.error('当前账号缺少导入存档权限')
    return
  }
  importingSaveId.value = candidate.id
  importError.value = ''
  try {
    await apiBackup.importLocalSaveDirectory({
      instanceId: createdInstanceId.value,
      sourceClusterPath: candidate.clusterPath,
      sourceLabel: candidate.sourceLabel,
    })
    message.success('存档导入成功')
    await enterCreatedWorkbench()
  }
  catch (err) {
    importError.value = err instanceof Error ? err.message : '导入本机存档失败'
  }
  finally {
    importingSaveId.value = null
  }
}

async function handleSkipToGallery() {
  sessionStorage.setItem('bspDesktopSkippedWizard', '1')
  await router.replace(DESKTOP_PATHS.gallery)
}
</script>

<template>
  <div class="wizard-shell">
    <div class="wizard-container">
      <div class="wizard-top">
        <div class="wizard-title-row">
          <span class="flame-badge">
            <FaIcon name="i-lucide:flame" class="text-lg text-[#E8923A]" />
          </span>
          <h1 class="m-0 text-xl font-semibold text-[#F6EFE8]">
            初始化饥荒服务器
          </h1>
        </div>
        <NButton quaternary size="small" @click="handleSkipToGallery">
          跳过并进入总览
        </NButton>
      </div>

      <NSteps :current="currentStep" size="small" class="mb-6">
        <NStep title="目录与环境" />
        <NStep title="Klei 令牌" />
        <NStep title="世界存档" />
      </NSteps>

      <!-- Step 1 -->
      <NCard v-if="currentStep === 1" :bordered="true" class="wizard-card">
        <div class="space-y-4">
          <div>
            <div class="field-label">
              世界名称
            </div>
            <div class="flex items-center gap-2">
              <NInput
                ref="worldNameInputRef"
                v-model:value="worldName"
                :disabled="preparing"
                class="flex-1 dst-emoji-input"
                placeholder="输入世界名称"
                maxlength="64"
              />
              <DstEmojiPicker
                size="medium"
                trigger-label="向世界名称插入饥荒表情"
                :disabled="preparing"
                @open="worldNameEmoji.captureSelection()"
                @close="worldNameEmoji.clearSelection()"
                @select="handleInsertWorldNameEmoji"
              />
            </div>
          </div>

          <div>
            <div class="flex items-center justify-between mb-1">
              <span class="field-label">世界安装目录</span>
              <span v-if="freeGb !== null" class="text-xs text-[#A99C8F]">可用 {{ freeGb }} GB</span>
            </div>
            <div class="flex gap-2">
              <NInput v-model:value="worldInstallRoot" :disabled="preparing" placeholder="D:\BubbleSharkData\instances" />
              <NButton :disabled="preparing" @click="handlePickDirectory">
                选择目录
              </NButton>
            </div>
            <p v-if="pathError" class="mt-1 text-xs text-red-400">
              {{ pathError }}
            </p>
          </div>

          <div class="proxy-row">
            <div class="flex items-center gap-2 text-sm text-[#D6CBC0]">
              <span>跟随系统代理</span>
              <NTag v-if="detectedProxy" size="small" type="warning">
                {{ detectedProxy }}
              </NTag>
              <NTag v-else size="small">
                直连
              </NTag>
            </div>
            <NSwitch :value="followSystemProxy" :disabled="preparing" @update:value="handleToggleProxy" />
          </div>

          <div v-if="preparing" class="space-y-2 pt-2">
            <NProgress type="line" :percentage="installPercent" color="#E8923A" />
            <div class="text-xs text-[#CBBFB3]">
              {{ installPhaseText }}
            </div>
          </div>

          <NAlert v-if="installError" type="error">
            {{ installError }}
          </NAlert>

          <div class="flex justify-end gap-2 pt-2">
            <NButton
              v-if="hasPermission('instance:create') && hasPermission('instance:update')"
              type="primary"
              :loading="preparing"
              :disabled="Boolean(pathError) || preparing"
              @click="handleStartInstall"
            >
              {{ preparing ? '正在下载服务端...' : '创建并下载服务端' }}
            </NButton>
          </div>
        </div>
      </NCard>

      <!-- Step 2 -->
      <NCard v-else-if="currentStep === 2" :bordered="true" class="wizard-card">
        <div class="space-y-4">
          <div class="flex items-center justify-between">
            <span class="field-label">Klei 服务器令牌 (Cluster Token)</span>
            <NButton size="small" secondary @click="handleOpenKleiTokenPage">
              前往 Klei 官网获取
            </NButton>
          </div>

          <NInput
            v-model:value="clusterToken"
            type="password"
            show-password-on="click"
            placeholder="粘贴 pds-g^KU_... 令牌"
          />

          <NAlert v-if="tokenError" type="error">
            {{ tokenError }}
          </NAlert>

          <div class="flex justify-between pt-2">
            <NButton @click="currentStep = 3; loadLocalSaves()">
              稍后配置
            </NButton>
            <NButton
              v-if="hasPermission('room:write')"
              type="primary"
              :loading="savingToken"
              @click="handleSaveToken"
            >
              保存并继续
            </NButton>
          </div>
        </div>
      </NCard>

      <!-- Step 3 -->
      <NCard v-else :bordered="true" class="wizard-card">
        <div class="space-y-4">
          <div class="flex items-center justify-between">
            <span class="field-label">本机已有存档</span>
            <NButton size="small" :loading="scanningSaves" @click="loadLocalSaves">
              重新扫描
            </NButton>
          </div>

          <NAlert v-if="importError" type="error">
            {{ importError }}
          </NAlert>

          <div v-if="localSaves.length > 0" class="save-list">
            <div v-for="save in localSaves" :key="save.id" class="save-item">
              <div class="min-w-0">
                <div class="font-medium text-sm text-[#F3EDE6] truncate dst-emoji-text">
                  {{ save.clusterName || save.clusterDirName }}
                </div>
                <div class="text-xs text-[#A39689] truncate mt-0.5">
                  {{ save.sourceLabel }} · {{ save.hasCaves ? '地面+洞穴' : '仅地面' }} · {{ save.modCount }} Mod · {{ formatSizeMb(save.sizeBytes) }}
                </div>
              </div>
              <NButton
                v-if="hasPermission('backup:import')"
                size="small"
                type="primary"
                :loading="importingSaveId === save.id"
                :disabled="Boolean(importingSaveId)"
                @click="handleImportSave(save)"
              >
                导入
              </NButton>
            </div>
          </div>
          <div v-else class="text-sm text-[#9B8E82] py-4 text-center">
            未发现本地客户端存档，可直接使用全新世界开服。
          </div>

          <div class="flex justify-end pt-2">
            <NButton type="primary" @click="enterCreatedWorkbench">
              完成并进入工作台
            </NButton>
          </div>
        </div>
      </NCard>
    </div>
  </div>
</template>

<style scoped>
.wizard-shell {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 28px 20px;
  background: radial-gradient(circle at 50% 20%, #261e18 0%, #141210 72%);
}

.wizard-container {
  width: 100%;
  max-width: 660px;
}

.wizard-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 20px;
}

.wizard-title-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.flame-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: 10px;
  background: rgba(232, 146, 58, 0.16);
}

.wizard-card {
  border-color: #312a24;
  background: #1d1916;
}

.field-label {
  font-size: 13px;
  font-weight: 500;
  color: #e4dad0;
}

.proxy-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border: 1px solid #302922;
  border-radius: 8px;
  background: #171412;
}

.save-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 260px;
  overflow-y: auto;
}

.save-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid #302922;
  border-radius: 8px;
  background: #171412;
}
</style>
