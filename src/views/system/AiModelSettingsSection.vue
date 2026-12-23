<script setup lang="ts">
import {
  NButton,
  NCollapse,
  NCollapseItem,
  NInput,
  NInputNumber,
  NSelect,
  NSwitch,
  NTag,
  useDialog,
  useMessage,
} from 'naive-ui'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import apiAi, {
  type AiModelProfileDto,
  type AiProtocol,
  type AiProviderPresetDto,
  type AiSearchProvider,
} from '@/api/modules/ai'
import { useAiAssistant } from '@/composables/useAiAssistant'

defineOptions({
  name: 'AiModelSettingsSection',
})

const props = withDefaults(defineProps<{
  variant?: 'web' | 'desktop'
}>(), {
  variant: 'web',
})

const { auth: hasPermission } = useAppAuth()
const message = useMessage()
const dialog = useDialog()
const assistant = useAiAssistant()

const loading = ref(false)
const runtimeMode = ref('docker')
const presets = ref<AiProviderPresetDto[]>([])
const profiles = ref<AiModelProfileDto[]>([])

// ── 内联配置编辑器（对标 DeepSeek Harness 两段式极简表单）─────────────────
const editorOpen = ref(false)
const editorTab = ref<'builtin' | 'custom'>('builtin')
const savingProfile = ref(false)
const testingProfile = ref(false)
const fetchingModels = ref(false)
const fetchedModels = ref<string[]>([])
const fetchModelsFeedback = ref<{ ok: boolean; text: string } | null>(null)
const editingHasKey = ref(false)
const editingKeyMasked = ref('')
const profileErrors = reactive({
  name: false,
  baseUrl: false,
  apiKey: false,
  model: false,
})

function clearProfileErrors() {
  profileErrors.name = false
  profileErrors.baseUrl = false
  profileErrors.apiKey = false
  profileErrors.model = false
}

const form = reactive({
  id: '' as string,
  name: '',
  presetId: 'deepseek',
  protocol: 'openai-compatible' as AiProtocol,
  baseUrl: '',
  apiKey: '',
  clearApiKey: false,
  model: '',
  allowLocalAddress: false,
  useSystemProxy: false,
  enableToolCalling: true,
  temperature: 0.2,
  isDefault: false,
  enabled: true,
})

const protocolOptions = [
  { label: 'OpenAI 兼容（DeepSeek / 智谱 / Ollama / 中转）', value: 'openai-compatible' },
  { label: 'Anthropic Claude（/v1/messages）', value: 'anthropic' },
  { label: 'Google Gemini（v1beta）', value: 'gemini' },
]

const builtinPresets = computed(() =>
  presets.value.filter(item => item.id !== 'custom'),
)

const builtinPresetOptions = computed(() =>
  builtinPresets.value.map(item => ({
    label: item.isFreeTierAvailable ? `${item.name}（含免费模型）` : item.name,
    value: item.id,
  })),
)

const selectedPreset = computed(() =>
  presets.value.find(item => item.id === form.presetId) ?? null,
)

const hasCustomDefault = computed(() =>
  profiles.value.some(p => p.isDefault && p.enabled),
)

const modelSelectOptions = computed(() => {
  const pool = new Set<string>()
  for (const m of fetchedModels.value) {
    if (m.trim()) pool.add(m.trim())
  }
  for (const m of selectedPreset.value?.suggestedModels ?? []) {
    if (m.trim()) pool.add(m.trim())
  }
  if (form.model.trim()) pool.add(form.model.trim())
  return [...pool].map(id => ({ label: id, value: id }))
})

const apiKeyPlaceholder = computed(() => {
  if (form.id && editingHasKey.value) {
    return `已保存 ${editingKeyMasked.value}，留空保持不变`
  }
  if (form.presetId === 'ollama') {
    return '本地 Ollama 无需填写 API 密钥'
  }
  return '填写 API 密钥'
})

const isDesktop = computed(() => props.variant === 'desktop')

function applyPreset(presetId: string, resetModel = true) {
  const preset = presets.value.find(item => item.id === presetId)
  if (!preset) return
  form.presetId = preset.id
  form.protocol = preset.protocol
  form.baseUrl = preset.defaultBaseUrl
  form.allowLocalAddress = preset.allowLocalAddressDefault
  form.useSystemProxy = preset.useSystemProxyDefault
  if (!form.id || presets.value.some(p => p.name === form.name)) {
    form.name = preset.id === 'custom' ? '' : preset.name
  }
  if (resetModel) {
    form.model = preset.suggestedModels[0] ?? ''
  }
  fetchedModels.value = []
  fetchModelsFeedback.value = null
  clearProfileErrors()
}

function handleSwitchEditorTab(tab: 'builtin' | 'custom') {
  if (editorTab.value === tab) return
  editorTab.value = tab
  fetchedModels.value = []
  fetchModelsFeedback.value = null
  clearProfileErrors()
  if (tab === 'custom') {
    form.presetId = 'custom'
    if (!form.id) {
      form.baseUrl = ''
      form.model = ''
      form.name = ''
    }
  }
  else {
    const firstBuiltin = builtinPresets.value[0]?.id ?? 'zhipu'
    const keepPreset = builtinPresets.value.some(p => p.id === form.presetId) ? form.presetId : firstBuiltin
    applyPreset(keepPreset, !form.id)
  }
}

