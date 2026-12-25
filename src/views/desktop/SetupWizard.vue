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
import apiInstance, { type InstanceItem, type OfflinePackageInspectResult } from '@/api/modules/instance'
import apiNode from '@/api/modules/node'
import apiTunnel from '@/api/modules/tunnel'
import DstEmojiPicker from '@/components/DstEmojiPicker.vue'
import type { DstEmojiItem } from '@/constants/dstEmoji'
import { getDesktopBridge } from '@/utils/desktop-bridge'
import { createDstEmojiInserter } from '@/utils/dstEmojiInsert'
import { createRequestId } from '@/utils/requestId'
import {
  extractWindowsDriveLetter,
  isSameOrNestedWindowsPath,
  isSameWindowsPath,
  joinWindowsPath,
  normalizeWindowsDirectoryPath,
  validateDesktopAsciiDirectoryPath,
} from '../../../shared/desktop-path'
import type {
  DesktopExistingDataRootCandidate,
  DriveSpaceInfo,
  LocalKleiSaveCandidate,
} from '../../../shared/contracts/desktop-ipc'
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
const drives = ref<DriveSpaceInfo[]>([])
const dataRoot = ref('')
const loadedDefaultWorldRoot = ref('')
const existingInstances = ref<InstanceItem[]>([])
const existingInstanceCount = ref<number | null>(null)
const fallbackSuggestedFreeGb = ref<number | null>(null)
const changingDataRoot = ref(false)
const discoveredDataRoots = ref<DesktopExistingDataRootCandidate[]>([])
const worldInstallRoot = ref('D:\\BubbleSharkData\\instances')
const worldName = ref('MyDSTWorld')
const worldNameInputRef = ref<InstanceType<typeof NInput> | null>(null)
const sessionFallbackFolder = ref(`world-${Date.now().toString(36)}`)
const createRequestIdRef = ref(createRequestId())
const proxyEnabled = ref(false)
const detectedProxy = ref<string | null>(null)
const followSystemProxy = ref(true)
const offlinePackagePath = ref('')
const inspectingPackage = ref(false)
const offlinePackageInfo = ref<OfflinePackageInspectResult | null>(null)
const offlinePackageError = ref('')
let inspectSeq = 0

const OFFLINE_DISK_HEADROOM_BYTES = 512 * 1024 * 1024

const isOfflineMode = computed(() => Boolean(offlinePackageInfo.value))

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
const createdWorldName = ref('')

const clusterToken = ref('')
const savingToken = ref(false)
const tokenError = ref('')
const tokenMissing = ref(false)
const hasClusterToken = computed(() => Boolean(clusterToken.value.trim()))
const showTokenMissing = computed(() => tokenMissing.value && !hasClusterToken.value)

const scanningSaves = ref(false)
const localSaves = ref<LocalKleiSaveCandidate[]>([])
const importingSaveId = ref<string | null>(null)
const importError = ref('')

let installPollTimer: ReturnType<typeof setInterval> | null = null

const isFirstTimeSetup = computed(() => Boolean(bridge) && existingInstanceCount.value === 0)

function resolveDriveFreeGb(targetPath: string): number | null {
  if (drives.value.length === 0) {
    return fallbackSuggestedFreeGb.value
  }
  const letter = extractWindowsDriveLetter(targetPath)
  if (!letter) {
    return null
  }
  return drives.value.find(d => d.letter.toUpperCase() === letter)?.freeGb ?? null
}

const freeGb = computed(() => resolveDriveFreeGb(worldInstallRoot.value))
const dataRootFreeGb = computed(() => resolveDriveFreeGb(dataRoot.value))

const offlineSpaceError = computed(() => {
  if (!offlinePackageInfo.value || freeGb.value === null) {
    return ''
  }
  const requiredGb = (offlinePackageInfo.value.uncompressedSizeBytes + OFFLINE_DISK_HEADROOM_BYTES) / (1024 ** 3)
  if (freeGb.value < requiredGb) {
    return `目标磁盘可用空间不足（需约 ${requiredGb.toFixed(1)} GB，当前可用 ${freeGb.value} GB）`
  }
  return ''
})

