<script setup lang="ts">
import {
  NButton,
  NInput,
  NPopover,
  NSelect,
  NTag,
  NTooltip,
  useMessage,
} from 'naive-ui'
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import apiAi, {
  AI_LOCAL_PROFILE_ID,
  type AiCapabilitiesDto,
  type AiChatMessageDto,
  type AiChatSessionDto,
  type AiCitationDto,
  type AiContextSummary,
  type AiLocalDiagnosisReport,
  type AiSuggestedAction,
  type AiToolTraceDto,
} from '@/api/modules/ai'
import apiInstance, { type InstanceItem } from '@/api/modules/instance'
import { useAiAssistant } from '@/composables/useAiAssistant'
import { useChristmasEgg } from '@/composables/useChristmasEgg'
import {
  routeToDstModDetail,
  routeToDstModList,
  routeToDstRoomSettings,
  routeToDstWorldSettings,
  routeToInstanceConsole,
  routeToOpsBackups,
} from '@/navigation/game-routes'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import { DESKTOP_PATHS } from '@/views/desktop/desktop-routes'
import { buildChristmasAiReply, isChristmasGreetingPrompt } from '../../../shared/christmas-egg'
import { FRONTEND_ROUTE_PATHS } from '../../../shared/constants/frontend-routes'
import AiBrandIcon from './AiBrandIcon.vue'
import AiLocalReportCard from './AiLocalReportCard.vue'
import AiMarkdownBlock from './AiMarkdownBlock.vue'

defineOptions({
  name: 'AiChatPanel',
})

const props = withDefaults(defineProps<{
  variant?: 'web' | 'desktop'
}>(), {
  variant: 'web',
})

const emit = defineEmits<{
  close: []
  toggleExpand: []
}>()

type ContextKey = 'logs' | 'mods' | 'config'

interface ContextItemMeta {
  key: ContextKey
  label: string
  desc: string
  icon: string
  keywords: string[]
}

const CONTEXT_ITEMS: readonly ContextItemMeta[] = [
  {
    key: 'logs',
    label: '运行日志',
    desc: '控制台与各世界日志片段',
    icon: 'ri:file-text-line',
    keywords: ['日志', 'log', 'logs', 'server_log', '控制台'],
  },
  {
    key: 'mods',
    label: '模组清单',
    desc: '已启用 Mod 与下载/黑名单状态',
    icon: 'ri:puzzle-line',
    keywords: ['模组', 'mod', 'mods', '工坊'],
  },
  {
    key: 'config',
    label: '房间配置',
    desc: '世界分片与端口配置',
    icon: 'ri:settings-4-line',
    keywords: ['配置', '房间', 'config', '端口', '世界'],
  },
]

const { auth: hasPermission } = useAppAuth()
const appAccountStore = useAppAccountStore()
const router = useRouter()
const message = useMessage()
const assistant = useAiAssistant()
const { isChristmasSeason, triggerChristmasDrop } = useChristmasEgg()
let lastChristmasAiBlessingId: string | null = null

const instances = ref<InstanceItem[]>([])
const capabilities = ref<AiCapabilitiesDto | null>(null)
const sessions = ref<AiChatSessionDto[]>([])
const activeSessionId = ref<string | null>(null)
const messages = ref<AiChatMessageDto[]>([])
const inputDraft = ref('')
const streaming = ref(false)
const scrollRef = ref<HTMLElement | null>(null)
const inputContainerRef = ref<HTMLElement | null>(null)
const sessionMenuOpen = ref(false)
const addContextOpen = ref(false)
let activeAbort: AbortController | null = null

// ── @ 上下文自动补全状态 ──────────────────────────────────────────────────
const mentionMenuOpen = ref(false)
const mentionQuery = ref('')
const mentionRange = ref<{ start: number; end: number } | null>(null)
const mentionActiveIndex = ref(0)
const thinkingExpandedMap = reactive<Record<string, boolean>>({})

const isLocalMode = computed(() => assistant.selectedProfileId.value === AI_LOCAL_PROFILE_ID)

const hasExplicitContext = computed(() =>
  assistant.attachedContexts.logs
  || assistant.attachedContexts.mods
  || assistant.attachedContexts.config,
)

const selectedContextItems = computed(() =>
  CONTEXT_ITEMS.filter(item => assistant.attachedContexts[item.key]),
)

const filteredMentionItems = computed(() => {
  const q = mentionQuery.value.trim().toLowerCase()
  if (!q) return [...CONTEXT_ITEMS]
  return CONTEXT_ITEMS.filter(item =>
    item.label.toLowerCase().includes(q)
    || item.keywords.some(k => k.toLowerCase().includes(q)),
  )
})

const instanceOptions = computed(() =>
  instances.value.map(item => ({
    label: item.name,
    value: item.id,
  })),
)

const modelOptions = computed(() => {
  const opts = [
    { label: '本地离线规则诊断', value: AI_LOCAL_PROFILE_ID },
  ]
  for (const m of capabilities.value?.models ?? []) {
    const tag = m.protocol === 'anthropic' ? 'Claude' : m.protocol === 'gemini' ? 'Gemini' : 'OpenAI兼容'
    opts.push({
      label: `${m.name} · ${m.model} (${tag})`,
      value: m.id,
    })
  }
  return opts
})

const activeModelOption = computed(() =>
  capabilities.value?.models.find(m => m.id === assistant.selectedProfileId.value) ?? null,
)

const inputPlaceholder = computed(() =>
  isLocalMode.value
    ? '输入关键词检索（如 Mod、洞穴、端口、内存），输入 @ 可选上下文'
    : '输入问题或直接对话，输入 @ 可附带日志/模组/配置分析（Enter 发送）',
)

