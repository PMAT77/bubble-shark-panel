<script setup lang="ts">
/** 当前账号的权限判定；按钮级隐藏用，后端仍是唯一的安全边界 */
const { auth: hasPermission } = useAppAuth()

import type { FormInst, FormRules } from 'naive-ui'
import type {
  ClusterConfigDto,
  ClusterGameMode,
  ClusterNetworkMode,
  ClusterSavePayload,
} from '@/api/modules/cluster'
import {
  NAlert,
  NButton,
  NCard,
  NForm,
  NFormItem,
  NInput,
  NInputNumber,
  NRadio,
  NRadioGroup,
  NSelect,
  NSpace,
  NSpin,
  NSwitch,
  useDialog,
  useMessage,
  useNotification,
} from 'naive-ui'
import ConfigActionBar from '@/components/ConfigActionBar.vue'
import DstEmojiPicker from '@/components/DstEmojiPicker.vue'
import type { DstEmojiItem } from '@/constants/dstEmoji'
import { useUnsavedChangesGuard } from '@/composables/useUnsavedChangesGuard'
import { computed, nextTick, onActivated, reactive, ref, shallowRef, watch } from 'vue'
import apiCluster, {
  CLUSTER_LANGUAGE_OPTIONS,
  DEFAULT_CLUSTER_LANGUAGE,
} from '@/api/modules/cluster'
import apiInstance from '@/api/modules/instance'
import { useHostMemoryGuidance } from '@/composables/useHostMemoryGuidance'
import { useNarrowFormLayout } from '@/composables/useNarrowFormLayout'
import { routeToConsoleMonitor, routeToDstPlayerManage, routeToDstRoomList, routeToDstWorldSettings } from '@/navigation/game-routes'
import { isDesktopRouteName } from '@/views/desktop/desktop-routes'
import { isInstanceInstallingStatus } from '@/views/node/instance/instanceDisplay'
import { createDstEmojiInserter } from '@/utils/dstEmojiInsert'
import { getPortConflictDialogLabels, isInstancePortConflictError } from '@/utils/instancePortConflict'
import { tryNotifyHostMemoryPressure } from '@/utils/hostMemoryPressure'

defineOptions({
  name: 'DstRoomSettings',
})

const route = useRoute()
const router = useRouter()
const dialog = useDialog()
const message = useMessage()
const notification = useNotification()

const { formLabelPlacement, formLabelWidth } = useNarrowFormLayout(120)
const { guidance: hostMemoryGuidance } = useHostMemoryGuidance()

const cavesMemoryAlert = computed(() => {
  if (!formModel.shardEnabled) {
    return null
  }
  return hostMemoryGuidance.value?.cavesWarning ?? null
})

const instanceId = computed(() => String(route.params.instanceId ?? ''))
const isDesktopEmbedded = computed(() => isDesktopRouteName(route.name))
const loading = ref(false)
let loadVersion = 0
const loadError = shallowRef<string | null>(null)
const activeSaveOperation = shallowRef<'save' | 'restart' | null>(null)
const isSaving = computed(() => activeSaveOperation.value !== null)
/** 「重置」按钮自身的 loading（重新拉取远端配置） */
const resetting = ref(false)
const formRef = ref<FormInst | null>(null)
const serverConfig = ref<ClusterConfigDto | null>(null)
const clusterNameInputRef = ref<InstanceType<typeof NInput> | null>(null)
const clusterDescInputRef = ref<InstanceType<typeof NInput> | null>(null)

const formModel = reactive({
  networkMode: 'offline' as ClusterNetworkMode,
  clusterToken: '',
  clusterName: '',
  clusterDescription: '',
  clusterPassword: '',
  clusterLanguage: DEFAULT_CLUSTER_LANGUAGE,
  gameMode: 'survival' as ClusterGameMode,
  maxPlayers: 6,
  pvp: false,
  pauseWhenEmpty: true,
  voteEnabled: true,
  tickRate: 15,
  whitelistSlots: 0,
  maxSnapshots: 6,
  shardEnabled: false,
  bindIp: '127.0.0.1',
  masterIp: '127.0.0.1',
  masterPort: 10888,
  clusterKey: 'supersecretkey',
  steamGroupOnly: false,
  steamGroupId: '',
  steamGroupAdmins: false,
})