const canSubmitStep1 = computed(() => {
  if (preparing.value || changingDataRoot.value || inspectingPackage.value) {
    return false
  }
  if (pathError.value || nameConflictError.value || installPathConflictError.value) {
    return false
  }
  if (isOfflineMode.value && offlineSpaceError.value) {
    return false
  }
  return true
})

function formatBytesToGb(bytes: number): string {
  return (Math.max(0, bytes) / (1024 ** 3)).toFixed(1)
}

const pathError = computed(() => validateDesktopAsciiDirectoryPath(worldInstallRoot.value) ?? '')

function cleanAsciiFolderSegment(name: string): string {
  return name.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
}

function buildSafeFolderSegment(name: string): string {
  return cleanAsciiFolderSegment(name) || sessionFallbackFolder.value
}

function suggestUniqueWorldName(existingNames: string[], base = 'MyDSTWorld'): string {
  const taken = new Set(existingNames.map(item => item.trim().toLowerCase()).filter(Boolean))
  if (!taken.has(base.toLowerCase())) {
    return base
  }
  let suffix = 2
  while (taken.has(`${base}-${suffix}`.toLowerCase())) {
    suffix += 1
  }
  return `${base}-${suffix}`
}

const resolvedTargetInstallPath = computed(() => {
  if (pathError.value) {
    return ''
  }
  const baseRoot = normalizeWindowsDirectoryPath(worldInstallRoot.value)
  if (!baseRoot) {
    return ''
  }
  return joinWindowsPath(baseRoot, buildSafeFolderSegment(worldName.value))
})

const nameConflictError = computed(() => {
  const trimmed = worldName.value.trim().toLowerCase()
  if (!trimmed) {
    return ''
  }
  const conflict = existingInstances.value.find(
    item => item.id !== createdInstanceId.value && item.name.trim().toLowerCase() === trimmed,
  )
  return conflict ? `已存在同名世界「${conflict.name}」，请更换名称` : ''
})

const installPathConflictError = computed(() => {
  const target = resolvedTargetInstallPath.value
  if (!target) {
    return ''
  }
  const conflict = existingInstances.value.find(
    item => item.id !== createdInstanceId.value
      && Boolean(item.installPath)
      && isSameOrNestedWindowsPath(target, item.installPath!),
  )
  if (!conflict) {
    return ''
  }
  return isSameWindowsPath(target, conflict.installPath!)
    ? `安装目录已被世界「${conflict.name}」占用，请更换名称或目录`
    : `安装目录与世界「${conflict.name}」的目录存在包含关系，请更换独立目录`
})