function openCreateEditor() {
  form.id = ''
  form.name = ''
  form.apiKey = ''
  form.clearApiKey = false
  form.enableToolCalling = true
  form.temperature = 0.2
  form.isDefault = profiles.value.length === 0
  form.enabled = true
  editingHasKey.value = false
  editingKeyMasked.value = ''
  clearProfileErrors()
  fetchedModels.value = []
  fetchModelsFeedback.value = null
  editorTab.value = 'builtin'
  const defaultPreset = builtinPresets.value.find(p => p.id === 'deepseek')?.id
    ?? builtinPresets.value[0]?.id
    ?? 'custom'
  if (defaultPreset === 'custom') {
    editorTab.value = 'custom'
  }
  applyPreset(defaultPreset, true)
  editorOpen.value = true
}

function openEditEditor(profile: AiModelProfileDto) {
  form.id = profile.id
  form.name = profile.name
  form.presetId = profile.presetId
  form.protocol = profile.protocol
  form.baseUrl = profile.baseUrl
  form.apiKey = ''
  form.clearApiKey = false
  form.model = profile.model
  form.allowLocalAddress = profile.allowLocalAddress
  form.useSystemProxy = profile.useSystemProxy
  form.enableToolCalling = profile.enableToolCalling
  form.temperature = profile.temperature
  form.isDefault = profile.isDefault
  form.enabled = profile.enabled
  editingHasKey.value = profile.hasApiKey
  editingKeyMasked.value = profile.apiKeyMasked
  fetchedModels.value = []
  fetchModelsFeedback.value = null
  clearProfileErrors()
  editorTab.value = profile.presetId === 'custom' || !builtinPresets.value.some(p => p.id === profile.presetId)
    ? 'custom'
    : 'builtin'
  editorOpen.value = true
}

function closeEditor() {
  editorOpen.value = false
  clearProfileErrors()
  fetchModelsFeedback.value = null
}

async function loadAll() {
  if (!hasPermission('settings:read')) return
  loading.value = true
  try {
    const [presetRes, profileRes, searchRes] = await Promise.all([
      apiAi.getPresets(),
      apiAi.listProfiles(),
      apiAi.getSearchConfig(),
    ])
    runtimeMode.value = presetRes.data.runtimeMode
    presets.value = presetRes.data.presets
    profiles.value = profileRes.data.profiles

    const sc = searchRes.data.config
    searchForm.provider = sc.provider
    searchForm.baseUrl = sc.baseUrl
    searchForm.apiKey = ''
    searchForm.clearApiKey = false
    searchForm.allowLocalAddress = sc.allowLocalAddress
    searchForm.useSystemProxy = sc.useSystemProxy
    searchForm.enabled = sc.enabled
    searchHasKey.value = sc.hasApiKey
    searchKeyMasked.value = sc.apiKeyMasked
    if (sc.provider !== 'none') {
      searchExpanded.value = true
    }
  }
  catch {
    message.error('加载 AI 模型配置失败')
  }
  finally {
    loading.value = false
  }
}

async function handleFetchModels() {
  if (!hasPermission('settings:write')) return
  fetchingModels.value = true
  fetchModelsFeedback.value = null
  try {
    const res = await apiAi.fetchProviderModels({
      id: form.id || undefined,
      protocol: form.protocol,
      baseUrl: form.baseUrl,
      apiKey: form.apiKey || undefined,
      allowLocalAddress: form.allowLocalAddress,
      useSystemProxy: form.useSystemProxy,
    })
    if (res.data.ok && res.data.models.length > 0) {
      fetchedModels.value = res.data.models
      if (!form.model.trim()) {
        form.model = res.data.models[0] ?? ''
      }
      fetchModelsFeedback.value = {
        ok: true,
        text: res.data.message || `已获取 ${res.data.models.length} 个可用模型`,
      }
    }
    else {
      fetchModelsFeedback.value = {
        ok: false,
        text: res.data.message || '未获取到可用模型，可手动输入模型名称',
      }
    }
  }
  catch (error) {
    fetchModelsFeedback.value = {
      ok: false,
      text: error instanceof Error ? error.message : '获取模型列表失败',
    }
  }
  finally {
    fetchingModels.value = false
  }
}

async function handleTestEditorProfile() {
  if (!hasPermission('settings:write')) return
  clearProfileErrors()
  if (editorTab.value === 'custom' && !form.baseUrl.trim()) {
    profileErrors.baseUrl = true
  }
  if (form.presetId !== 'ollama' && !form.apiKey.trim() && !editingHasKey.value) {
    profileErrors.apiKey = true
  }
  if (!form.model.trim()) {
    profileErrors.model = true
  }
  if (profileErrors.baseUrl || profileErrors.apiKey || profileErrors.model) {
    return
  }

  testingProfile.value = true
  try {
    const res = await apiAi.testProfile({
      id: form.id || undefined,
      protocol: form.protocol,
      baseUrl: form.baseUrl,
      apiKey: form.apiKey || undefined,
      model: form.model,
      allowLocalAddress: form.allowLocalAddress,
      useSystemProxy: form.useSystemProxy,
    })
    if (res.data.ok) {
      const text = res.data.replyPreview
        ? `${res.data.message}（响应：${res.data.replyPreview}）`
        : res.data.message
      message.success(text)
    }
    else {
      message.error(res.data.message)
    }
  }
  catch (error) {
    message.error(error instanceof Error ? error.message : '测试失败')
  }
  finally {
    testingProfile.value = false
  }
}