const clusterNameEmoji = createDstEmojiInserter({
  getValue: () => formModel.clusterName,
  setValue: (next) => {
    formModel.clusterName = next
  },
  getInputRef: () => clusterNameInputRef.value,
  maxLength: 128,
})

const clusterDescEmoji = createDstEmojiInserter({
  getValue: () => formModel.clusterDescription,
  setValue: (next) => {
    formModel.clusterDescription = next
  },
  getInputRef: () => clusterDescInputRef.value,
  maxLength: 2048,
})

function handleInsertClusterNameEmoji(emoji: DstEmojiItem) {
  if (!clusterNameEmoji.insert(emoji.char)) {
    message.warning('房间名称已达 128 字符上限')
  }
}

function handleInsertClusterDescEmoji(emoji: DstEmojiItem) {
  if (!clusterDescEmoji.insert(emoji.char)) {
    message.warning('房间描述已达 2048 字符上限')
  }
}

const gameModeOptions = [
  { label: '生存', value: 'survival' },
  { label: '无尽', value: 'endless' },
  { label: '荒野', value: 'wilderness' },
  { label: '轻松', value: 'easy' },
  { label: '暗无天日', value: 'darkandwildernes' },
]

const clusterLanguageOptions = computed<Array<{ label: string, value: string }>>(() => {
  const options: Array<{ label: string, value: string }> = CLUSTER_LANGUAGE_OPTIONS.map(option => ({ ...option }))
  const current = formModel.clusterLanguage.trim().toLowerCase()
  if (current && !options.some(option => option.value === current)) {
    options.push({ label: `${current}（自定义）`, value: current })
  }
  return options
})

/** 游戏模式选择后的说明（随选择联动展示在表单反馈区） */
const gameModeHint = computed(() => ({
  survival: '默认模式：死亡后变为幽灵，可通过触摸试金石等方式复活。',
  endless: '无尽模式：死亡后可无限重生，适合休闲联机。',
  wilderness: '荒野模式：随机地点出生、无法复活，死亡后需重新生成角色。',
  easy: '轻松模式：生存压力更小，适合新手。',
  darkandwildernes: '暗无天日：永夜环境 + 荒野规则，高难度挑战。',
}[formModel.gameMode] ?? ''))

const pageTitle = computed(() => serverConfig.value
  ? `房间设置 · ${serverConfig.value.instanceName}`
  : '房间设置')

/** 远端快照：加载/保存成功后更新，用于脏状态判定与一键重置 */
const savedSnapshot = ref('')

const formDirty = computed(() =>
  savedSnapshot.value !== '' && JSON.stringify({ ...formModel }) !== savedSnapshot.value,
)

const hasDefaultedLanguage = computed(() => Boolean(serverConfig.value?.clusterLanguageDefaulted))
const canSave = computed(() => formDirty.value || hasDefaultedLanguage.value)
const actionBarStatusText = computed(() => {
  if (formDirty.value) {
    return '有未保存的修改'
  }
  if (hasDefaultedLanguage.value) {
    return serverConfig.value?.configDirty
      ? '当前语言尚未写入配置，保存并重启后生效'
      : '当前语言尚未写入配置，点击保存后生效'
  }
  return serverConfig.value?.configDirty ? '已保存，重启后生效' : '已保存'
})

useUnsavedChangesGuard(formDirty)

const showPublicTokenSection = computed(() => formModel.networkMode === 'public')

const saveAndRestartDisabled = computed(() =>
  isInstanceInstallingStatus(serverConfig.value?.instanceStatus),
)

const saveAndRestartDisabledTitle = computed(() =>
  saveAndRestartDisabled.value ? '实例安装完成后才可保存并重启' : undefined,
)


const clusterTokenPlaceholder = computed(() => {
  if (serverConfig.value?.clusterTokenConfigured && serverConfig.value.clusterTokenMasked) {
    return `已配置（${serverConfig.value.clusterTokenMasked}），留空表示不修改`
  }
  return '联机模式须填写 pds- 开头的 Klei 集群令牌'
})

/** 联网模式说明：原先作为常驻横幅推送，现内联在模式选择下方，跟随选中项变化。 */
const NETWORK_MODE_HINTS: Record<ClusterNetworkMode, string> = {
  offline: '离线模式：不向 Klei 注册，不会出现在游戏浏览列表。',
  lan_only: '仅局域网模式：同一局域网内玩家可发现房间。',
  public: '公网模式：需确保防火墙或云安全组已放行游戏端口。',
}