const thinkingTooltip = computed(() =>
  isLocalMode.value ? '本地离线模式不可用' : '',
)

function isThinkingExpanded(msg: AiChatMessageDto): boolean {
  const manual = thinkingExpandedMap[msg.id]
  if (manual !== undefined) return manual
  return streaming.value && !msg.content
}

function toggleThinkingExpand(msg: AiChatMessageDto) {
  thinkingExpandedMap[msg.id] = !isThinkingExpanded(msg)
}

const webSearchTooltip = computed(() => {
  if (isLocalMode.value) return '本地离线模式不可用'
  if (!activeModelOption.value?.supportsNativeWebSearch && !capabilities.value?.searchConfigured) {
    return '未配搜索引擎，仅可查 Steam 工坊 Mod 信息（前往设置配置可搜全网）'
  }
  return ''
})

const quickPrompts = [
  '立即做一次全面健康体检',
  '分析最近日志报错与 Mod 冲突',
  '检查为什么启动失败或从世界未就绪',
]

function scrollToBottom() {
  nextTick(() => {
    const el = scrollRef.value
    if (el) el.scrollTop = el.scrollHeight
  })
}

function getTextareaEl(): HTMLTextAreaElement | null {
  return inputContainerRef.value?.querySelector('textarea') ?? null
}

function toggleContextOption(key: ContextKey) {
  assistant.attachedContexts[key] = !assistant.attachedContexts[key]
}

function removeContextOption(key: ContextKey) {
  assistant.attachedContexts[key] = false
}

function closeMentionMenu() {
  mentionMenuOpen.value = false
  mentionQuery.value = ''
  mentionRange.value = null
  mentionActiveIndex.value = 0
}

function updateMentionFromCursor() {
  const textarea = getTextareaEl()
  const cursor = textarea && typeof textarea.selectionStart === 'number'
    ? textarea.selectionStart
    : inputDraft.value.length
  const beforeCursor = inputDraft.value.slice(0, cursor)
  const match = beforeCursor.match(/(?:^|\s)(@([^\s@]*))$/)
  if (!match || !match[1]) {
    closeMentionMenu()
    return
  }
  const token = match[1]
  const start = cursor - token.length
  mentionQuery.value = match[2] ?? ''
  mentionRange.value = { start, end: cursor }
  mentionMenuOpen.value = true
  mentionActiveIndex.value = 0
}

function selectMentionItem(item: ContextItemMeta) {
  assistant.attachedContexts[item.key] = true
  const range = mentionRange.value
  if (range) {
    const before = inputDraft.value.slice(0, range.start)
    const after = inputDraft.value.slice(range.end)
    inputDraft.value = `${before}${after}`
    nextTick(() => {
      const textarea = getTextareaEl()
      if (textarea) {
        textarea.focus()
        textarea.setSelectionRange(range.start, range.start)
      }
    })
  }
  closeMentionMenu()
}

function handleDraftUpdate(val: string) {
  inputDraft.value = val
  nextTick(() => {
    updateMentionFromCursor()
  })
}

async function loadBootstrap() {
  if (!hasPermission('ai:diagnose')) return
  const [capsRes, instRes] = await Promise.all([
    apiAi.getCapabilities().catch(() => null),
    hasPermission('instance:read') ? apiInstance.getInstanceList().catch(() => null) : Promise.resolve(null),
  ])
  if (capsRes?.data) {
    capabilities.value = capsRes.data
    const stillValid = assistant.selectedProfileId.value === AI_LOCAL_PROFILE_ID
      || capsRes.data.models.some(m => m.id === assistant.selectedProfileId.value)
    if (!stillValid) {
      const defaultModel = capsRes.data.models.find(m => m.isDefault)
      assistant.selectedProfileId.value = defaultModel?.id ?? AI_LOCAL_PROFILE_ID
    }
    else if (assistant.selectedProfileId.value === AI_LOCAL_PROFILE_ID && capsRes.data.models.some(m => m.isDefault) && messages.value.length === 0) {
      const defaultModel = capsRes.data.models.find(m => m.isDefault)
      if (defaultModel) assistant.selectedProfileId.value = defaultModel.id
    }
  }
  if (Array.isArray(instRes?.data)) {
    instances.value = instRes.data as InstanceItem[]
    if (!assistant.selectedInstanceId.value && instances.value[0]) {
      assistant.selectedInstanceId.value = instances.value[0].id
    }
  }
}

async function loadSessionsForInstance(instanceId: string) {
  if (!instanceId || !hasPermission('ai:diagnose')) {
    sessions.value = []
    return
  }
  try {
    const res = await apiAi.listSessions(instanceId)
    sessions.value = res.data.sessions ?? []
  }
  catch {
    sessions.value = []
  }
}

async function openSession(sessionId: string) {
  const instanceId = assistant.selectedInstanceId.value
  if (!instanceId || !hasPermission('ai:diagnose')) return
  sessionMenuOpen.value = false
  try {
    const res = await apiAi.listSessionMessages(instanceId, sessionId)
    activeSessionId.value = res.data.session.id
    messages.value = res.data.messages ?? []
    scrollToBottom()
  }
  catch {
    message.error('加载历史会话失败')
  }
}

function startNewSession() {
  stopStreaming()
  activeSessionId.value = null
  messages.value = []
  sessionMenuOpen.value = false
}

async function handleDeleteSession(sessionId: string) {
  const instanceId = assistant.selectedInstanceId.value
  if (!instanceId || !hasPermission('ai:diagnose')) return
  try {
    await apiAi.deleteSession(instanceId, sessionId)
    sessions.value = sessions.value.filter(s => s.id !== sessionId)
    if (activeSessionId.value === sessionId) {
      activeSessionId.value = null
      messages.value = []
    }
    message.success('已删除会话')
  }
  catch {
    message.error('删除会话失败')
  }
}