async function handleTestSavedProfile(profile: AiModelProfileDto) {
  if (!hasPermission('settings:write')) return
  const loadingMsg = message.loading(`正在测试「${profile.name}」…`, { duration: 0 })
  try {
    const res = await apiAi.testProfile({ id: profile.id })
    if (res.data.ok) message.success(`${profile.name}：${res.data.message}`)
    else message.error(`${profile.name}：${res.data.message}`)
  }
  finally {
    loadingMsg.destroy()
  }
}

async function handleSaveProfile() {
  if (!hasPermission('settings:write')) return
  clearProfileErrors()
  const finalName = form.name.trim() || selectedPreset.value?.name || form.model.trim()
  if (!finalName) {
    profileErrors.name = true
  }
  if (editorTab.value === 'custom' && !form.baseUrl.trim()) {
    profileErrors.baseUrl = true
  }
  if (!form.model.trim()) {
    profileErrors.model = true
  }
  if (profileErrors.name || profileErrors.baseUrl || profileErrors.model) {
    return
  }
  savingProfile.value = true
  try {
    await apiAi.saveProfile({
      id: form.id || undefined,
      name: finalName,
      presetId: form.presetId,
      protocol: form.protocol,
      baseUrl: form.baseUrl,
      apiKey: form.apiKey || undefined,
      clearApiKey: form.clearApiKey,
      model: form.model.trim(),
      allowLocalAddress: form.allowLocalAddress,
      useSystemProxy: form.useSystemProxy,
      enableToolCalling: form.enableToolCalling,
      temperature: form.temperature,
      isDefault: form.isDefault,
      enabled: form.enabled,
    })
    message.success('模型配置已保存')
    editorOpen.value = false
    await loadAll()
  }
  catch (error) {
    message.error(error instanceof Error ? error.message : '保存模型配置失败')
  }
  finally {
    savingProfile.value = false
  }
}

async function handleSetDefault(profile: AiModelProfileDto) {
  if (!hasPermission('settings:write')) return
  await apiAi.saveProfile({
    id: profile.id,
    name: profile.name,
    presetId: profile.presetId,
    protocol: profile.protocol,
    baseUrl: profile.baseUrl,
    model: profile.model,
    allowLocalAddress: profile.allowLocalAddress,
    useSystemProxy: profile.useSystemProxy,
    enableToolCalling: profile.enableToolCalling,
    temperature: profile.temperature,
    isDefault: true,
    enabled: true,
  })
  message.success(`已设「${profile.name}」为默认模型`)
  await loadAll()
}

function handleDeleteProfile(profile: AiModelProfileDto) {
  if (!hasPermission('settings:write')) return
  dialog.warning({
    title: '删除模型',
    content: `确定删除「${profile.name}」吗？历史会话仍会保留，新对话将自动回退本地离线规则诊断或其他启用模型。`,
    positiveText: '删除',
    negativeText: '取消',
    onPositiveClick: async () => {
      await apiAi.deleteProfile(profile.id)
      if (form.id === profile.id) {
        editorOpen.value = false
      }
      message.success('已删除模型')
      await loadAll()
    },
  })
}

// ── 联网搜索可选配置（关闭时紧凑折叠）────────────────────────────────────
const searchExpanded = ref(false)
const privacyExpanded = ref(false)
const searchSaving = ref(false)
const searchTesting = ref(false)
const searchHasKey = ref(false)
const searchKeyMasked = ref('')
const searchBaseUrlInputRef = ref<InstanceType<typeof NInput> | null>(null)
const searchApiKeyInputRef = ref<InstanceType<typeof NInput> | null>(null)
const searchErrors = reactive({
  baseUrl: false,
  apiKey: false,
})
const searchForm = reactive({
  provider: 'none' as AiSearchProvider,
  baseUrl: '',
  apiKey: '',
  clearApiKey: false,
  allowLocalAddress: false,
  useSystemProxy: true,
  enabled: false,
})

const searchProviderOptions = [
  { label: '关闭（仅查 Steam 创意工坊 Mod 信息 / 模型自带联网）', value: 'none' },
  { label: '博查 Bocha（国内直连，中文搜索推荐，需 API Key）', value: 'bocha' },
  { label: 'Tavily Search（每月含免费额度，需 API Key）', value: 'tavily' },
  { label: 'Brave Search（英文资料丰富，需 API Key）', value: 'brave' },
  { label: 'SearXNG（自建开源聚合搜索，免 Key）', value: 'searxng' },
]

function clearSearchErrors() {
  searchErrors.baseUrl = false
  searchErrors.apiKey = false
}

function validateSearchRequiredFields(): boolean {
  clearSearchErrors()
  if (searchForm.provider === 'searxng' && !searchForm.baseUrl.trim()) {
    searchErrors.baseUrl = true
    searchBaseUrlInputRef.value?.focus()
    return false
  }
  if (searchForm.provider !== 'searxng' && searchForm.provider !== 'none' && !searchForm.apiKey.trim() && !searchHasKey.value) {
    searchErrors.apiKey = true
    searchApiKeyInputRef.value?.focus()
    return false
  }
  return true
}

const searchApiKeyPlaceholder = computed(() => {
  if (searchForm.provider === 'searxng') return '无鉴权可留空'
  if (searchHasKey.value) return '留空保留原密钥'
  return '填写 API Key'
})