const networkModeHint = computed(() => NETWORK_MODE_HINTS[formModel.networkMode])

/** 顶部承载异常警告；重启生效提示跟随保存状态。 */
const configAlerts = computed(() => {
  const config = serverConfig.value
  if (!config) {
    return { warnings: [] as string[] }
  }
  return {
    warnings: config.warnings,
  }
})

const formRules = computed<FormRules>(() => {
  const rules: FormRules = {
    clusterName: [
      { required: true, message: '请输入房间名称', trigger: ['blur', 'input'] },
    ],
    maxPlayers: [
      {
        type: 'number',
        required: true,
        min: 1,
        max: 64,
        message: '最大玩家数须在 1–64 之间',
        trigger: ['blur', 'change'],
      },
    ],
    tickRate: [
      {
        type: 'number',
        required: true,
        min: 15,
        max: 60,
        message: '网络刷新率须在 15–60 之间',
        trigger: ['blur', 'change'],
      },
    ],
    masterPort: [
      {
        type: 'number',
        required: true,
        min: 1,
        max: 65535,
        message: '主机端口须在 1–65535 之间',
        trigger: ['blur', 'change'],
      },
    ],
    steamGroupId: [
      {
        validator: (_rule, value: string) => {
          const normalized = String(value ?? '').trim()
          if (normalized && !/^\d+$/.test(normalized)) {
            return new Error('Steam 组 ID 只能包含数字')
          }
          if (formModel.steamGroupOnly && (!normalized || normalized === '0')) {
            return new Error('启用仅 Steam 组入服时须填写有效的 Steam 组 ID')
          }
          return true
        },
        trigger: ['blur', 'input'],
      },
    ],
  }

  if (formModel.networkMode === 'public') {
    rules.clusterToken = [
      {
        required: true,
        validator: (_rule, value: string) => {
          const input = String(value ?? '').trim()
          if (!input && serverConfig.value?.clusterTokenConfigured) {
            return true
          }
          if (!input) {
            return new Error('联机模式必须填写 Klei 集群令牌')
          }
          if (!input.startsWith('pds-')) {
            return new Error('Klei 集群令牌应以 pds- 开头')
          }
          return true
        },
        trigger: ['blur', 'input', 'change'],
      },
    ]
  }

  return rules
})

function allowSteamGroupIdInput(value: string) {
  return /^\d*$/.test(value)
}

function applyConfig(config: ClusterConfigDto) {
  serverConfig.value = config
  formModel.networkMode = config.networkMode
  formModel.clusterName = config.clusterName
  formModel.clusterDescription = config.clusterDescription
  formModel.clusterPassword = config.clusterPassword
  formModel.clusterLanguage = config.clusterLanguage || DEFAULT_CLUSTER_LANGUAGE
  formModel.gameMode = config.gameMode
  formModel.maxPlayers = config.maxPlayers
  formModel.pvp = config.pvp
  formModel.pauseWhenEmpty = config.pauseWhenEmpty
  formModel.voteEnabled = config.voteEnabled
  formModel.tickRate = config.tickRate
  formModel.whitelistSlots = config.whitelistSlots
  formModel.maxSnapshots = config.maxSnapshots
  formModel.shardEnabled = config.shardEnabled
  formModel.bindIp = config.bindIp
  formModel.masterIp = config.masterIp
  formModel.masterPort = config.masterPort
  formModel.clusterKey = config.clusterKey
  formModel.steamGroupOnly = config.steamGroupOnly
  formModel.steamGroupId = config.steamGroupId === '0' ? '' : config.steamGroupId
  formModel.steamGroupAdmins = config.steamGroupAdmins
  formModel.clusterToken = ''
  savedSnapshot.value = JSON.stringify({ ...formModel })
}