watch(worldName, (next, prev) => {
  if (
    createdInstanceId.value
    && next.trim() !== prev.trim()
    && next.trim() !== createdWorldName.value
    && !cleanAsciiFolderSegment(next)
  ) {
    sessionFallbackFolder.value = `world-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
  }
})

function formatSizeMb(bytes: number): string {
  if (bytes <= 0) return '< 1 MB'
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`
}

const tunnelPluginInstalled = ref(false)

onMounted(async () => {
  if (hasPermission('tunnel:read')) {
    void apiTunnel.getTunnelStatus()
      .then((res) => {
        tunnelPluginInstalled.value = Boolean(res?.data?.pluginInstalled)
      })
      .catch(() => {
        tunnelPluginInstalled.value = false
      })
  }
  if (!bridge) return
  try {
    const [prefs, suggested, proxy, instancesRes, discoveredRes] = await Promise.all([
      bridge.getDesktopPreferences().catch(() => null),
      bridge.suggestDefaultDataRoot().catch(() => null),
      bridge.getSystemProxyStatus(),
      hasPermission('instance:read') ? apiInstance.getInstanceList().catch(() => null) : Promise.resolve(null),
      bridge.discoverExistingDataRoots ? bridge.discoverExistingDataRoots().catch(() => []) : Promise.resolve([]),
    ])
    if (Array.isArray(discoveredRes)) {
      discoveredDataRoots.value = discoveredRes
    }
    if (Array.isArray(suggested?.drives)) {
      drives.value = suggested.drives
    }
    if (suggested && typeof suggested.freeGb === 'number') {
      fallbackSuggestedFreeGb.value = suggested.freeGb
    }
    if (prefs?.dataRoot) {
      dataRoot.value = prefs.dataRoot
    }
    else if (suggested?.path) {
      dataRoot.value = suggested.path
    }
    if (prefs?.defaultWorldRoot) {
      worldInstallRoot.value = prefs.defaultWorldRoot
      loadedDefaultWorldRoot.value = normalizeWindowsDirectoryPath(prefs.defaultWorldRoot)
    }
    else if (suggested?.path) {
      worldInstallRoot.value = joinWindowsPath(suggested.path, 'instances')
    }
    if (Array.isArray(instancesRes?.data)) {
      const list = instancesRes.data as InstanceItem[]
      existingInstances.value = list
      existingInstanceCount.value = list.length
      if (worldName.value === 'MyDSTWorld' && list.length > 0) {
        worldName.value = suggestUniqueWorldName(list.map(item => item.name), 'MyDSTWorld')
      }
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

async function attachExistingDataRoot(targetPath: string) {
  if (!bridge || !hasPermission('settings:write') || changingDataRoot.value) return
  changingDataRoot.value = true
  installError.value = ''
  try {
    const res = await bridge.changeDataRoot({
      nextDataRoot: targetPath,
      syncDefaultWorldRoot: true,
      mode: 'attach',
    })
    if (!res.ok || !res.preferences) {
      const msg = res.error || '关联已有数据目录失败'
      installError.value = msg
      message.error(msg)
      return
    }
    dataRoot.value = res.preferences.dataRoot
    worldInstallRoot.value = res.preferences.defaultWorldRoot
    loadedDefaultWorldRoot.value = normalizeWindowsDirectoryPath(res.preferences.defaultWorldRoot)
    const listRes = hasPermission('instance:read')
      ? await apiInstance.getInstanceList().catch(() => null)
      : null
    if (Array.isArray(listRes?.data)) {
      const list = listRes.data as InstanceItem[]
      existingInstances.value = list
      existingInstanceCount.value = list.length
      if (list.length > 0) {
        message.success(`已恢复已有数据目录，共找回 ${list.length} 个世界`)
        await router.replace(DESKTOP_PATHS.gallery)
        return
      }
    }
    message.success('已关联已有面板数据目录')
    discoveredDataRoots.value = bridge.discoverExistingDataRoots
      ? await bridge.discoverExistingDataRoots().catch(() => [])
      : []
  }
  catch (err) {
    const msg = err instanceof Error ? err.message : '关联已有数据目录失败'
    installError.value = msg
    message.error(msg)
  }
  finally {
    changingDataRoot.value = false
  }
}

async function handleAttachExistingDataRoot() {
  if (!bridge || !hasPermission('settings:write') || changingDataRoot.value) return
  const picked = await bridge.pickAsciiDirectory(dataRoot.value || worldInstallRoot.value)
  if (!picked.ok) {
    if (picked.error && picked.error !== '已取消选择') {
      message.warning(picked.error)
    }
    return
  }
  if (!picked.path) return
  if (dataRoot.value && isSameWindowsPath(picked.path, dataRoot.value)) {
    message.info('当前已在使用该数据目录')
    return
  }
  if (bridge.inspectDataRoot) {
    try {
      const inspect = await bridge.inspectDataRoot(picked.path)
      if (!inspect.ok) {
        message.error(inspect.error || '目标目录不可用')
        return
      }
      if (!inspect.hasDatabase) {
        message.warning('所选目录未检测到有效的面板数据库（panel\\bubblesharkpanel.sqlite）')
        return
      }
    }
    catch (err) {
      message.error(err instanceof Error ? err.message : '探测目标目录失败')
      return
    }
  }
  await attachExistingDataRoot(picked.path)
}

async function handleChangeDataRoot() {
  if (!bridge || !hasPermission('settings:write') || changingDataRoot.value) return
  const picked = await bridge.pickAsciiDirectory(dataRoot.value || worldInstallRoot.value)
  if (!picked.ok) {
    if (picked.error && picked.error !== '已取消选择') {
      message.warning(picked.error)
    }
    return
  }
  if (!picked.path) return
  if (dataRoot.value && isSameWindowsPath(picked.path, dataRoot.value)) {
    message.info('当前已在使用该数据目录')
    return
  }

  let mode: 'migrate' | 'attach' = 'migrate'
  if (bridge.inspectDataRoot) {
    const inspect = await bridge.inspectDataRoot(picked.path).catch(() => null)
    if (inspect) {
      if (!inspect.ok) {
        message.error(inspect.error || '目标目录不可用')
        return
      }
      if (inspect.hasDatabase) {
        mode = 'attach'
      }
      else if (!inspect.isEmpty) {
        message.warning('目标目录非空且未检测到面板数据库，请选择空目录或已有数据目录')
        return
      }
    }
  }

  if (mode === 'attach') {
    await attachExistingDataRoot(picked.path)
    return
  }

  changingDataRoot.value = true
  installError.value = ''
  try {
    const res = await bridge.changeDataRoot({
      nextDataRoot: picked.path,
      syncDefaultWorldRoot: true,
    })
    if (!res.ok || !res.preferences) {
      const msg = res.error || '更改数据目录失败'
      installError.value = msg
      message.error(msg)
      return
    }
    dataRoot.value = res.preferences.dataRoot
    worldInstallRoot.value = res.preferences.defaultWorldRoot
    loadedDefaultWorldRoot.value = normalizeWindowsDirectoryPath(res.preferences.defaultWorldRoot)
    message.success('数据目录与世界目录已同步更新')
  }
  catch (err) {
    const msg = err instanceof Error ? err.message : '更改数据目录失败'
    installError.value = msg
    message.error(msg)
  }
  finally {
    changingDataRoot.value = false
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

async function runInspectOfflinePackage(rawPath: string) {
  const trimmed = rawPath.trim()
  const seq = ++inspectSeq
  if (!trimmed) {
    offlinePackageInfo.value = null
    offlinePackageError.value = ''
    inspectingPackage.value = false
    return
  }
  inspectingPackage.value = true
  offlinePackageError.value = ''
  offlinePackageInfo.value = null
  try {
    const res = await apiInstance.inspectOfflinePackage(trimmed)
    if (seq !== inspectSeq) return
    offlinePackageInfo.value = res.data
    offlinePackagePath.value = res.data.packagePath
    installError.value = ''
  }
  catch (err) {
    if (seq !== inspectSeq) return
    offlinePackageInfo.value = null
    offlinePackageError.value = err instanceof Error ? err.message : '离线安装包预检失败'
  }
  finally {
    if (seq === inspectSeq) {
      inspectingPackage.value = false
    }
  }
}

async function handlePickOfflinePackage() {
  if (!bridge || preparing.value) return
  const picked = await bridge.pickOfflinePackage(offlinePackagePath.value || undefined)
  if (!picked.ok) {
    if (picked.error && picked.error !== '已取消选择') {
      offlinePackageError.value = picked.error
      message.warning(picked.error)
    }
    return
  }
  if (picked.path) {
    offlinePackagePath.value = picked.path
    await runInspectOfflinePackage(picked.path)
  }
}

function handleClearOfflinePackage() {
  inspectSeq += 1
  inspectingPackage.value = false
  offlinePackagePath.value = ''
  offlinePackageInfo.value = null
  offlinePackageError.value = ''
  installError.value = ''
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
            reject(new Error(current.lastError || progress?.failure?.message || (isOfflineMode.value ? '离线包导入失败' : '服务端下载失败')))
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
  if (preparing.value) {
    return
  }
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
  if (nameConflictError.value) {
    installError.value = nameConflictError.value
    return
  }
  if (installPathConflictError.value) {
    installError.value = installPathConflictError.value
    return
  }
  const isOffline = isOfflineMode.value
  const selectedOfflinePackagePath = isOffline ? offlinePackageInfo.value?.packagePath : undefined
  if (isOffline) {
    if (!selectedOfflinePackagePath || offlinePackageError.value) {
      installError.value = offlinePackageError.value || '请先选择有效的离线安装包'
      return
    }
    if (offlineSpaceError.value) {
      installError.value = offlineSpaceError.value
      return
    }
  }

  preparing.value = true
  installError.value = ''
  installPercent.value = 5
  installPhaseText.value = isOffline ? '正在校验离线安装包' : '正在准备本地环境'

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

    const baseRoot = normalizeWindowsDirectoryPath(worldInstallRoot.value)
    if (bridge && baseRoot && (!loadedDefaultWorldRoot.value || !isSameWindowsPath(baseRoot, loadedDefaultWorldRoot.value))) {
      await bridge.updateDesktopPreferences({ defaultWorldRoot: baseRoot })
      loadedDefaultWorldRoot.value = baseRoot
    }
    const trimmedName = worldName.value.trim()
    const folderName = buildSafeFolderSegment(trimmedName)
    const targetInstallPath = joinWindowsPath(baseRoot, folderName)
    if (createdInstanceId.value && createdInstallPath.value && isSameWindowsPath(createdInstallPath.value, targetInstallPath)) {
      installPhaseText.value = isOffline ? '正在从离线包导入服务端' : '正在重试下载 SteamCMD 与饥荒服务端'
      await apiInstance.updateInstance(createdInstanceId.value, {
        force: true,
        ...(selectedOfflinePackagePath ? { offlinePackagePath: selectedOfflinePackagePath } : {}),
      })
      await pollUntilInstalled(createdInstanceId.value)
    }
    else {
      if (createdInstanceId.value) {
        createRequestIdRef.value = createRequestId()
      }
      const createRes = await apiInstance.createInstance({
        nodeId,
        name: trimmedName,
        gameCode: '343050',
        requestId: createRequestIdRef.value,
        installPath: targetInstallPath,
        ...(selectedOfflinePackagePath ? { offlinePackagePath: selectedOfflinePackagePath } : {}),
      })
      const createdId = (createRes.data as { id?: string })?.id
      if (!createdId) {
        throw new Error('创建实例返回无效')
      }
      createdInstanceId.value = createdId
      createdInstallPath.value = targetInstallPath
      createdWorldName.value = trimmedName
      installPhaseText.value = isOffline ? '正在从离线包导入服务端' : '正在下载 SteamCMD 与饥荒服务端'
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

function continueWithoutToken() {
  if (savingToken.value) return
  tokenError.value = ''
  tokenMissing.value = false
  currentStep.value = 3
  void loadLocalSaves()
}

async function handleSaveToken() {
  if (savingToken.value) return
  const trimmed = clusterToken.value.trim()
  if (!trimmed) {
    tokenMissing.value = true
    return
  }
  tokenMissing.value = false
  if (!hasPermission('room:write')) {
    message.error('当前账号缺少保存房间配置权限')
    return
  }
  savingToken.value = true
  tokenError.value = ''
  try {
    const cfgRes = await apiCluster.getClusterConfig(createdInstanceId.value)
    const cfg = cfgRes.data
    await apiCluster.saveClusterConfig({
      instanceId: createdInstanceId.value,
      networkMode: 'public',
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
    message.success('令牌已保存，房间已切换为公网联机')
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
  if (importingSaveId.value) {
    return
  }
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

const joiningAsGuest = ref(false)
async function handleJoinAsGuest() {
  if (joiningAsGuest.value) return
  joiningAsGuest.value = true
  try {
    sessionStorage.setItem('bspDesktopSkippedWizard', '1')
    if (hasPermission('plugin:manage') && hasPermission('tunnel:manage')) {
      await apiTunnel.enableTunnelPlugin()
    }
    await router.replace({ path: DESKTOP_PATHS.tunnel, query: { mode: 'join' } })
  }
  catch (err) {
    message.warning(err instanceof Error ? err.message : '无法自动启用联机插件，可先进入桌面设置启用')
    await router.replace(DESKTOP_PATHS.tunnel)
  }
  finally {
    joiningAsGuest.value = false
  }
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
            <p v-if="nameConflictError" class="mt-1 text-xs text-red-400">
              {{ nameConflictError }}
            </p>
          </div>

          <div v-if="isFirstTimeSetup && hasPermission('settings:write')" class="rounded-lg border border-[#302922] bg-[#171412] p-3 space-y-2.5">
            <div class="flex items-center justify-between gap-2">
              <span class="field-label">面板数据目录</span>
              <span v-if="dataRootFreeGb !== null" class="text-xs text-[#A99C8F]">可用 {{ dataRootFreeGb }} GB</span>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="min-w-0 flex-1 truncate font-mono text-xs text-[#CBBFB3]" :title="dataRoot">
                {{ dataRoot }}
              </span>
              <div class="flex shrink-0 items-center gap-2">
                <NButton
                  size="small"
                  secondary
                  :disabled="preparing || changingDataRoot"
                  @click="handleAttachExistingDataRoot"
                >
                  关联已有数据
                </NButton>
                <NButton
                  size="small"
                  :loading="changingDataRoot"
                  :disabled="preparing || changingDataRoot"
                  @click="handleChangeDataRoot"
                >
                  更改数据目录
                </NButton>
              </div>
            </div>
            <div v-if="discoveredDataRoots.length > 0" class="space-y-1.5 border-t border-[#2A241E] pt-2">
              <div class="text-xs text-[#F5B36B]">
                检测到本机已有数据目录，可直接恢复旧世界
              </div>
              <div
                v-for="cand in discoveredDataRoots"
                :key="cand.path"
                class="flex flex-wrap items-center justify-between gap-2 rounded border border-[#342B22] bg-[#1D1814] px-2.5 py-1.5 text-xs"
              >
                <div class="min-w-0 flex-1">
                  <div class="truncate font-mono text-[#E4DAD0]" :title="cand.path">
                    {{ cand.path }}
                  </div>
                  <div class="text-[11px] text-[#A99C8F]">
                    {{ cand.source === 'recovered' ? '抢救恢复目录' : '本机已有目录' }} · {{ cand.instanceCount }} 个世界
                  </div>
                </div>
                <NButton
                  size="tiny"
                  type="primary"
                  :disabled="preparing || changingDataRoot"
                  @click="attachExistingDataRoot(cand.path)"
                >
                  恢复此目录
                </NButton>
              </div>
            </div>
          </div>

          <div>
            <div class="flex items-center justify-between mb-1">
              <span class="field-label">世界安装目录</span>
              <span v-if="freeGb !== null" class="text-xs text-[#A99C8F]">可用 {{ freeGb }} GB</span>
            </div>
            <div class="flex gap-2">
              <NInput v-model:value="worldInstallRoot" :disabled="preparing || changingDataRoot" placeholder="D:\BubbleSharkData\instances" />
              <NButton :disabled="preparing || changingDataRoot" @click="handlePickDirectory">
                选择目录
              </NButton>
            </div>
            <p v-if="pathError || installPathConflictError" class="mt-1 text-xs text-red-400">
              {{ pathError || installPathConflictError }}
            </p>
          </div>

          <div v-if="!isOfflineMode" class="proxy-row">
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

          <div v-else class="offline-pkg-card">
            <div class="flex items-center justify-between gap-2">
              <div class="flex min-w-0 items-center gap-2">
                <FaIcon name="i-lucide:package" class="shrink-0 text-sm text-[#E8923A]" />
                <span class="truncate text-sm text-[#F3EDE6]" :title="offlinePackageInfo!.packagePath">
                  {{ offlinePackageInfo!.fileName }}
                </span>
              </div>
              <NButton
                size="tiny"
                quaternary
                :loading="inspectingPackage"
                :disabled="preparing || changingDataRoot"
                @click="handlePickOfflinePackage"
              >
                更换
              </NButton>
            </div>
            <div class="mt-2 flex flex-wrap items-center gap-1.5">
              <NTag v-if="offlinePackageInfo!.gameVersion" size="small">
                版本 {{ offlinePackageInfo!.gameVersion }}
              </NTag>
              <NTag v-if="offlinePackageInfo!.buildId" size="small">
                Build {{ offlinePackageInfo!.buildId }}
              </NTag>
              <NTag size="small">
                需 {{ formatBytesToGb(offlinePackageInfo!.uncompressedSizeBytes) }} GB
              </NTag>
              <NTag v-if="offlinePackageInfo!.includesSteamcmd" size="small" type="warning">
                含 SteamCMD
              </NTag>
            </div>
          </div>

          <p v-if="offlinePackageError || offlineSpaceError" class="m-0 text-xs text-red-400">
            {{ offlinePackageError || offlineSpaceError }}
          </p>

          <div v-if="preparing" class="space-y-2 pt-2">
            <NProgress type="line" :percentage="installPercent" color="#E8923A" />
            <div class="text-xs text-[#CBBFB3]">
              {{ installPhaseText }}
            </div>
          </div>

          <NAlert v-if="installError" type="error">
            {{ installError }}
          </NAlert>

          <div v-if="hasPermission('instance:create') && hasPermission('instance:update')" class="flex items-center justify-between gap-2 pt-2">
            <NButton
              v-if="!isOfflineMode"
              :loading="inspectingPackage"
              :disabled="preparing || changingDataRoot"
              @click="handlePickOfflinePackage"
            >
              导入离线包
            </NButton>
            <NButton
              v-else
              :disabled="preparing || changingDataRoot || inspectingPackage"
              @click="handleClearOfflinePackage"
            >
              改用在线下载
            </NButton>
            <NButton
              type="primary"
              :loading="preparing"
              :disabled="!canSubmitStep1"
              @click="handleStartInstall"
            >
              {{
                preparing
                  ? (isOfflineMode ? '正在导入离线包...' : '正在下载服务端...')
                  : (isOfflineMode ? '创建并导入离线包' : '创建并下载服务端')
              }}
            </NButton>
          </div>

          <div
            v-if="hasPermission('tunnel:read') && tunnelPluginInstalled"
            class="border-t border-[#2D2620] pt-3 text-center"
          >
            <button
              type="button"
              class="cursor-pointer text-xs text-[#CBBFB3] transition-colors hover:text-[#F5B36B] disabled:opacity-50"
              :disabled="joiningAsGuest || preparing"
              @click="handleJoinAsGuest"
            >
              {{ joiningAsGuest ? '正在准备联机面板…' : '我是受邀朋友，直接输房间码加入 →' }}
            </button>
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
            :disabled="savingToken"
            :status="showTokenMissing ? 'error' : undefined"
            placeholder="粘贴 pds-g^KU_... 令牌"
          />

          <p class="text-xs text-[#A99C8F]">
            填写令牌并点击“保存并继续”将切换为公网联机；暂不配置可保持离线，稍后在房间设置中配置。
          </p>

          <NAlert v-if="tokenError" type="error">
            {{ tokenError }}
          </NAlert>

          <div class="flex justify-between pt-2">
            <NButton :disabled="savingToken" @click="continueWithoutToken">
              暂不配置，保持离线
            </NButton>
            <NButton
              v-if="hasPermission('room:write')"
              type="primary"
              :loading="savingToken"
              :disabled="savingToken"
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
            <NButton size="small" :loading="scanningSaves" :disabled="Boolean(importingSaveId)" @click="loadLocalSaves">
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
            <NButton type="primary" :disabled="Boolean(importingSaveId)" @click="enterCreatedWorkbench">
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

.offline-pkg-card {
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