async function handleTestSearch() {
  if (!hasPermission('settings:write')) return
  if (!validateSearchRequiredFields()) return
  searchTesting.value = true
  try {
    const res = await apiAi.testSearchConfig({
      provider: searchForm.provider,
      baseUrl: searchForm.baseUrl,
      apiKey: searchForm.apiKey || undefined,
      allowLocalAddress: searchForm.allowLocalAddress,
      useSystemProxy: searchForm.useSystemProxy,
    })
    if (res.data.ok) message.success(res.data.message)
    else message.error(res.data.message)
  }
  catch (error) {
    message.error(error instanceof Error ? error.message : '测试失败')
  }
  finally {
    searchTesting.value = false
  }
}

async function handleSaveSearch() {
  if (!hasPermission('settings:write')) return
  if (searchForm.provider !== 'none' && searchForm.enabled && !validateSearchRequiredFields()) {
    return
  }
  searchSaving.value = true
  try {
    const res = await apiAi.saveSearchConfig({
      provider: searchForm.provider,
      baseUrl: searchForm.baseUrl,
      apiKey: searchForm.apiKey || undefined,
      clearApiKey: searchForm.clearApiKey,
      allowLocalAddress: searchForm.allowLocalAddress,
      useSystemProxy: searchForm.useSystemProxy,
      enabled: searchForm.provider !== 'none' && searchForm.enabled,
    })
    searchHasKey.value = res.data.config.hasApiKey
    searchKeyMasked.value = res.data.config.apiKeyMasked
    searchForm.apiKey = ''
    searchForm.clearApiKey = false
    clearSearchErrors()
    message.success('联网搜索配置已保存')
  }
  catch (error) {
    message.error(error instanceof Error ? error.message : '保存失败')
  }
  finally {
    searchSaving.value = false
  }
}

watch(() => searchForm.baseUrl, () => {
  searchErrors.baseUrl = false
})

watch(() => searchForm.apiKey, () => {
  searchErrors.apiKey = false
})

watch([() => searchForm.provider, searchExpanded], () => {
  clearSearchErrors()
})

watch(() => form.name, () => {
  profileErrors.name = false
})

watch(() => form.baseUrl, () => {
  profileErrors.baseUrl = false
})

watch(() => form.apiKey, () => {
  profileErrors.apiKey = false
})

watch(() => form.model, () => {
  profileErrors.model = false
})

onMounted(() => {
  void loadAll()
})
</script>