function stopStreaming() {
  if (activeAbort) {
    activeAbort.abort()
    activeAbort = null
  }
  streaming.value = false
}

function goModelSettings() {
  emit('close')
  if (props.variant === 'desktop') {
    void router.push({ path: DESKTOP_PATHS.settings, query: { tab: 'model' } })
  }
  else {
    void router.push({ path: FRONTEND_ROUTE_PATHS.systemSettings, query: { tab: 'ai' } })
  }
}

async function handleSuggestedAction(act: AiSuggestedAction) {
  const instanceId = act.instanceId || assistant.selectedInstanceId.value
  if (act.type === 'copy_command' && act.command) {
    const ok = await copyTextToClipboard(act.command)
    if (ok) message.success('命令已复制')
    else message.error('复制失败')
    return
  }
  if (!instanceId) return
  if (act.type === 'navigate_console') {
    void router.push(routeToInstanceConsole(instanceId))
  }
  else if (act.type === 'navigate_mods') {
    if (act.workshopId) void router.push(routeToDstModDetail(act.workshopId, instanceId))
    else void router.push(routeToDstModList(instanceId, 'subscribed'))
  }
  else if (act.type === 'navigate_room') {
    void router.push(routeToDstRoomSettings(instanceId))
  }
  else if (act.type === 'navigate_worlds') {
    void router.push(routeToDstWorldSettings(instanceId))
  }
  else if (act.type === 'navigate_backups') {
    void router.push(routeToOpsBackups(instanceId))
  }
}

function mergeCitations(existing: AiCitationDto[] | undefined, incoming: AiCitationDto[]): AiCitationDto[] {
  const list = [...(existing ?? [])]
  const seen = new Set(list.map(i => i.url))
  for (const item of incoming) {
    if (!item.url || seen.has(item.url)) continue
    seen.add(item.url)
    list.push(item)
  }
  return list
}

