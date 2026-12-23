import api from '../index'
import { resolveApiBaseUrl, withTrailingSlash } from '../base-url'
import type {
  AiCapabilitiesDto,
  AiChatContextOptions,
  AiChatMessageDto,
  AiChatSessionDto,
  AiChatStreamRequest,
  AiLocalDiagnosisReport,
  AiModelProfileDto,
  AiProviderModelsResultDto,
  AiProviderPresetDto,
  AiSearchConfigDto,
  AiSearchTestResultDto,
  AiStreamEvent,
  AiTestResultDto,
  FetchAiProviderModelsInput,
  SaveAiModelProfileInput,
  SaveAiSearchConfigInput,
  TestAiModelProfileInput,
} from '../../../shared/contracts/ai'

export type {
  AiCapabilitiesDto,
  AiChatContextOptions,
  AiChatMessageDto,
  AiChatSessionDto,
  AiChatStreamRequest,
  AiCitationDto,
  AiContextSummary,
  AiDiagnosisFinding,
  AiLocalDiagnosisReport,
  AiLocalQueryIntent,
  AiModelOptionDto,
  AiModelProfileDto,
  AiProtocol,
  AiProviderModelsResultDto,
  AiProviderPresetDto,
  AiSearchConfigDto,
  AiSearchProvider,
  AiSearchTestResultDto,
  AiStreamEvent,
  AiSuggestedAction,
  AiTestResultDto,
  AiToolTraceDto,
  FetchAiProviderModelsInput,
  SaveAiModelProfileInput,
  SaveAiSearchConfigInput,
  TestAiModelProfileInput,
} from '../../../shared/contracts/ai'

export { AI_LOCAL_PROFILE_ID, DEFAULT_AI_CONTEXT_OPTIONS } from '../../../shared/contracts/ai'

function buildStreamUrl(pathname: string): string {
  const base = withTrailingSlash(resolveApiBaseUrl({
    dev: import.meta.env.DEV,
    proxyEnabled: import.meta.env.VITE_ENABLE_PROXY,
    configured: import.meta.env.VITE_APP_API_BASEURL,
  }))
  return `${base}${pathname.replace(/^\/+/, '')}`
}

export interface StreamAiChatHandlers {
  onEvent: (event: AiStreamEvent) => void
  onError?: (message: string, code?: string) => void
}

const apiAi = {
  getPresets: () => api.get<{ runtimeMode: string; presets: AiProviderPresetDto[] }>('app/ai/providers/presets'),

  listProfiles: () => api.get<{ profiles: AiModelProfileDto[] }>('app/ai/providers'),

  saveProfile: (payload: SaveAiModelProfileInput) => api.post<{ profile: AiModelProfileDto }>('app/ai/providers/save', payload),

  deleteProfile: (id: string) => api.post<{ isSuccess: boolean }>('app/ai/providers/delete', { id }),

  testProfile: (payload: TestAiModelProfileInput) => api.post<AiTestResultDto>('app/ai/providers/test', payload, {
    timeout: 30_000,
    suppressErrorToast: true,
  }),

  fetchProviderModels: (payload: FetchAiProviderModelsInput) => api.post<AiProviderModelsResultDto>('app/ai/providers/models', payload, {
    timeout: 15_000,
    suppressErrorToast: true,
  }),

  getSearchConfig: () => api.get<{ config: AiSearchConfigDto }>('app/ai/search-config'),

  saveSearchConfig: (payload: SaveAiSearchConfigInput) => api.post<{ config: AiSearchConfigDto }>('app/ai/search-config/save', payload),

  testSearchConfig: (payload: {
    provider: AiSearchConfigDto['provider']
    baseUrl: string
    apiKey?: string
    allowLocalAddress: boolean
    useSystemProxy: boolean
    query?: string
  }) => api.post<AiSearchTestResultDto>('app/ai/search-config/test', payload, {
    timeout: 20_000,
    suppressErrorToast: true,
  }),

  getCapabilities: () => api.get<AiCapabilitiesDto>('app/ai/capabilities', {
    suppressErrorToast: true,
  }),

  diagnoseLocal: (payload: {
    instanceId: string
    message?: string
    contextOptions?: Partial<AiChatContextOptions>
  }) => api.post<{ report: AiLocalDiagnosisReport }>('app/ai/diagnose/local', payload),

  listSessions: (instanceId: string) => api.get<{ sessions: AiChatSessionDto[] }>('app/ai/sessions', {
    params: { instanceId },
    suppressErrorToast: true,
  }),

  listSessionMessages: (instanceId: string, sessionId: string) => api.get<{
    session: AiChatSessionDto
    messages: AiChatMessageDto[]
  }>('app/ai/sessions/messages', {
    params: { instanceId, sessionId },
    suppressErrorToast: true,
  }),

  deleteSession: (instanceId: string, sessionId: string) => api.post<{ isSuccess: boolean }>('app/ai/sessions/delete', {
    instanceId,
    sessionId,
  }),

  /** POST SSE 流式对话（Token 经 Header 传递，支持 AbortSignal 立即中断上游） */
  async streamChat(
    payload: AiChatStreamRequest,
    token: string,
    handlers: StreamAiChatHandlers,
    signal?: AbortSignal,
  ): Promise<void> {
    const response = await fetch(buildStreamUrl('app/ai/chat/stream'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream',
        ...(token ? { Token: token } : {}),
      },
      body: JSON.stringify(payload),
      signal,
    })

    const contentType = response.headers.get('content-type') ?? ''
    if (!response.ok || !contentType.includes('text/event-stream')) {
      let errMessage = `AI 诊断请求失败（HTTP ${response.status}）`
      let errCode: string | undefined
      try {
        const json = await response.json() as { error?: string; code?: string }
        if (json.error) errMessage = json.error
        if (json.code) errCode = json.code
      }
      catch {
        // 非 JSON 响应保留默认提示
      }
      handlers.onError?.(errMessage, errCode)
      return
    }

    if (!response.body) {
      handlers.onError?.('服务端未返回流式响应')
      return
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    const handleBlock = (block: string) => {
      let eventType = ''
      const dataLines: string[] = []
      for (const rawLine of block.split('\n')) {
        const line = rawLine.trimEnd()
        if (!line || line.startsWith(':')) continue
        if (line.startsWith('event:')) {
          eventType = line.slice(6).trim()
        }
        else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart())
        }
      }
      if (!eventType || dataLines.length === 0) return
      try {
        const data = JSON.parse(dataLines.join('\n'))
        handlers.onEvent({ type: eventType, data } as AiStreamEvent)
      }
      catch {
        // 忽略单个损坏帧
      }
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
        let boundary = buffer.indexOf('\n\n')
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          handleBlock(block)
          boundary = buffer.indexOf('\n\n')
        }
      }
      const rest = buffer.trim()
      if (rest) handleBlock(rest)
    }
    finally {
      reader.releaseLock()
    }
  },
}

export default apiAi