<template>
  <div class="flex flex-col gap-4">
    <!-- ── 模型提供商列表与极简内联配置 ────────────────────────────────── -->
    <section
      class="rounded-xl border p-4 flex flex-col gap-3 text-xs"
      :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
    >
      <div class="flex items-center justify-between gap-4">
        <div class="flex flex-col gap-0.5 min-w-0 flex-1">
          <h2
            class="m-0 text-sm font-medium"
            :class="isDesktop ? 'text-[#F6EFE8]' : 'text-foreground'"
          >
            模型
          </h2>
          <p
            class="m-0"
            :class="isDesktop ? 'text-[#9E9388]' : 'text-muted-foreground'"
          >
            内置本地离线规则诊断开箱即用；填入模型 API 密钥即可启用对话与只读取证。
          </p>
        </div>
        <NButton
          v-if="hasPermission('settings:write') && !editorOpen"
          size="small"
          secondary
          class="shrink-0"
          @click="openCreateEditor"
        >
          <template #icon>
            <FaIcon name="ri:add-line" class="size-3.5" />
          </template>
          添加模型
        </NButton>
      </div>

      <!-- 模型列表 -->
      <div class="flex flex-col gap-2.5">
        <!-- 固定首行：本地离线规则诊断 -->
        <div
          class="flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5"
          :class="isDesktop
            ? 'border-[#322B24] bg-[#14110E]'
            : 'border-border bg-background'"
        >
          <div class="flex items-center gap-2.5 min-w-0">
            <span class="size-2 shrink-0 rounded-full bg-emerald-400" />
            <span class="text-sm font-medium truncate">本地离线规则诊断</span>
            <span class="text-xs text-emerald-500 shrink-0">已就绪</span>
            <NTag v-if="!hasCustomDefault" size="tiny" :bordered="false" type="success">
              默认
            </NTag>
          </div>
          <span
            class="text-[11px] shrink-0"
            :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'"
          >
            内置引擎
          </span>
        </div>

        <!-- 已配置的自定义模型 -->
        <div
          v-for="profile in profiles"
          :key="profile.id"
          class="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3.5 py-2.5 transition-colors"
          :class="[
            isDesktop
              ? 'border-[#322B24] bg-[#14110E]'
              : 'border-border bg-background',
            editorOpen && form.id === profile.id
              ? (isDesktop ? 'border-[#E8923A]/70' : 'border-primary/70')
              : '',
          ]"
        >
          <div class="flex items-center gap-2.5 min-w-0 flex-wrap">
            <span
              class="size-2 shrink-0 rounded-full"
              :class="profile.enabled ? 'bg-emerald-400' : 'bg-zinc-500'"
            />
            <span class="text-sm font-medium">{{ profile.name }}</span>
            <NTag size="tiny" :bordered="false">
              {{ profile.model }}
            </NTag>
            <NTag v-if="profile.isDefault" size="tiny" type="success" :bordered="false">
              默认
            </NTag>
            <NTag v-if="!profile.enabled" size="tiny" :bordered="false">
              已停用
            </NTag>
            <span
              class="text-[11px] font-mono"
              :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'"
            >
              {{ profile.hasApiKey ? profile.apiKeyMasked : '免密钥' }}
            </span>
          </div>

          <div v-if="hasPermission('settings:write')" class="flex items-center gap-1 shrink-0">
            <NButton size="tiny" quaternary @click="handleTestSavedProfile(profile)">
              测试
            </NButton>
            <NButton
              v-if="!profile.isDefault && profile.enabled"
              size="tiny"
              quaternary
              @click="handleSetDefault(profile)"
            >
              设为默认
            </NButton>
            <NButton size="tiny" secondary @click="openEditEditor(profile)">
              编辑
            </NButton>
            <NButton
              size="tiny"
              quaternary
              aria-label="删除模型"
              class="opacity-70 hover:opacity-100 hover:text-red-400"
              @click="handleDeleteProfile(profile)"
            >
              <template #icon>
                <FaIcon name="ri:delete-bin-line" class="size-3.5" />
              </template>
            </NButton>
          </div>
        </div>

        <div v-if="!loading && profiles.length === 0 && !editorOpen" class="px-1 text-xs" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
          暂未添加外部模型提供商，当前默认使用本地离线规则诊断。
        </div>
      </div>

      <!-- 两段式内联配置卡片 -->
      <div
        v-if="editorOpen && hasPermission('settings:write')"
        class="rounded-lg border p-4 flex flex-col gap-4 text-xs"
        :class="isDesktop
          ? 'border-[#362E26] bg-[#14110E]'
          : 'border-border bg-background'"
      >
        <!-- 分段切换器 -->
        <div
          class="inline-flex rounded-lg p-1 gap-1 border"
          :class="isDesktop
            ? 'border-[#2E2720] bg-[#110E0C]'
            : 'border-border bg-muted/50'"
        >
          <button
            type="button"
            class="cursor-pointer rounded-md px-3 py-1.5 text-xs font-medium transition-colors"
            :class="editorTab === 'builtin'
              ? (isDesktop ? 'bg-[#2C241D] text-[#F6EFE8]' : 'bg-background text-foreground shadow-xs')
              : (isDesktop ? 'text-[#9E9388] hover:text-[#E5DCD2]' : 'text-muted-foreground hover:text-foreground')"
            @click="handleSwitchEditorTab('builtin')"
          >
            内置提供商
          </button>
          <button
            type="button"
            class="cursor-pointer rounded-md px-3 py-1.5 text-xs font-medium transition-colors"
            :class="editorTab === 'custom'
              ? (isDesktop ? 'bg-[#2C241D] text-[#F6EFE8]' : 'bg-background text-foreground shadow-xs')
              : (isDesktop ? 'text-[#9E9388] hover:text-[#E5DCD2]' : 'text-muted-foreground hover:text-foreground')"
            @click="handleSwitchEditorTab('custom')"
          >
            自定义 API
          </button>
        </div>

        <!-- 内置提供商（精简 3 步） -->
        <template v-if="editorTab === 'builtin'">
          <p class="m-0 text-[11px]" :class="isDesktop ? 'text-[#9E9388]' : 'text-muted-foreground'">
            从内置目录选择提供商，填入 API 密钥并选择模型即可使用。
          </p>

          <div class="flex flex-col gap-1.5">
            <label class="block font-medium">提供商</label>
            <NSelect
              :value="form.presetId"
              size="small"
              :options="builtinPresetOptions"
              filterable
              @update:value="(v: string) => applyPreset(v, true)"
            />
            <div v-if="selectedPreset?.docHint" class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
              {{ selectedPreset.docHint }}
            </div>
            <div v-if="form.presetId === 'ollama' && runtimeMode === 'docker'" class="text-[11px] text-amber-500">
              Docker 模式已自动指向 host.docker.internal；如 Ollama 在其他主机请在「高级设置」中修改。
            </div>
          </div>

          <div class="flex flex-col gap-1.5">
            <label class="block font-medium">API 密钥</label>
            <NInput
              v-model:value="form.apiKey"
              size="small"
              type="password"
              show-password-on="click"
              :status="profileErrors.apiKey ? 'error' : undefined"
              :placeholder="apiKeyPlaceholder"
            />
          </div>

          <div class="flex flex-col gap-1.5">
            <div class="flex items-center justify-between gap-2">
              <label class="font-medium">模型</label>
              <NButton
                size="tiny"
                secondary
                :loading="fetchingModels"
                @click="handleFetchModels"
              >
                获取可用模型
              </NButton>
            </div>
            <NSelect
              :value="form.model || null"
              size="small"
              filterable
              tag
              clearable
              :status="profileErrors.model ? 'error' : undefined"
              placeholder="选择推荐模型，或直接输入模型 ID"
              :options="modelSelectOptions"
              @update:value="(v: string | null) => { form.model = v ?? '' }"
            />
            <div
              v-if="fetchModelsFeedback"
              class="text-[11px]"
              :class="fetchModelsFeedback.ok ? 'text-emerald-500' : 'text-amber-500'"
            >
              {{ fetchModelsFeedback.text }}
            </div>
          </div>
        </template>

        <!-- 自定义 API -->
        <template v-else>
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div class="flex flex-col gap-1.5">
              <label class="block font-medium">显示名称</label>
              <NInput
                v-model:value="form.name"
                size="small"
                :status="profileErrors.name ? 'error' : undefined"
                placeholder="例如：中转站 Claude"
              />
            </div>
            <div class="flex flex-col gap-1.5">
              <label class="block font-medium">接口协议</label>
              <NSelect v-model:value="form.protocol" size="small" :options="protocolOptions" />
            </div>
          </div>

          <div class="flex flex-col gap-1.5">
            <label class="block font-medium">接口地址（Base URL）</label>
            <NInput
              v-model:value="form.baseUrl"
              size="small"
              :status="profileErrors.baseUrl ? 'error' : undefined"
              placeholder="https://api.example.com/v1"
            />
          </div>

          <div class="flex flex-col gap-1.5">
            <label class="block font-medium">API 密钥</label>
            <NInput
              v-model:value="form.apiKey"
              size="small"
              type="password"
              show-password-on="click"
              :status="profileErrors.apiKey ? 'error' : undefined"
              :placeholder="apiKeyPlaceholder"
            />
          </div>

          <div class="flex flex-col gap-1.5">
            <div class="flex items-center justify-between gap-2">
              <label class="font-medium">模型</label>
              <NButton
                size="tiny"
                secondary
                :loading="fetchingModels"
                @click="handleFetchModels"
              >
                获取可用模型
              </NButton>
            </div>
            <NSelect
              :value="form.model || null"
              size="small"
              filterable
              tag
              clearable
              :status="profileErrors.model ? 'error' : undefined"
              placeholder="输入模型 ID 或点右上角拉取列表"
              :options="modelSelectOptions"
              @update:value="(v: string | null) => { form.model = v ?? '' }"
            />
            <div
              v-if="fetchModelsFeedback"
              class="text-[11px]"
              :class="fetchModelsFeedback.ok ? 'text-emerald-500' : 'text-amber-500'"
            >
              {{ fetchModelsFeedback.text }}
            </div>
          </div>
        </template>

        <!-- 高级设置（默认收起） -->
        <NCollapse>
          <NCollapseItem title="高级设置" name="advanced">
            <div class="flex flex-col gap-3 pt-1">
              <div v-if="editorTab === 'builtin'" class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div class="flex flex-col gap-1">
                  <label class="block">显示名称</label>
                  <NInput v-model:value="form.name" size="small" placeholder="留空使用提供商默认名" />
                </div>
                <div class="flex flex-col gap-1">
                  <label class="block">覆盖接口地址（Base URL）</label>
                  <NInput v-model:value="form.baseUrl" size="small" placeholder="留空使用官方地址" />
                </div>
              </div>

              <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div
                  class="flex items-center justify-between gap-3 rounded-lg border px-3 py-2"
                  :class="isDesktop ? 'border-[#2A231D] bg-[#181512]/80' : 'border-border/70 bg-muted/25'"
                >
                  <div class="flex flex-col gap-0.5 min-w-0">
                    <span class="font-medium" :class="isDesktop ? 'text-[#E5DCD2]' : 'text-foreground'">回复随机度（温度）</span>
                    <span class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">越低越严谨，排障建议 0.2</span>
                  </div>
                  <NInputNumber v-model:value="form.temperature" size="small" :min="0" :max="2" :step="0.1" class="shrink-0" style="width: 88px;" />
                </div>

                <div
                  class="flex items-center justify-between gap-3 rounded-lg border px-3 py-2"
                  :class="isDesktop ? 'border-[#2A231D] bg-[#181512]/80' : 'border-border/70 bg-muted/25'"
                >
                  <div class="flex flex-col gap-0.5 min-w-0">
                    <span class="font-medium" :class="isDesktop ? 'text-[#E5DCD2]' : 'text-foreground'">只读取证工具</span>
                    <span class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">排障时自动查阅日志与 Mod</span>
                  </div>
                  <NSwitch v-model:value="form.enableToolCalling" size="small" class="shrink-0" />
                </div>

                <div
                  class="flex items-center justify-between gap-3 rounded-lg border px-3 py-2"
                  :class="isDesktop ? 'border-[#2A231D] bg-[#181512]/80' : 'border-border/70 bg-muted/25'"
                >
                  <div class="flex flex-col gap-0.5 min-w-0">
                    <span class="font-medium" :class="isDesktop ? 'text-[#E5DCD2]' : 'text-foreground'">启用此模型</span>
                    <span class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">关闭后不在对话列表显示</span>
                  </div>
                  <NSwitch v-model:value="form.enabled" size="small" class="shrink-0" />
                </div>

                <div
                  class="flex items-center justify-between gap-3 rounded-lg border px-3 py-2"
                  :class="isDesktop ? 'border-[#2A231D] bg-[#181512]/80' : 'border-border/70 bg-muted/25'"
                >
                  <div class="flex flex-col gap-0.5 min-w-0">
                    <span class="font-medium" :class="isDesktop ? 'text-[#E5DCD2]' : 'text-foreground'">设为默认模型</span>
                    <span class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">新对话默认优先选用</span>
                  </div>
                  <NSwitch v-model:value="form.isDefault" size="small" class="shrink-0" />
                </div>

                <div
                  class="flex items-center justify-between gap-3 rounded-lg border px-3 py-2"
                  :class="isDesktop ? 'border-[#2A231D] bg-[#181512]/80' : 'border-border/70 bg-muted/25'"
                >
                  <div class="flex flex-col gap-0.5 min-w-0">
                    <span class="font-medium" :class="isDesktop ? 'text-[#E5DCD2]' : 'text-foreground'">允许本地/内网地址</span>
                    <span class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">连本机 Ollama 等内网服务时开启</span>
                  </div>
                  <NSwitch v-model:value="form.allowLocalAddress" size="small" class="shrink-0" />
                </div>

                <div
                  class="flex items-center justify-between gap-3 rounded-lg border px-3 py-2"
                  :class="isDesktop ? 'border-[#2A231D] bg-[#181512]/80' : 'border-border/70 bg-muted/25'"
                >
                  <div class="flex flex-col gap-0.5 min-w-0">
                    <span class="font-medium" :class="isDesktop ? 'text-[#E5DCD2]' : 'text-foreground'">遵循面板代理</span>
                    <span class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">经由面板全局代理转发请求</span>
                  </div>
                  <NSwitch v-model:value="form.useSystemProxy" size="small" class="shrink-0" />
                </div>
              </div>
            </div>
          </NCollapseItem>
        </NCollapse>

        <div class="flex items-center justify-between gap-3 pt-2.5 border-t" :class="isDesktop ? 'border-[#29231D]' : 'border-border/70'">
          <NButton size="small" secondary class="shrink-0" :loading="testingProfile" @click="handleTestEditorProfile">
            测试连接
          </NButton>
          <div class="flex items-center gap-2 shrink-0">
            <NButton size="small" @click="closeEditor">
              取消
            </NButton>
            <NButton size="small" type="primary" :loading="savingProfile" @click="handleSaveProfile">
              保存
            </NButton>
          </div>
        </div>
      </div>
    </section>

    <!-- ── 联网搜索源（可选，未启用时单行紧凑展示）──────────────────────── -->
    <section
      class="rounded-xl border p-4 flex flex-col gap-3 text-xs"
      :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
    >
      <div class="flex items-center justify-between gap-4">
        <div class="flex flex-col gap-0.5 min-w-0 flex-1">
          <div class="flex items-center gap-2 text-sm font-medium" :class="isDesktop ? 'text-[#F6EFE8]' : 'text-foreground'">
            <span>联网搜索源（可选）</span>
            <NTag
              v-if="searchForm.provider !== 'none' && searchForm.enabled"
              size="tiny"
              type="success"
              :bordered="false"
            >
              已启用
            </NTag>
          </div>
          <div class="leading-relaxed" :class="isDesktop ? 'text-[#9E9388]' : 'text-muted-foreground'">
            DeepSeek 等模型 API 默认无法搜索网页；配置搜索接口后可实时查全网（未配置时仅可查 Steam 创意工坊 Mod 信息，Gemini / Claude 自带联网）。
          </div>
        </div>
        <NButton
          size="small"
          secondary
          class="shrink-0"
          @click="searchExpanded = !searchExpanded"
        >
          <template #icon>
            <FaIcon :name="searchExpanded ? 'ri:arrow-up-s-line' : 'ri:arrow-down-s-line'" class="size-3.5" />
          </template>
          {{ searchExpanded ? '收起' : '展开' }}
        </NButton>
      </div>

      <template v-if="searchExpanded">
        <div class="flex flex-col gap-3 sm:flex-row sm:items-center pt-3 border-t" :class="isDesktop ? 'border-[#29231D]' : 'border-border/70'">
          <div class="flex items-center gap-3 min-w-0 flex-1">
            <label class="shrink-0 font-medium" :class="isDesktop ? 'text-[#E5DCD2]' : 'text-foreground'">搜索引擎</label>
            <NSelect
              v-model:value="searchForm.provider"
              size="small"
              class="min-w-0 flex-1"
              :disabled="!hasPermission('settings:write')"
              :options="searchProviderOptions"
            />
          </div>

          <div
            v-if="searchForm.provider !== 'none'"
            class="shrink-0 flex items-center justify-between gap-3 rounded-lg border px-3 py-1.5 min-h-[28px]"
            :class="isDesktop ? 'border-[#2A231D] bg-[#14110E]' : 'border-border/70 bg-muted/25'"
          >
            <span class="font-medium" :class="isDesktop ? 'text-[#E5DCD2]' : 'text-foreground'">启用该搜索源</span>
            <NSwitch
              v-model:value="searchForm.enabled"
              size="small"
              class="shrink-0"
              :disabled="!hasPermission('settings:write')"
            />
          </div>
        </div>

        <template v-if="searchForm.provider !== 'none'">
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div class="flex flex-col gap-1.5">
              <label>{{ searchForm.provider === 'searxng' ? 'SearXNG 服务地址（必填）' : '自定义地址（可选）' }}</label>
              <NInput
                ref="searchBaseUrlInputRef"
                v-model:value="searchForm.baseUrl"
                size="small"
                :status="searchErrors.baseUrl ? 'error' : undefined"
                :disabled="!hasPermission('settings:write')"
                :placeholder="searchForm.provider === 'searxng' ? '例如 http://127.0.0.1:8080' : '留空使用官方 API'"
              />
            </div>

            <div class="flex flex-col gap-1.5">
              <label>API Key {{ searchHasKey ? `（已保存：${searchKeyMasked}）` : '' }}</label>
              <NInput
                ref="searchApiKeyInputRef"
                v-model:value="searchForm.apiKey"
                size="small"
                type="password"
                show-password-on="click"
                :status="searchErrors.apiKey ? 'error' : undefined"
                :disabled="!hasPermission('settings:write')"
                :placeholder="searchApiKeyPlaceholder"
              />
            </div>
          </div>

          <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div
              class="flex items-center justify-between gap-3 rounded-lg border px-3 py-2"
              :class="isDesktop ? 'border-[#2A231D] bg-[#14110E]' : 'border-border/70 bg-muted/25'"
            >
              <div class="flex flex-col gap-0.5 min-w-0">
                <span class="font-medium" :class="isDesktop ? 'text-[#E5DCD2]' : 'text-foreground'">允许本地/内网地址</span>
                <span class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">连本机或局域网 SearXNG 时开启</span>
              </div>
              <NSwitch v-model:value="searchForm.allowLocalAddress" size="small" class="shrink-0" :disabled="!hasPermission('settings:write')" />
            </div>

            <div
              class="flex items-center justify-between gap-3 rounded-lg border px-3 py-2"
              :class="isDesktop ? 'border-[#2A231D] bg-[#14110E]' : 'border-border/70 bg-muted/25'"
            >
              <div class="flex flex-col gap-0.5 min-w-0">
                <span class="font-medium" :class="isDesktop ? 'text-[#E5DCD2]' : 'text-foreground'">遵循面板代理</span>
                <span class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">经由面板全局代理转发搜索</span>
              </div>
              <NSwitch v-model:value="searchForm.useSystemProxy" size="small" class="shrink-0" :disabled="!hasPermission('settings:write')" />
            </div>
          </div>
        </template>

        <div
          v-if="hasPermission('settings:write')"
          class="flex items-center justify-between gap-3 pt-2.5 border-t"
          :class="isDesktop ? 'border-[#29231D]' : 'border-border/70'"
        >
          <NButton
            v-if="searchForm.provider !== 'none'"
            size="small"
            secondary
            class="shrink-0"
            :loading="searchTesting"
            @click="handleTestSearch"
          >
            测试搜索
          </NButton>
          <div v-else />
          <NButton size="small" type="primary" class="shrink-0" :loading="searchSaving" @click="handleSaveSearch">
            保存搜索配置
          </NButton>
        </div>
      </template>
    </section>

    <!-- ── 隐私脱敏偏好（默认收起，与上方卡片同规格）───────────────────── -->
    <section
      class="rounded-xl border p-4 flex flex-col gap-3 text-xs"
      :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
    >
      <div class="flex items-center justify-between gap-4">
        <div class="flex flex-col gap-0.5 min-w-0 flex-1">
          <div class="text-sm font-medium" :class="isDesktop ? 'text-[#F6EFE8]' : 'text-foreground'">
            隐私脱敏偏好
          </div>
          <div :class="isDesktop ? 'text-[#9E9388]' : 'text-muted-foreground'">
            令牌、密码与密钥始终强制隐藏，其余可按需调整。
          </div>
        </div>
        <NButton
          size="small"
          secondary
          class="shrink-0"
          @click="privacyExpanded = !privacyExpanded"
        >
          <template #icon>
            <FaIcon :name="privacyExpanded ? 'ri:arrow-up-s-line' : 'ri:arrow-down-s-line'" class="size-3.5" />
          </template>
          {{ privacyExpanded ? '收起' : '展开' }}
        </NButton>
      </div>

      <div
        v-if="privacyExpanded"
        class="grid grid-cols-1 gap-2.5 sm:grid-cols-3 pt-3 border-t"
        :class="isDesktop ? 'border-[#29231D]' : 'border-border/70'"
      >
        <div
          class="flex items-center justify-between gap-3 rounded-lg border px-3 py-2"
          :class="isDesktop ? 'border-[#2A231D] bg-[#14110E]' : 'border-border/70 bg-muted/25'"
        >
          <span class="font-medium" :class="isDesktop ? 'text-[#E5DCD2]' : 'text-foreground'">隐藏玩家 KU_ ID</span>
          <NSwitch v-model:value="assistant.contextOptions.redactPlayerIds" size="small" class="shrink-0" />
        </div>
        <div
          class="flex items-center justify-between gap-3 rounded-lg border px-3 py-2"
          :class="isDesktop ? 'border-[#2A231D] bg-[#14110E]' : 'border-border/70 bg-muted/25'"
        >
          <span class="font-medium" :class="isDesktop ? 'text-[#E5DCD2]' : 'text-foreground'">隐藏宿主机目录路径</span>
          <NSwitch v-model:value="assistant.contextOptions.redactPaths" size="small" class="shrink-0" />
        </div>
        <div
          class="flex items-center justify-between gap-3 rounded-lg border px-3 py-2"
          :class="isDesktop ? 'border-[#2A231D] bg-[#14110E]' : 'border-border/70 bg-muted/25'"
        >
          <span class="font-medium" :class="isDesktop ? 'text-[#E5DCD2]' : 'text-foreground'">隐藏公网 IP</span>
          <NSwitch v-model:value="assistant.contextOptions.redactPublicIps" size="small" class="shrink-0" />
        </div>
      </div>
    </section>
  </div>
</template>
