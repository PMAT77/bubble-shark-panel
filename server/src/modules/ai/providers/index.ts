import type { AiProtocol, AiProviderModelsResultDto, AiTestResultDto } from '../../../../../shared/contracts/ai'
import { aiHttpRequest } from '../url-guard'
import { streamAnthropic } from './anthropic'
import { streamGemini } from './gemini'
import { streamOpenAiCompatible } from './openai-compatible'
import {
  type AiStreamCallInput,
  type AiStreamChunk,
  AiUpstreamHttpError,
  extractErrorMessageFromBody,
} from './types'

export * from './types'

export function streamAiCompletion(input: AiStreamCallInput): AsyncGenerator<AiStreamChunk> {
  switch (input.protocol) {
    case 'anthropic':
      return streamAnthropic(input)
    case 'gemini':
      return streamGemini(input)
    case 'openai-compatible':
    default:
      return streamOpenAiCompatible(input)
  }
}

export function formatAiUpstreamError(error: unknown, runtimeMode?: string): string {
  if (error instanceof AiUpstreamHttpError) {
    if (error.status === 401) return `鉴权失败（HTTP 401）：API Key 无效或已过期`
    if (error.status === 403) return `访问被拒绝（HTTP 403）：${error.message || '无权访问该模型或区域受限'}`
    if (error.status === 404) return `接口或模型不存在（HTTP 404）：请核对 Base URL 与模型名称`
    if (error.status === 429) return `请求被限流或额度不足（HTTP 429）：${error.message || '请稍后再试'}`
    return `上游服务异常（HTTP ${error.status}）：${error.message || '请检查模型服务状态'}`
  }
  if (error instanceof Error) {
    const raw = error.message || ''
    if (/ECONNREFUSED|fetch failed/i.test(raw)) {
      if (runtimeMode === 'docker') {
        return '无法连接到模型服务（连接被拒绝）。若在 Docker 下访问宿主机 Ollama，请使用 http://host.docker.internal:11434/v1'
      }
      return '无法连接到模型服务，请检查接口地址、代理或本地服务是否已启动'
    }
    if (/timeout|abort|超时/i.test(raw)) {
      return '连接模型服务超时或已取消，请检查网络连通性与代理设置'
    }
    return raw
  }
  return '调用模型服务失败'
}

export async function testAiModelConnection(params: {
  protocol: AiProtocol
  baseUrl: string
  apiKey: string
  model: string
  allowLocalAddress: boolean
  useSystemProxy: boolean
  runtimeMode?: string
}): Promise<AiTestResultDto> {
  const start = Date.now()
  if (!params.baseUrl.trim() || !params.model.trim()) {
    return {
      ok: false,
      latencyMs: 0,
      message: '请填写完整的接口地址与模型名称',
    }
  }
  if (params.protocol !== 'openai-compatible' && !params.apiKey.trim()) {
    return {
      ok: false,
      latencyMs: 0,
      message: '该原生协议必须填写 API Key',
    }
  }
  try {
    let preview = ''
    for await (const chunk of streamAiCompletion({
      protocol: params.protocol,
      baseUrl: params.baseUrl,
      apiKey: params.apiKey,
      model: params.model,
      allowLocalAddress: params.allowLocalAddress,
      useSystemProxy: params.useSystemProxy,
      temperature: 0,
      systemPrompt: '你是连通性探针，请只回复 OK。',
      messages: [{ role: 'user', content: 'ping' }],
      tools: [],
      enableNativeWebSearch: false,
      timeoutMs: 20_000,
    })) {
      if (chunk.type === 'text') {
        preview += chunk.text
        if (preview.length >= 60) break
      }
    }
    return {
      ok: true,
      latencyMs: Date.now() - start,
      message: `连接成功（${Date.now() - start} ms）`,
      replyPreview: preview.trim().slice(0, 60) || '已收到响应',
    }
  }
  catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      message: formatAiUpstreamError(error, params.runtimeMode),
    }
  }
}

export function normalizeOpenAiModelsUrl(rawBase: string): string {
  const trimmed = rawBase.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '')
  if (trimmed.endsWith('/models')) return trimmed
  if (/\/v\d+(?:\/openai)?$/i.test(trimmed)) return `${trimmed}/models`
  return `${trimmed}/v1/models`
}

