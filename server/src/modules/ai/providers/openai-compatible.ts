import { aiHttpRequest } from '../url-guard'
import {
  type AiStreamCallInput,
  type AiStreamChunk,
  AiThinkingUnsupportedError,
  AiToolUnsupportedError,
  AiUpstreamHttpError,
  extractErrorMessageFromBody,
  parseSseStream,
} from './types'

export function normalizeOpenAiChatCompletionsUrl(rawBase: string): string {
  const trimmed = rawBase.trim().replace(/\/+$/, '')
  if (trimmed.endsWith('/chat/completions')) return trimmed
  if (/\/v\d+(?:\/openai)?$/i.test(trimmed)) return `${trimmed}/chat/completions`
  return `${trimmed}/v1/chat/completions`
}

function buildOpenAiMessages(input: AiStreamCallInput): unknown[] {
  const messages: unknown[] = [{ role: 'system', content: input.systemPrompt }]
  for (const msg of input.messages) {
    if (msg.role === 'user') {
      messages.push({ role: 'user', content: msg.content })
    }
    else if (msg.role === 'assistant') {
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        const entry: Record<string, unknown> = {
          role: 'assistant',
          content: msg.content || null,
          tool_calls: msg.toolCalls.map(call => ({
            id: call.id,
            type: 'function',
            function: {
              name: call.name,
              arguments: call.argumentsJson || '{}',
            },
          })),
        }
        // DeepSeek 思考模式多轮 Tool Calling 要求回传同轮 reasoning_content，否则返回 HTTP 400
        if (msg.reasoningContent !== undefined) {
          entry.reasoning_content = msg.reasoningContent
        }
        messages.push(entry)
      }
      else {
        messages.push({ role: 'assistant', content: msg.content })
      }
    }
    else if (msg.role === 'tool') {
      messages.push({
        role: 'tool',
        tool_call_id: msg.toolCallId,
        content: msg.content,
      })
    }
  }
  return messages
}

function isAlwaysReasoningModel(model: string): boolean {
  return /deepseek-reasoner|deepseek-r1|^o[134](?:-|$)/i.test(model.trim())
}

function usesEnableThinkingFlag(baseUrl: string): boolean {
  return /dashscope\.aliyuncs\.com|siliconflow\.cn/i.test(baseUrl)
}

function looksLikeThinkingUnsupported(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 422 && status !== 501) return false
  return /thinking|enable_thinking|reasoning|unknown parameter|extra_body|invalid.*field/i.test(bodyText)
}

function looksLikeToolsUnsupported(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 422 && status !== 501) return false
  return /tool|function.?call|not support|unknown parameter|invalid.*tools/i.test(bodyText)
}

export async function* streamOpenAiCompatible(input: AiStreamCallInput): AsyncGenerator<AiStreamChunk> {
  const endpoint = normalizeOpenAiChatCompletionsUrl(input.baseUrl)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'text/event-stream',
  }
  if (input.apiKey.trim()) {
    headers.Authorization = `Bearer ${input.apiKey.trim()}`
  }

  const body: Record<string, unknown> = {
    model: input.model,
    stream: true,
    temperature: input.temperature,
    messages: buildOpenAiMessages(input),
  }
  const thinkingRequested = Boolean(input.enableThinking) && !isAlwaysReasoningModel(input.model)
  if (thinkingRequested) {
    if (usesEnableThinkingFlag(input.baseUrl)) {
      body.enable_thinking = true
    }
    else {
      body.thinking = { type: 'enabled' }
    }
  }
  if (input.tools.length > 0) {
    body.tools = input.tools.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }))
    body.tool_choice = 'auto'
  }

  const res = await aiHttpRequest(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: input.signal,
    timeoutMs: input.timeoutMs ?? 90_000,
    allowLocalAddress: input.allowLocalAddress,
    useSystemProxy: input.useSystemProxy,
  })

  if (!res.ok) {
    const errText = await res.text()
    if (thinkingRequested && looksLikeThinkingUnsupported(res.status, errText)) {
      throw new AiThinkingUnsupportedError(extractErrorMessageFromBody(errText) || '该端点不支持通过参数开启深度思考')
    }
    if (input.tools.length > 0 && looksLikeToolsUnsupported(res.status, errText)) {
      throw new AiToolUnsupportedError(extractErrorMessageFromBody(errText) || '该模型不支持工具调用')
    }
    throw new AiUpstreamHttpError(res.status, errText, extractErrorMessageFromBody(errText) || `上游返回 HTTP ${res.status}`)
  }
  if (!res.body) {
    await res.cancel()
    throw new AiUpstreamHttpError(502, '', '上游未返回响应流')
  }

  const pendingCalls = new Map<number, { id: string; name: string; args: string }>()

  for await (const frame of parseSseStream(res.body)) {
    if (frame.data === '[DONE]') break
    let parsed: {
      choices?: Array<{
        delta?: {
          content?: string | null
          reasoning_content?: string | null
          tool_calls?: Array<{
            index?: number
            id?: string
            function?: { name?: string; arguments?: string }
          }>
        }
      }>
      error?: { message?: string }
    }
    try {
      parsed = JSON.parse(frame.data)
    }
    catch {
      continue
    }
    if (parsed.error?.message) {
      throw new AiUpstreamHttpError(502, frame.data, parsed.error.message)
    }
    const delta = parsed.choices?.[0]?.delta
    if (!delta) continue
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      yield { type: 'thinking', text: delta.reasoning_content }
    }
    if (typeof delta.content === 'string' && delta.content) {
      yield { type: 'text', text: delta.content }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = typeof tc.index === 'number' ? tc.index : 0
        const current = pendingCalls.get(idx) ?? { id: tc.id || `call_${idx}`, name: '', args: '' }
        if (tc.id) current.id = tc.id
        if (tc.function?.name) current.name += tc.function.name
        if (tc.function?.arguments) current.args += tc.function.arguments
        pendingCalls.set(idx, current)
      }
    }
  }

  for (const [, call] of [...pendingCalls.entries()].sort((a, b) => a[0] - b[0])) {
    if (call.name) {
      yield {
        type: 'tool_call',
        call: {
          id: call.id,
          name: call.name,
          argumentsJson: call.args || '{}',
        },
      }
    }
  }
}