async function loadConfig() {
  const targetId = instanceId.value
  const version = ++loadVersion
  if (!targetId) {
    serverConfig.value = null
    savedSnapshot.value = ''
    loadError.value = '未找到这个房间，请返回房间列表后重新进入。'
    return
  }
  loading.value = true
  loadError.value = null
  try {
    const response = await apiCluster.getClusterConfig(targetId)
    if (version !== loadVersion || targetId !== instanceId.value) {
      return
    }
    applyConfig(response.data)
  }
  catch {
    if (version !== loadVersion || targetId !== instanceId.value) {
      return
    }
    serverConfig.value = null
    savedSnapshot.value = ''
    loadError.value = '加载房间配置失败，请确认实例已安装后重试。'
  }
  finally {
    if (version === loadVersion && targetId === instanceId.value) {
      loading.value = false
    }
  }
}

/** 重置：丢弃本地未保存修改，重新拉取远端配置 */
async function resetConfig() {
  if (isSaving.value || resetting.value) {
    return
  }
  resetting.value = true
  try {
    await loadConfig()
  }
  finally {
    resetting.value = false
  }
}

function buildSavePayload(restart = false): ClusterSavePayload {
  const payload: ClusterSavePayload = {
    instanceId: instanceId.value,
    networkMode: formModel.networkMode,
    clusterName: formModel.clusterName.trim(),
    clusterDescription: formModel.clusterDescription.trim(),
    clusterPassword: formModel.clusterPassword,
    gameMode: formModel.gameMode,
    maxPlayers: formModel.maxPlayers,
    pvp: formModel.pvp,
    pauseWhenEmpty: formModel.pauseWhenEmpty,
    voteEnabled: formModel.voteEnabled,
    clusterIntention: serverConfig.value?.clusterIntention ?? 'cooperative',
    clusterLanguage: formModel.clusterLanguage,
    tickRate: formModel.tickRate,
    whitelistSlots: formModel.whitelistSlots,
    maxSnapshots: formModel.maxSnapshots,
    shardEnabled: formModel.shardEnabled,
    bindIp: formModel.bindIp.trim(),
    masterIp: formModel.masterIp.trim(),
    masterPort: formModel.masterPort,
    clusterKey: formModel.clusterKey.trim(),
    steamGroupOnly: formModel.steamGroupOnly,
    steamGroupId: formModel.steamGroupId.trim() || '0',
    steamGroupAdmins: formModel.steamGroupAdmins,
    restart,
  }
  if (formModel.clusterToken.trim()) {
    payload.clusterToken = formModel.clusterToken.trim()
  }
  return payload
}

async function saveConfig(restart = false) {
  if (!serverConfig.value || loading.value || isSaving.value) {
    return
  }
  try {
    await formRef.value?.validate()
  }
  catch {
    return
  }
  const operation = restart ? 'restart' : 'save'
  activeSaveOperation.value = operation
  try {
    await apiCluster.saveClusterConfig(buildSavePayload(restart))
    message.success(restart ? '房间配置已保存并触发重启' : '房间配置已保存')
    formModel.clusterToken = ''
    await loadConfig()
  }
  catch (error: unknown) {
    if (restart && isInstancePortConflictError(error)) {
      const labels = getPortConflictDialogLabels('restart')
      dialog.warning({
        title: labels.title,
        content: '房间配置已保存，但重启实例时端口被占用。',
        positiveText: labels.positiveText,
        negativeText: '取消',
        onPositiveClick: async () => {
          try {
            await apiInstance.restartInstance(instanceId.value, { autoAllocatePorts: true })
            message.success('已自动分配端口并完成重启')
            await loadConfig()
          }
          catch {
            message.error('重启失败，请稍后重试')
          }
        },
      })
      return
    }
    if (tryNotifyHostMemoryPressure(notification, error, () => router.push(routeToConsoleMonitor()))) {
      return
    }
    // 其余业务错误由全局拦截器统一提示，这里仅避免未处理的 Promise 拒绝
  }
  finally {
    if (activeSaveOperation.value === operation) {
      activeSaveOperation.value = null
    }
  }
}

function goBack() {
  router.push(routeToDstRoomList())
}

function goWorldSettings() {
  if (instanceId.value) {
    router.push(routeToDstWorldSettings(instanceId.value))
  }
}

function goPlayerManage() {
  if (instanceId.value) {
    router.push(routeToDstPlayerManage(instanceId.value))
  }
}