export function normalizeAnthropicModelsUrl(rawBase: string): string {
  const trimmed = rawBase.trim().replace(/\/+$/, '')
  if (trimmed.endsWith('/v1/messages')) return trimmed.replace(/\/messages$/, '/models')
  if (trimmed.endsWith('/messages')) return trimmed.replace(/\/messages$/, '/models')
  if (trimmed.endsWith('/models')) return trimmed
  if (trimmed.endsWith('/v1')) return `${trimmed}/models`
  return `${trimmed}/v1/models`
}

/** Gemini 模型列表端点（Key 走 x-goog-api-key Header，绝不拼进 URL） */
export function normalizeGeminiModelsUrl(rawBase: string): string {
  const trimmed = rawBase.trim().replace(/\/+$/, '')
  const base = trimmed.endsWith('/v1beta') ? trimmed : `${trimmed}/v1beta`
  return `${base}/models?pageSize=200`
}

function dedupeAndSortModels(ids: string[]): string[] {
  const set = new Set<string>()
  for (const raw of ids) {
    const clean = raw.trim()
    if (clean) set.add(clean)
  }
  return [...set].sort((a, b) => a.localeCompare(b)).slice(0, 200)
}

export async function fetchAiProviderModels(params: {
  protocol: AiProtocol
  baseUrl: string
  apiKey: string
  allowLocalAddress: boolean
  useSystemProxy: boolean
  runtimeMode?: string
}): Promise<AiProviderModelsResultDto> {
  const rawBase = params.baseUrl.trim()
  if (!rawBase) {
    return { ok: false, models: [], message: '请先填写接口地址' }
  }
  if (params.protocol !== 'openai-compatible' && !params.apiKey.trim()) {
    return { ok: false, models: [], message: '请先填写 API 密钥再获取模型列表' }
  }

  let endpoint: string
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (params.protocol === 'anthropic') {
    endpoint = normalizeAnthropicModelsUrl(rawBase)
    headers['anthropic-version'] = '2023-06-01'
    headers['x-api-key'] = params.apiKey.trim()
  }
  else if (params.protocol === 'gemini') {
    endpoint = normalizeGeminiModelsUrl(rawBase)
    headers['x-goog-api-key'] = params.apiKey.trim()
  }
  else {
    endpoint = normalizeOpenAiModelsUrl(rawBase)
    if (params.apiKey.trim()) {
      headers.Authorization = `Bearer ${params.apiKey.trim()}`
    }
  }

  try {
    const res = await aiHttpRequest(endpoint, {
      method: 'GET',
      headers,
      timeoutMs: 12_000,
      allowLocalAddress: params.allowLocalAddress,
      useSystemProxy: params.useSystemProxy,
    })
    const bodyText = await res.text()
    if (!res.ok) {
      throw new AiUpstreamHttpError(
        res.status,
        bodyText,
        extractErrorMessageFromBody(bodyText) || `上游返回 HTTP ${res.status}`,
      )
    }

    const parsed = JSON.parse(bodyText) as {
      data?: Array<string | { id?: string }>
      models?: Array<string | { name?: string; id?: string; supportedGenerationMethods?: string[] }>
    }

    const rawIds: string[] = []
    if (params.protocol === 'gemini' && Array.isArray(parsed.models)) {
      for (const item of parsed.models) {
        if (typeof item === 'string') {
          rawIds.push(item.replace(/^models\//, ''))
        }
        else if (item && typeof item.name === 'string') {
          const methods = item.supportedGenerationMethods
          if (Array.isArray(methods) && !methods.includes('generateContent')) continue
          rawIds.push(item.name.replace(/^models\//, ''))
        }
      }
    }
    else if (Array.isArray(parsed.data)) {
      for (const item of parsed.data) {
        if (typeof item === 'string') rawIds.push(item)
        else if (item && typeof item.id === 'string') rawIds.push(item.id)
      }
    }
    else if (Array.isArray(parsed.models)) {
      for (const item of parsed.models) {
        if (typeof item === 'string') rawIds.push(item)
        else if (item && typeof item.name === 'string') rawIds.push(item.name)
        else if (item && typeof item.id === 'string') rawIds.push(item.id)
      }
    }

    const models = dedupeAndSortModels(rawIds)
    if (models.length === 0) {
      return { ok: false, models: [], message: '端点未返回可用模型列表，可手动输入模型名称' }
    }
    return {
      ok: true,
      models,
      message: `已获取 ${models.length} 个可用模型`,
    }
  }
  catch (error) {
    return {
      ok: false,
      models: [],
      message: formatAiUpstreamError(error, params.runtimeMode),
    }
  }
}