function mergeSuggestions(existing: AiSuggestedAction[] | undefined, incoming: AiSuggestedAction[]): AiSuggestedAction[] {
  const list = [...(existing ?? [])]
  const seen = new Set(list.map(i => `${i.type}:${i.workshopId ?? ''}:${i.command ?? ''}`))
  for (const item of incoming) {
    const key = `${item.type}:${item.workshopId ?? ''}:${item.command ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    list.push(item)
  }
  return list
}

async function sendPrompt(rawText?: string, forceProfileId?: string) {
  if (!hasPermission('ai:diagnose')) return
  const text = (rawText ?? inputDraft.value).trim()
  if (!text || streaming.value) return
  if (isChristmasSeason.value && isChristmasGreetingPrompt(text)) {
    closeMentionMenu()
    inputDraft.value = ''
    const { markdown, blessing } = buildChristmasAiReply({ lastId: lastChristmasAiBlessingId })
    lastChristmasAiBlessingId = blessing.id
    const nowIso = new Date().toISOString()
    const userMsg: AiChatMessageDto = {
      id: `xmas-user-${Date.now()}`,
      sessionId: activeSessionId.value ?? 'local-christmas-egg',
      role: 'user',
      content: text,
      createdAt: nowIso,
    }
    const aiMsg: AiChatMessageDto = {
      id: `xmas-ai-${Date.now() + 1}`,
      sessionId: activeSessionId.value ?? 'local-christmas-egg',
      role: 'assistant',
      content: markdown,
      meta: {
        mode: 'local',
        modelLabel: '泡泡鲨圣诞彩蛋 · 0 Token',
        tools: [],
        citations: [],
        notices: [],
      },
      createdAt: nowIso,
    }
    messages.value = [...messages.value, userMsg, aiMsg]
    triggerChristmasDrop({ source: 'ai', intensity: 'normal' })
    scrollToBottom()
    return
  }
  const instanceId = assistant.selectedInstanceId.value
  if (!instanceId) {
    message.warning('请先选择要诊断的实例')
    return
  }

  closeMentionMenu()
  inputDraft.value = ''
  const profileId = forceProfileId ?? assistant.selectedProfileId.value
  const userMsg: AiChatMessageDto = {
    id: `tmp-user-${Date.now()}`,
    sessionId: activeSessionId.value ?? 'pending',
    role: 'user',
    content: text,
    createdAt: new Date().toISOString(),
  }
  const assistantMsg: AiChatMessageDto = {
    id: `tmp-ai-${Date.now()}`,
    sessionId: activeSessionId.value ?? 'pending',
    role: 'assistant',
    content: '',
    meta: {
      mode: profileId === AI_LOCAL_PROFILE_ID ? 'local' : 'llm',
      tools: [],
      citations: [],
      notices: [],
    },
    createdAt: new Date().toISOString(),
  }
  messages.value = [...messages.value, userMsg, assistantMsg]
  const aiIndex = messages.value.length - 1
  scrollToBottom()

  const controller = new AbortController()
  activeAbort = controller
  streaming.value = true

  const updateAiMsg = (updater: (target: AiChatMessageDto) => void) => {
    const target = messages.value[aiIndex]
    if (!target) return
    updater(target)
    messages.value = [...messages.value]
  }

  try {
    const explicit = hasExplicitContext.value
    await apiAi.streamChat(
      {
        instanceId,
        sessionId: activeSessionId.value ?? undefined,
        profileId,
        message: text,
        webSearch: profileId !== AI_LOCAL_PROFILE_ID && assistant.webSearchEnabled.value,
        thinking: profileId !== AI_LOCAL_PROFILE_ID && assistant.thinkingEnabled.value,
        explicitContext: explicit,
        contextOptions: {
          includeLogs: explicit ? assistant.attachedContexts.logs : true,
          includeMods: explicit ? assistant.attachedContexts.mods : true,
          includeConfig: explicit ? assistant.attachedContexts.config : true,
          redactPlayerIds: assistant.contextOptions.redactPlayerIds,
          redactPaths: assistant.contextOptions.redactPaths,
          redactPublicIps: assistant.contextOptions.redactPublicIps,
        },
      },
      appAccountStore.token,
      {
        onEvent(event) {
          switch (event.type) {
            case 'meta':
              activeSessionId.value = event.data.sessionId
              updateAiMsg((t) => {
                t.sessionId = event.data.sessionId
                t.meta = {
                  ...t.meta,
                  mode: event.data.mode,
                  modelLabel: event.data.modelLabel,
                }
              })
              break
            case 'context':
              updateAiMsg((t) => {
                t.meta = { ...t.meta, contextSummary: event.data as AiContextSummary }
              })
              break
            case 'report':
              updateAiMsg((t) => {
                t.meta = { ...t.meta, report: event.data as AiLocalDiagnosisReport }
              })
              break
            case 'tool_start':
              updateAiMsg((t) => {
                const tools: AiToolTraceDto[] = [...(t.meta?.tools ?? [])]
                tools.push({ name: event.data.name, label: event.data.label, status: 'running', summary: '执行中…' })
                t.meta = { ...t.meta, tools }
              })
              break
            case 'tool_end':
              updateAiMsg((t) => {
                const tools: AiToolTraceDto[] = [...(t.meta?.tools ?? [])]
                const hitIdx = tools.findLastIndex(item => item.name === event.data.name && item.status === 'running')
                const updated: AiToolTraceDto = {
                  name: event.data.name,
                  label: event.data.label,
                  status: event.data.status,
                  summary: event.data.summary,
                }
                if (hitIdx >= 0) tools[hitIdx] = updated
                else tools.push(updated)
                t.meta = { ...t.meta, tools }
              })
              break
            case 'thinking':
              updateAiMsg((t) => {
                t.meta = { ...t.meta, thinking: (t.meta?.thinking ?? '') + event.data.text }
              })
              break
            case 'delta':
              updateAiMsg((t) => {
                t.content += event.data.text
              })
              scrollToBottom()
              break
            case 'citations':
              updateAiMsg((t) => {
                t.meta = { ...t.meta, citations: mergeCitations(t.meta?.citations, event.data.items) }
              })
              break
            case 'suggestions':
              updateAiMsg((t) => {
                t.meta = { ...t.meta, suggestions: mergeSuggestions(t.meta?.suggestions, event.data.items) }
              })
              break
            case 'notice':
              updateAiMsg((t) => {
                const notices = [...(t.meta?.notices ?? []), event.data.text]
                t.meta = { ...t.meta, notices }
              })
              break
            case 'done':
              updateAiMsg((t) => {
                t.id = event.data.messageId
                t.meta = { ...t.meta, durationMs: event.data.durationMs }
              })
              void loadSessionsForInstance(instanceId)
              break
            case 'error':
              updateAiMsg((t) => {
                t.content = t.content ? `${t.content}\n\n> 错误：${event.data.message}` : `诊断失败：${event.data.message}`
              })
              break
          }
        },
        onError(errMessage) {
          updateAiMsg((t) => {
            t.content = `诊断请求未完成：${errMessage}`
          })
        },
      },
      controller.signal,
    )
  }
  catch (error) {
    if ((error as Error)?.name === 'AbortError') {
      updateAiMsg((t) => {
        if (!t.content.trim()) t.content = '已停止生成'
      })
    }
    else {
      updateAiMsg((t) => {
        t.content = `连接中断：${error instanceof Error ? error.message : '未知错误'}`
      })
    }
  }
  finally {
    if (activeAbort === controller) {
      activeAbort = null
    }
    streaming.value = false
    scrollToBottom()
  }
}

function handlePrimarySendClick() {
  if (isLocalMode.value && !inputDraft.value.trim()) {
    void sendPrompt('立即做一次全面健康体检', AI_LOCAL_PROFILE_ID)
    return
  }
  void sendPrompt()
}

function handleInputKeydown(event: KeyboardEvent) {
  if (mentionMenuOpen.value && filteredMentionItems.value.length > 0) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      mentionActiveIndex.value = (mentionActiveIndex.value + 1) % filteredMentionItems.value.length
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      mentionActiveIndex.value = (mentionActiveIndex.value - 1 + filteredMentionItems.value.length) % filteredMentionItems.value.length
      return
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && !event.isComposing) {
      event.preventDefault()
      const picked = filteredMentionItems.value[mentionActiveIndex.value]
      if (picked) selectMentionItem(picked)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeMentionMenu()
      return
    }
  }
  else if (mentionMenuOpen.value && event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closeMentionMenu()
    return
  }

  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    void sendPrompt()
  }
}

function formatDurationLabel(durationMs?: number): string {
  if (!durationMs || durationMs <= 50) return ''
  return `${(durationMs / 1000).toFixed(1)}s`
}

watch(() => assistant.selectedInstanceId.value, (next, prev) => {
  if (next && next !== prev) {
    stopStreaming()
    activeSessionId.value = null
    messages.value = []
    void loadSessionsForInstance(next)
  }
})

watch(() => assistant.pendingTrigger.value, (trigger) => {
  if (!trigger) return
  if (trigger.instanceId) {
    assistant.selectedInstanceId.value = trigger.instanceId
  }
  const prompt = trigger.prompt ?? '立即做一次全面健康体检'
  const forceProfile = trigger.runLocalOnly ? AI_LOCAL_PROFILE_ID : undefined
  assistant.consumePendingTrigger(trigger.seq)
  if (trigger.autoSubmit) {
    nextTick(() => {
      void sendPrompt(prompt, forceProfile)
    })
  }
  else {
    inputDraft.value = prompt
  }
}, { immediate: true })

onMounted(async () => {
  await loadBootstrap()
  if (assistant.selectedInstanceId.value) {
    await loadSessionsForInstance(assistant.selectedInstanceId.value)
  }
})

onBeforeUnmount(() => {
  stopStreaming()
})
</script>

<template>
  <div
    class="flex h-full flex-col overflow-hidden"
    :class="variant === 'desktop'
      ? 'bg-[#181512] text-[#E5DCD2]'
      : 'bg-background text-foreground'"
  >
    <!-- 顶栏 -->
    <div
      class="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2.5"
      :class="variant === 'desktop' ? 'border-[#29231D] bg-[#161311]' : 'border-border'"
    >
      <div class="flex items-center gap-2 min-w-0">
        <AiBrandIcon
          class="size-[18px] shrink-0"
          :class="variant === 'desktop' ? 'text-[#F5EFE6]' : 'text-foreground'"
        />
        <span class="text-sm font-semibold truncate">AI 日志诊断</span>
        <NTag size="tiny" :bordered="false" :type="isLocalMode ? 'success' : 'warning'">
          {{ isLocalMode ? '本地离线' : '自定义模型' }}
        </NTag>
      </div>

      <div class="flex items-center gap-1 shrink-0">
        <NPopover v-model:show="sessionMenuOpen" trigger="click" placement="bottom-end" style="width: 264px;">
          <template #trigger>
            <NButton quaternary size="small" class="!w-8 !h-8 !p-0" aria-label="历史会话" title="历史会话">
              <template #icon>
                <FaIcon name="ri:history-line" class="size-[18px]" />
              </template>
            </NButton>
          </template>
          <div class="flex flex-col gap-1.5 text-xs">
            <div class="flex items-center justify-between pb-1.5 border-b border-border">
              <span class="font-medium">当前实例会话</span>
              <NTooltip>
                <template #trigger>
                  <NButton quaternary size="tiny" aria-label="新建会话" @click="startNewSession">
                    <template #icon>
                      <FaIcon name="ri:add-line" class="size-3.5" />
                    </template>
                  </NButton>
                </template>
                新建会话
              </NTooltip>
            </div>
            <div v-if="sessions.length === 0" class="py-3 text-center text-muted-foreground">
              暂无历史会话
            </div>
            <div v-else class="max-h-60 overflow-y-auto flex flex-col gap-1" :class="variant === 'desktop' ? 'bsp-scroll' : ''">
              <div
                v-for="item in sessions"
                :key="item.id"
                class="group flex items-center justify-between gap-1.5 rounded px-2 py-1.5 cursor-pointer transition-colors"
                :class="[
                  variant === 'desktop' ? 'hover:bg-[#26201A]' : 'hover:bg-muted/70',
                  activeSessionId === item.id
                    ? (variant === 'desktop' ? 'bg-[#26201A] font-medium' : 'bg-muted font-medium')
                    : '',
                ]"
                @click="openSession(item.id)"
              >
                <span class="truncate">{{ item.title }}</span>
                <NTooltip>
                  <template #trigger>
                    <NButton
                      quaternary
                      size="tiny"
                      aria-label="删除会话"
                      class="shrink-0 opacity-60 hover:opacity-100 hover:text-red-400"
                      @click.stop="handleDeleteSession(item.id)"
                    >
                      <template #icon>
                        <FaIcon name="ri:delete-bin-line" class="size-3.5" />
                      </template>
                    </NButton>
                  </template>
                  删除会话
                </NTooltip>
              </div>
            </div>
          </div>
        </NPopover>

        <NButton quaternary size="small" class="!w-8 !h-8 !p-0" aria-label="新会话" title="新会话" @click="startNewSession">
          <template #icon>
            <FaIcon name="ri:add-line" class="size-[18px]" />
          </template>
        </NButton>
        <NButton quaternary size="small" class="!w-8 !h-8 !p-0" :aria-label="assistant.expanded.value ? '收窄面板' : '展开宽幅'" :title="assistant.expanded.value ? '收窄面板' : '展开宽幅'" @click="emit('toggleExpand')">
          <template #icon>
            <FaIcon :name="assistant.expanded.value ? 'ri:contract-left-right-line' : 'ri:expand-left-right-line'" class="size-[18px]" />
          </template>
        </NButton>
        <NButton quaternary size="small" class="!w-8 !h-8 !p-0" aria-label="关闭" title="关闭" @click="emit('close')">
          <template #icon>
            <FaIcon name="ri:close-line" class="size-[18px]" />
          </template>
        </NButton>
      </div>
    </div>

    <!-- 实例与模型选择条（精简为单行） -->
    <div
      class="flex shrink-0 items-center gap-2 border-b px-3 py-2"
      :class="variant === 'desktop' ? 'border-[#29231D] bg-[#161311]/70' : 'border-border bg-muted/20'"
    >
      <NSelect
        v-model:value="assistant.selectedInstanceId.value"
        class="flex-1 min-w-0"
        size="tiny"
        placeholder="选择实例"
        :options="instanceOptions"
        filterable
      />
      <NSelect
        v-model:value="assistant.selectedProfileId.value"
        class="flex-1 min-w-0"
        size="tiny"
        placeholder="选择模型"
        :options="modelOptions"
      />
      <NTooltip v-if="hasPermission('settings:write')">
        <template #trigger>
          <NButton
            quaternary
            size="tiny"
            aria-label="配置模型 API"
            class="shrink-0"
            @click="goModelSettings"
          >
            <template #icon>
              <FaIcon name="ri:settings-3-line" class="size-4" />
            </template>
          </NButton>
        </template>
        配置模型与联网设置
      </NTooltip>
    </div>

    <!-- 消息区 -->
    <div
      ref="scrollRef"
      class="min-h-0 flex-1 overflow-y-auto px-3 py-3"
      :class="variant === 'desktop' ? 'bsp-scroll' : ''"
    >
      <div class="flex flex-col gap-3.5">
      <div v-if="messages.length === 0" class="py-8 text-center flex flex-col gap-4">
        <div
          class="mx-auto flex size-12 items-center justify-center rounded-2xl"
          :class="variant === 'desktop' ? 'bg-[#110F0D] border border-[#2F2822] text-[#FAF4EC] shadow-md' : 'bg-muted/70 border border-border text-foreground'"
        >
          <AiBrandIcon class="size-7" />
        </div>
        <div class="flex flex-col gap-1">
          <div class="text-sm font-medium">实时分析当前实例状态与日志</div>
          <div class="text-xs" :class="variant === 'desktop' ? 'text-[#9E9388]' : 'text-muted-foreground'">
            严格只读取证，绝不自动改动存档或配置
          </div>
        </div>
        <div class="flex flex-wrap justify-center gap-2 px-2">
          <button
            v-for="item in quickPrompts"
            :key="item"
            type="button"
            class="cursor-pointer rounded-full border px-3 py-1.5 text-xs transition-colors"
            :class="variant === 'desktop'
              ? 'border-[#3A3026] bg-[#211C17] text-[#E0D4C8] hover:border-[#E8923A] hover:text-[#F5B36B]'
              : 'border-border bg-muted/40 text-foreground hover:border-primary hover:text-primary'"
            @click="sendPrompt(item)"
          >
            {{ item }}
          </button>
        </div>
      </div>

      <template v-for="msg in messages" :key="msg.id">
        <!-- 用户提问 -->
        <div v-if="msg.role === 'user'" class="flex justify-end">
          <div
            class="max-w-[85%] rounded-2xl rounded-br-sm px-3 py-2 text-[13px] leading-relaxed whitespace-pre-wrap break-words"
            :class="variant === 'desktop'
              ? 'bg-[#E8923A]/20 text-[#F5E6D3] border border-[#E8923A]/35'
              : 'bg-primary text-primary-foreground'"
          >
            {{ msg.content }}
          </div>
        </div>

        <!-- 助手回复 -->
        <div v-else class="flex flex-col gap-2.5">
          <div class="flex items-center gap-2 text-[11px]" :class="variant === 'desktop' ? 'text-[#9E9388]' : 'text-muted-foreground'">
            <span class="font-medium">{{ msg.meta?.modelLabel || 'AI 诊断助手' }}</span>
            <span v-if="formatDurationLabel(msg.meta?.durationMs)">
              · {{ formatDurationLabel(msg.meta?.durationMs) }}
            </span>
          </div>

          <!-- 降级或联网说明 -->
          <div v-if="msg.meta?.notices?.length" class="flex flex-col gap-1">
            <div
              v-for="(notice, nIdx) in msg.meta.notices"
              :key="nIdx"
              class="rounded border px-2.5 py-1 text-[11px]"
              :class="variant === 'desktop'
                ? 'border-[#543B20] bg-[#281E12] text-[#F5B36B]'
                : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'"
            >
              {{ notice }}
            </div>
          </div>

          <!-- 本地离线模式：无关自由输入时的轻量引导卡 -->
          <div
            v-if="msg.meta?.mode === 'local' && msg.meta?.report?.queryIntent === 'unrecognized_chat'"
            class="rounded-xl border p-4 flex flex-col gap-3 text-xs"
            :class="variant === 'desktop'
              ? 'border-[#322B24] bg-[#161311] text-[#D6CBC0]'
              : 'border-border bg-muted/25 text-foreground'"
          >
            <div class="flex items-center gap-2 font-medium text-[13px]">
              <FaIcon
                name="ri:information-line"
                class="size-4 shrink-0"
                :class="variant === 'desktop' ? 'text-[#E8923A]' : 'text-primary'"
              />
              <span>本地离线规则诊断</span>
            </div>
            <p class="m-0 leading-6" :class="variant === 'desktop' ? 'text-[#B8ACA0]' : 'text-muted-foreground'">
              当前为 <strong>本地离线规则诊断</strong> 模式，支持一键体检与故障关键词检索（如
              <code
                v-for="kw in ['Mod', '洞穴', '端口', '内存', '令牌']"
                :key="kw"
                class="mx-0.5 inline-block rounded px-1.5 py-0.5 text-[11px] leading-tight"
                :class="variant === 'desktop' ? 'bg-[#26201A] text-[#E5DCD2]' : 'bg-muted text-foreground'"
              >{{ kw }}</code>
              ），暂不支持自由对话。
            </p>
            <div
              v-if="msg.meta.report.otherFindingsCount && msg.meta.report.otherFindingsCount > 0"
              class="rounded-md border px-2.5 py-1.5 text-[11px]"
              :class="variant === 'desktop'
                ? 'border-[#4A3824] bg-[#241B12] text-[#F5B36B]'
                : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'"
            >
              检测到当前实例存在 {{ msg.meta.report.otherFindingsCount }} 项待排查问题
            </div>
            <div class="flex flex-wrap items-center gap-2 pt-0.5">
              <NButton
                size="tiny"
                type="primary"
                secondary
                @click="sendPrompt('立即做一次全面健康体检', AI_LOCAL_PROFILE_ID)"
              >
                运行完整离线体检
              </NButton>
              <NButton
                v-if="hasPermission('settings:write')"
                size="tiny"
                secondary
                @click="goModelSettings"
              >
                配置模型 API
              </NButton>
            </div>
          </div>

          <!-- 本地结构化体检卡（仅本地离线模式展示，避免重复塞在自定义大模型回答上方） -->
          <template v-else-if="msg.meta?.mode === 'local' && msg.meta?.report">
            <AiLocalReportCard
              :report="msg.meta.report"
              :variant="variant"
              @action="handleSuggestedAction"
            />
            <div
              v-if="msg.meta.report.queryIntent === 'topic_match' && (msg.meta.report.otherFindingsCount ?? 0) > 0"
              class="flex justify-start"
            >
              <NButton
                size="tiny"
                secondary
                @click="sendPrompt('立即做一次全面健康体检', AI_LOCAL_PROFILE_ID)"
              >
                查看完整体检报告
              </NButton>
            </div>
          </template>

          <!-- 工具取证过程胶囊 -->
          <div v-if="msg.meta?.tools?.length" class="flex flex-wrap gap-1.5">
            <NTag
              v-for="(tool, tIdx) in msg.meta.tools"
              :key="tIdx"
              size="tiny"
              :type="tool.status === 'ok' ? 'success' : tool.status === 'error' ? 'error' : 'info'"
              :bordered="false"
            >
              {{ tool.label }}：{{ tool.summary }}
            </NTag>
          </div>

          <!-- 思考链（DeepSeek 风格可折叠推理过程，流式推理中自动展开） -->
          <div
            v-if="msg.meta?.thinking"
            class="flex flex-col gap-1.5 rounded-lg border-l-2 pl-3 py-1"
            :class="variant === 'desktop'
              ? 'border-[#E8923A]/50 bg-[#14110E]/70'
              : 'border-primary/40 bg-muted/35'"
          >
            <button
              type="button"
              class="flex w-fit cursor-pointer items-center gap-1.5 text-[11px] font-medium transition-opacity hover:opacity-100 opacity-85"
              :class="variant === 'desktop' ? 'text-[#F5B36B]' : 'text-muted-foreground'"
              @click="toggleThinkingExpand(msg)"
            >
              <FaIcon name="ri:brain-line" class="size-3.5 shrink-0" />
              <span>{{ streaming && !msg.content ? '深度思考中…' : '已深度思考' }}</span>
              <FaIcon :name="isThinkingExpanded(msg) ? 'ri:arrow-up-s-line' : 'ri:arrow-down-s-line'" class="size-3.5" />
            </button>
            <pre
              v-if="isThinkingExpanded(msg)"
              class="m-0 max-h-56 overflow-y-auto pr-2 pb-1 text-[11px] leading-relaxed font-mono whitespace-pre-wrap break-words"
              :class="variant === 'desktop' ? 'bsp-scroll text-[#A99E93]' : 'text-muted-foreground'"
            >{{ msg.meta.thinking }}</pre>
          </div>

          <!-- LLM 流式 Markdown 正文 -->
          <div
            v-if="msg.meta?.mode !== 'local' && (msg.content || streaming)"
            class="rounded-lg border px-3 py-2.5"
            :class="variant === 'desktop'
              ? 'border-[#2E2720] bg-[#1C1814] text-[#E5DCD2]'
              : 'border-border bg-card text-card-foreground'"
          >
            <AiMarkdownBlock v-if="msg.content" :content="msg.content" :variant="variant" />
            <div v-else class="text-xs opacity-70">正在分析实时日志…</div>
          </div>

          <!-- 联网引用来源 -->
          <div v-if="msg.meta?.citations?.length" class="flex flex-wrap gap-1.5">
            <a
              v-for="(cite, cIdx) in msg.meta.citations"
              :key="cIdx"
              :href="cite.url"
              target="_blank"
              rel="noopener noreferrer"
              class="inline-flex max-w-full items-center gap-1 rounded border px-2 py-0.5 text-[11px] no-underline transition-colors"
              :class="variant === 'desktop'
                ? 'border-[#3A3026] bg-[#1F1A15] text-[#F5B36B] hover:border-[#E8923A]'
                : 'border-border bg-muted/40 text-primary hover:border-primary'"
            >
              <FaIcon :name="cite.source === 'workshop' ? 'ri:puzzle-line' : 'ri:global-line'" class="size-3 shrink-0" />
              <span class="truncate max-w-52">{{ cite.title }}</span>
            </a>
          </div>

          <!-- 建议只读跳转 / 复制操作 -->
          <div v-if="msg.meta?.mode !== 'local' && msg.meta?.suggestions?.length" class="flex flex-wrap gap-1.5">
            <NButton
              v-for="(act, aIdx) in msg.meta.suggestions"
              :key="aIdx"
              size="tiny"
              secondary
              @click="handleSuggestedAction(act)"
            >
              {{ act.label }}
            </NButton>
          </div>
        </div>
      </template>
      </div>
    </div>

    <!-- 底部输入区 -->
    <div
      ref="inputContainerRef"
      class="relative shrink-0 flex flex-col gap-2 border-t px-3 py-2.5"
      :class="variant === 'desktop' ? 'border-[#29231D] bg-[#161311]' : 'border-border bg-background'"
    >
      <!-- @ 快捷上下文浮层 -->
      <div
        v-if="mentionMenuOpen && filteredMentionItems.length > 0"
        role="listbox"
        aria-label="选择附加只读上下文"
        class="absolute bottom-full left-3 right-3 z-20 mb-1.5 rounded-lg border p-1 shadow-xl"
        :class="variant === 'desktop' ? 'border-[#362E26] bg-[#1C1814]' : 'border-border bg-popover'"
      >
        <button
          v-for="(item, idx) in filteredMentionItems"
          :key="item.key"
          type="button"
          class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors"
          :class="[
            idx === mentionActiveIndex
              ? (variant === 'desktop' ? 'bg-[#2C241D] text-[#F5E6D3]' : 'bg-muted text-foreground')
              : (variant === 'desktop' ? 'text-[#D6CBC0] hover:bg-[#251E18]' : 'text-foreground hover:bg-muted/60'),
          ]"
          @mousedown.prevent="selectMentionItem(item)"
        >
          <span class="flex items-center gap-2 min-w-0">
            <FaIcon :name="item.icon" class="size-3.5 shrink-0 opacity-80" />
            <span class="font-medium shrink-0">@{{ item.label }}</span>
            <span class="truncate text-[11px] opacity-65">{{ item.desc }}</span>
          </span>
          <FaIcon
            v-if="assistant.attachedContexts[item.key]"
            name="ri:check-line"
            class="size-3.5 shrink-0"
            :class="variant === 'desktop' ? 'text-[#E8923A]' : 'text-primary'"
          />
        </button>
      </div>

      <!-- 已附加的只读上下文芯片栏 -->
      <div v-if="selectedContextItems.length > 0" class="flex flex-wrap items-center gap-1.5">
        <span
          v-for="item in selectedContextItems"
          :key="item.key"
          class="inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px]"
          :class="variant === 'desktop'
            ? 'border-[#362E26] bg-[#211C17] text-[#E0D4C8]'
            : 'border-border bg-muted/50 text-foreground'"
        >
          <FaIcon :name="item.icon" class="size-3 opacity-75" />
          <span>@{{ item.label }}</span>
          <button
            type="button"
            :aria-label="`移除${item.label}`"
            class="ml-0.5 inline-flex cursor-pointer items-center justify-center rounded-sm opacity-60 hover:opacity-100"
            @click="removeContextOption(item.key)"
          >
            <FaIcon name="ri:close-line" class="size-3" />
          </button>
        </span>
      </div>

      <NInput
        :value="inputDraft"
        type="textarea"
        :autosize="{ minRows: 2, maxRows: 5 }"
        :placeholder="inputPlaceholder"
        :disabled="streaming"
        @update:value="handleDraftUpdate"
        @keydown="handleInputKeydown"
        @click="updateMentionFromCursor"
      />

      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-1.5">
          <!-- + 按钮选择附加只读上下文 -->
          <NPopover v-model:show="addContextOpen" trigger="click" placement="top-start" style="width: 248px;">
            <template #trigger>
              <NButton
                size="tiny"
                quaternary
                aria-label="添加只读上下文"
                title="添加只读上下文（或输入 @）"
              >
                <template #icon>
                  <FaIcon name="ri:add-line" class="size-4" />
                </template>
              </NButton>
            </template>
            <div class="flex flex-col gap-1 text-xs">
              <div class="px-2 pb-1 pt-0.5 text-[11px] text-muted-foreground">
                主动附加后将强制携带该上下文分析
              </div>
              <button
                v-for="item in CONTEXT_ITEMS"
                :key="item.key"
                type="button"
                class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors"
                :class="variant === 'desktop' ? 'hover:bg-[#26201A]' : 'hover:bg-muted/70'"
                @click="toggleContextOption(item.key)"
              >
                <span class="flex items-start gap-2 min-w-0">
                  <FaIcon :name="item.icon" class="mt-0.5 size-3.5 shrink-0 opacity-80" />
                  <span class="min-w-0">
                    <span class="block font-medium">{{ item.label }}</span>
                    <span class="block text-[11px] text-muted-foreground truncate">{{ item.desc }}</span>
                  </span>
                </span>
                <FaIcon
                  v-if="assistant.attachedContexts[item.key]"
                  name="ri:check-line"
                  class="size-3.5 shrink-0 text-primary"
                />
              </button>
            </div>
          </NPopover>

          <NTooltip :disabled="!thinkingTooltip">
            <template #trigger>
              <NButton
                size="tiny"
                :type="assistant.thinkingEnabled.value && !isLocalMode ? 'primary' : 'default'"
                :secondary="!(assistant.thinkingEnabled.value && !isLocalMode)"
                :disabled="isLocalMode"
                @click="assistant.thinkingEnabled.value = !assistant.thinkingEnabled.value"
              >
                <template #icon>
                  <FaIcon name="ri:brain-line" class="size-3.5" />
                </template>
                深度思考
              </NButton>
            </template>
            {{ thinkingTooltip }}
          </NTooltip>

          <NTooltip :disabled="!webSearchTooltip">
            <template #trigger>
              <NButton
                size="tiny"
                :type="assistant.webSearchEnabled.value && !isLocalMode ? 'warning' : 'default'"
                :secondary="!(assistant.webSearchEnabled.value && !isLocalMode)"
                :disabled="isLocalMode"
                @click="assistant.webSearchEnabled.value = !assistant.webSearchEnabled.value"
              >
                <template #icon>
                  <FaIcon name="ri:global-line" class="size-3.5" />
                </template>
                联网
              </NButton>
            </template>
            {{ webSearchTooltip }}
          </NTooltip>
        </div>

        <div class="flex items-center gap-2">
          <NButton
            v-if="streaming"
            size="small"
            type="error"
            secondary
            @click="stopStreaming"
          >
            停止生成
          </NButton>
          <NButton
            v-else
            size="small"
            type="primary"
            :disabled="!assistant.selectedInstanceId.value || (!isLocalMode && !inputDraft.trim())"
            @click="handlePrimarySendClick"
          >
            {{ isLocalMode && !inputDraft.trim() ? '一键体检' : '发送诊断' }}
          </NButton>
        </div>
      </div>
    </div>
  </div>
</template>
