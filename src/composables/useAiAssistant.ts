import { reactive, ref, watch } from 'vue'
import { AI_LOCAL_PROFILE_ID, DEFAULT_AI_CONTEXT_OPTIONS, type AiChatContextOptions } from '../../shared/contracts/ai'

const PRIVACY_STORAGE_KEY = 'bsp_ai_privacy_prefs'

function readPersistedPrivacyPrefs(): Partial<Pick<AiChatContextOptions, 'redactPlayerIds' | 'redactPaths' | 'redactPublicIps'>> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {}
    const raw = window.localStorage.getItem(PRIVACY_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return {
      redactPlayerIds: typeof parsed.redactPlayerIds === 'boolean' ? parsed.redactPlayerIds : undefined,
      redactPaths: typeof parsed.redactPaths === 'boolean' ? parsed.redactPaths : undefined,
      redactPublicIps: typeof parsed.redactPublicIps === 'boolean' ? parsed.redactPublicIps : undefined,
    }
  }
  catch {
    return {}
  }
}

function writePersistedPrivacyPrefs(opts: AiChatContextOptions) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(PRIVACY_STORAGE_KEY, JSON.stringify({
      redactPlayerIds: opts.redactPlayerIds,
      redactPaths: opts.redactPaths,
      redactPublicIps: opts.redactPublicIps,
    }))
  }
  catch {
    // 忽略受限存储环境的写入错误
  }
}

export interface AiPendingTrigger {
  seq: number
  instanceId?: string
  prompt?: string
  autoSubmit?: boolean
  runLocalOnly?: boolean
}

const persistedPrivacy = readPersistedPrivacyPrefs()
const open = ref(false)
const expanded = ref(false)
const selectedInstanceId = ref('')
const selectedProfileId = ref<string>(AI_LOCAL_PROFILE_ID)
const webSearchEnabled = ref(false)
const thinkingEnabled = ref(false)
const attachedContexts = reactive<{ logs: boolean; mods: boolean; config: boolean }>({
  logs: false,
  mods: false,
  config: false,
})
const contextOptions = reactive<AiChatContextOptions>({
  ...DEFAULT_AI_CONTEXT_OPTIONS,
  ...(persistedPrivacy.redactPlayerIds !== undefined ? { redactPlayerIds: persistedPrivacy.redactPlayerIds } : {}),
  ...(persistedPrivacy.redactPaths !== undefined ? { redactPaths: persistedPrivacy.redactPaths } : {}),
  ...(persistedPrivacy.redactPublicIps !== undefined ? { redactPublicIps: persistedPrivacy.redactPublicIps } : {}),
})
const pendingTrigger = ref<AiPendingTrigger | null>(null)
let triggerSeq = 0

watch(
  () => [contextOptions.redactPlayerIds, contextOptions.redactPaths, contextOptions.redactPublicIps],
  () => writePersistedPrivacyPrefs(contextOptions),
)

/**
 * 全局单例 AI 诊断浮层状态。
 * 悬浮球、控制台页和启动失败卡片共用同一份状态，切页不丢对话。
 */
export function useAiAssistant() {
  function openAiDiagnose(options?: {
    instanceId?: string
    prompt?: string
    autoSubmit?: boolean
    runLocalOnly?: boolean
  }) {
    if (options?.instanceId) {
      selectedInstanceId.value = options.instanceId
    }
    open.value = true
    if (options?.prompt || options?.autoSubmit || options?.runLocalOnly) {
      triggerSeq += 1
      pendingTrigger.value = {
        seq: triggerSeq,
        instanceId: options.instanceId,
        prompt: options.prompt,
        autoSubmit: options.autoSubmit,
        runLocalOnly: options.runLocalOnly,
      }
    }
  }

  function closeAiDiagnose() {
    open.value = false
  }

  function toggleAiDiagnose() {
    open.value = !open.value
  }

  function consumePendingTrigger(seq: number) {
    if (pendingTrigger.value?.seq === seq) {
      pendingTrigger.value = null
    }
  }

  function syncRouteInstanceId(instanceId: string) {
    const trimmed = instanceId.trim()
    if (trimmed) {
      selectedInstanceId.value = trimmed
    }
  }

  return {
    open,
    expanded,
    selectedInstanceId,
    selectedProfileId,
    webSearchEnabled,
    thinkingEnabled,
    attachedContexts,
    contextOptions,
    pendingTrigger,
    openAiDiagnose,
    closeAiDiagnose,
    toggleAiDiagnose,
    consumePendingTrigger,
    syncRouteInstanceId,
  }
}