function confirmSaveAndRestart() {
  dialog.warning({
    title: '保存并重启',
    content: '将保存当前房间配置并重启实例，在线玩家会被断开。是否继续？',
    positiveText: '保存并重启',
    negativeText: '取消',
    onPositiveClick: () => saveConfig(true),
  })
} 

watch(() => formModel.networkMode, (mode) => {
  void nextTick(() => {
    if (mode === 'public') {
      void formRef.value?.validate(undefined, rule => rule?.key === 'clusterToken')
    }
    else {
      formRef.value?.restoreValidation()
    }
  })
})

watch(instanceId, (id) => {
  serverConfig.value = null
  savedSnapshot.value = ''
  loadError.value = null
  formModel.clusterToken = ''
  if (id) {
    void loadConfig()
  }
}, { immediate: true })

onActivated(() => {
  if (instanceId.value) {
    void loadConfig()
  }
})
</script>

<template>
  <FaPageMain :class="{ '!m-0': isDesktopEmbedded }">
    <template v-if="!isDesktopEmbedded" #title>
      <div class="flex flex-wrap items-center justify-between gap-4">
        <h1 class="text-lg font-semibold dst-emoji-text">
          {{ pageTitle }}
        </h1>

        <NButton size="small" @click="goBack">
          返回房间列表
        </NButton>
      </div>
    </template>

    <NSpin v-if="loading && !serverConfig" size="large" class="block mx-auto my-8" />
    <div v-else-if="loadError || !serverConfig" class="space-y-4" role="alert">
      <NAlert type="error" title="无法加载房间配置">
        {{ loadError ?? '当前配置不可用，请重新加载后再编辑。' }}
      </NAlert>
      <NButton :loading="loading" @click="loadConfig">
        重试加载
      </NButton>
    </div>
    <div v-else class="space-y-4">
      <div class="space-y-4">
        <NAlert v-if="configAlerts.warnings.length" type="warning" title="需要处理" class="mb-2">
          <ul class="list-disc pl-4 space-y-1">
            <li v-for="(warning, index) in configAlerts.warnings" :key="`warn-${index}`">
              {{ warning }}
            </li>
          </ul>
        </NAlert>
        <NForm
          ref="formRef"
          :model="formModel"
          :rules="formRules"
          :disabled="!hasPermission('room:write') || isSaving || resetting"
          :label-placement="formLabelPlacement"
          :label-width="formLabelWidth"
          require-mark-placement="right-hanging"
        >
          <NCard title="联网模式" size="small">
            <NFormItem label="模式">
              <NRadioGroup aria-label="模式" v-model:value="formModel.networkMode">
                <NSpace>
                  <NRadio value="offline">
                    离线 
                  </NRadio>
                  <NRadio value="lan_only">
                    仅局域网 
                  </NRadio>
                  <NRadio value="public">
                    公网联机
                  </NRadio>
                </NSpace>
              </NRadioGroup>
              <template #feedback>
                {{ networkModeHint }}
              </template>
            </NFormItem>
            <NFormItem label="网络刷新率" path="tickRate">
              <NInputNumber :input-props="{ 'aria-label': '网络刷新率' }" v-model:value="formModel.tickRate" :min="15" :max="60" :step="15" class="w-40" />
              <template #feedback>
                每秒通信次数。提高刷新率会增加资源占用，默认 15。
              </template>
            </NFormItem>
          </NCard>
          <NCard v-if="showPublicTokenSection" title="Klei 集群令牌" size="small" class="mt-4">
            <p class="mb-3 text-sm text-muted-foreground">
              在游戏内执行 <code>TheNet:GenerateClusterToken()</code> 或前往
              <a
                class="text-primary underline"
                href="https://accounts.klei.com"
                target="_blank"
                rel="noopener noreferrer"
              >accounts.klei.com</a>
              生成令牌（一行，以 pds- 开头）
            </p> 
            <NFormItem
              label="Klei 集群令牌"
              path="clusterToken"
              :required="formModel.networkMode === 'public' && !serverConfig?.clusterTokenConfigured"
            >
              <NInput :input-props="{ 'aria-label': 'Klei 集群令牌' }"
                v-model:value="formModel.clusterToken"
                type="password"
                show-password-on="click"
                :placeholder="clusterTokenPlaceholder"
              />
            </NFormItem>
          </NCard>

          <NCard title="房间信息" size="small" class="mt-4">
            <NFormItem label="房间名称" path="clusterName">
              <div class="flex w-full items-center gap-2">
                <NInput
                  ref="clusterNameInputRef"
                  v-model:value="formModel.clusterName"
                  :input-props="{ 'aria-label': '房间名称', maxlength: 128 }"
                  class="flex-1 dst-emoji-input"
                  placeholder="游戏大厅显示的名称"
                />
                <DstEmojiPicker
                  size="medium"
                  trigger-label="向房间名称插入饥荒表情"
                  :disabled="isSaving"
                  @open="clusterNameEmoji.captureSelection()"
                  @close="clusterNameEmoji.clearSelection()"
                  @select="handleInsertClusterNameEmoji"
                />
              </div>
            </NFormItem>
            <NFormItem label="房间描述">
              <div class="w-full space-y-1.5">
                <NInput
                  ref="clusterDescInputRef"
                  v-model:value="formModel.clusterDescription"
                  :input-props="{ 'aria-label': '房间描述', maxlength: 2048 }"
                  type="textarea"
                  class="dst-emoji-input"
                  placeholder="可选"
                  :rows="2"
                />
                <div class="flex justify-end">
                  <DstEmojiPicker
                    size="small"
                    show-text
                    placement="bottom-end"
                    trigger-label="向房间描述插入饥荒表情"
                    :disabled="isSaving"
                    @open="clusterDescEmoji.captureSelection()"
                    @close="clusterDescEmoji.clearSelection()"
                    @select="handleInsertClusterDescEmoji"
                  />
                </div>
              </div>
            </NFormItem>
            <NFormItem label="房间密码">
              <NInput :input-props="{ 'aria-label': '房间密码' }"
                v-model:value="formModel.clusterPassword"
                placeholder="留空则无需密码"
                show-password-on="click"
                type="password"
              />
            </NFormItem>
            <NFormItem label="服务器语言">
              <NSelect
                aria-label="服务器语言"
                v-model:value="formModel.clusterLanguage"
                :options="clusterLanguageOptions"
                class="max-w-xs"
              />
            </NFormItem>
          </NCard>

          <NCard title="玩法设置" size="small" class="mt-4">
            <NFormItem label="游戏模式">
              <NSelect aria-label="游戏模式" v-model:value="formModel.gameMode" :options="gameModeOptions" class="max-w-xs" />
              <template v-if="gameModeHint" #feedback>
                {{ gameModeHint }}
              </template>
            </NFormItem>
            <NFormItem label="最大玩家" path="maxPlayers">
              <NInputNumber :input-props="{ 'aria-label': '最大玩家' }" v-model:value="formModel.maxPlayers" :min="1" :max="64" class="w-40" />
              <template #feedback>
                可参考：1 核 2 GB 配置设 4 人，2 核 4 GB 设 6–8 人。
              </template>
            </NFormItem>
            <NFormItem label="白名单预留位" path="whitelistSlots">
              <NInputNumber :input-props="{ 'aria-label': '白名单预留位' }" v-model:value="formModel.whitelistSlots" :min="0" :max="formModel.maxPlayers" class="w-40" />
              <template #feedback>
                填 0 时，白名单不生效。
              </template>
            </NFormItem>
            <NFormItem label="玩家对战（PVP）">
              <NSwitch aria-label="玩家对战（PVP）" v-model:value="formModel.pvp" />
            </NFormItem>
            <NFormItem label="无人暂停">
              <NSwitch aria-label="无人暂停" v-model:value="formModel.pauseWhenEmpty" />
            </NFormItem>
            <NFormItem label="投票功能">
              <NSwitch aria-label="投票功能" v-model:value="formModel.voteEnabled" />
              <template #feedback>
                玩家可投票踢人、回档或重新生成世界。
              </template>
            </NFormItem>
          </NCard>

          <NCard title="玩家名单" size="small" class="mt-4">
            <NButton
              v-if="hasPermission('player:read')"
              class="mt-3"
              size="small"
              secondary
              @click="goPlayerManage"
            >
              前往玩家管理
            </NButton>
          </NCard>

          <NCard title="游戏存档点" size="small" class="mt-4">
            <NFormItem label="最多保留存档点">
              <NInputNumber :input-props="{ 'aria-label': '最多保留存档点' }" v-model:value="formModel.maxSnapshots" :min="1" :max="99" class="w-40" />
              <template #feedback>
                存档点决定可回档步数，不等于天数；同一天可有多个存档点。有玩家在场时，游戏不会清理该世界的快照。
              </template>
            </NFormItem>
          </NCard>

          <NCard title="洞穴（地下世界）" size="small" class="mt-4">
            <AppHostMemoryAlert
              v-if="cavesMemoryAlert"
              title="内存提示"
              :message="cavesMemoryAlert"
            />
            <NFormItem v-if="!serverConfig?.managedWorlds" label="启用洞穴">
              <NSwitch aria-label="启用洞穴" v-model:value="formModel.shardEnabled" />
              <template #feedback>
                开启后会准备洞穴配置；地图和端口可在「世界设置」调整。
              </template>
            </NFormItem>
            <template v-if="formModel.shardEnabled && !serverConfig?.managedWorlds">
              <NFormItem label="内部通信端口" path="masterPort">
                <NInputNumber :input-props="{ 'aria-label': '内部通信端口' }" v-model:value="formModel.masterPort" :min="1" :max="65535" class="w-40" />
                <template #feedback>
                  地上与洞穴服务器之间的通信端口，默认 10888，两处须保持一致
                </template>
              </NFormItem>
              <NFormItem label="互联密钥">
                <NInput :input-props="{ 'aria-label': '互联密钥' }"
                  v-model:value="formModel.clusterKey"
                  type="password"
                  show-password-on="click"
                  placeholder="地上与洞穴共用"
                />
                <template #feedback>
                  地上与洞穴共用的内部密钥，请修改默认值（不是 Klei 房间令牌）
                </template>
              </NFormItem>
            </template>
            <!-- 目标页在「世界管理」模块下（world:read）：无权时这条路由根本没注册，按名跳转会在解析阶段抛 No match -->
            <NButton
              v-if="(serverConfig?.managedWorlds || formModel.shardEnabled) && hasPermission('world:read')"
              size="small"
              class="mt-3"
              @click="goWorldSettings"
            >
              前往世界设置
              <FaIcon name="i-lucide:arrow-right" class="size-4" />
            </NButton>
          </NCard>

          <NCard title="Steam 组（可选）" size="small" class="mt-4">
            <NFormItem label="Steam 组 ID" path="steamGroupId">
              <NInput :input-props="{ 'aria-label': 'Steam 组 ID' }"
                v-model:value="formModel.steamGroupId"
                placeholder="纯数字，留空表示不绑定"
                class="w-48"
                inputmode="numeric"
                :allow-input="allowSteamGroupIdInput"
              />
              <template #feedback>
                绑定后，房间会在组成员的游戏大厅优先显示。
              </template>
            </NFormItem>
            <NFormItem label="仅允许组成员加入">
              <NSwitch aria-label="仅允许组成员加入" v-model:value="formModel.steamGroupOnly" />
            </NFormItem>
            <NFormItem label="组管理员权限">
              <NSwitch aria-label="组管理员权限" v-model:value="formModel.steamGroupAdmins" />
              <template #feedback>
                开启后，Steam 组管理员同时获得游戏管理员权限。
              </template>
            </NFormItem>
          </NCard>
        </NForm>

        <AppAuth value="room:write">
          <ConfigActionBar
            :dirty="canSave"
            :reset-dirty="formDirty"
            :restart-needed="serverConfig.configDirty"
            :status-text="actionBarStatusText"
            :busy="isSaving || resetting"
            :saving="activeSaveOperation === 'save'"
            :restarting="activeSaveOperation === 'restart'"
            :resetting="resetting"
            :restart-disabled="saveAndRestartDisabled"
            :restart-disabled-title="saveAndRestartDisabledTitle"
            :show-restart="hasPermission('instance:lifecycle')"
            @reset="resetConfig"
            @save="saveConfig(false)"
            @save-and-restart="confirmSaveAndRestart"
          />
        </AppAuth>
        <!-- 只有 room:read 的角色：配置照常可看，但不给保存入口，也不留一堆点了报错的按钮 -->
        <AppAuth value="room:write" #no-auth>
          <div class="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
            当前为只读。如需修改，请联系管理员。
          </div>
        </AppAuth>
      </div>
    </div>
  </FaPageMain>
</template>
