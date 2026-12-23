import { aiHttpRequest } from '../url-guard'
import {
  AiNativeWebSearchUnsupportedError,
  type AiStreamCallInput,
  type AiStreamChunk,
  AiThinkingUnsupportedError,
  AiToolUnsupportedError,
  AiUpstreamHttpError,
  extractErrorMessageFromBody,
  parseSseStream,
} from './types'

export function normalizeAnthropicMessagesUrl(rawBase: string): string {
  const trimmed = rawBase.trim().replace(/\/+$/, '')
  if (trimmed.endsWith('/v1/messages') || trimmed.endsWith('/messages')) return trimmed
  if (trimmed.endsWith('/v1')) return `${trimmed}/messages`
  return `${trimmed}/v1/messages`
}

function buildAnthropicMessages(input: AiStreamCallInput): unknown[] {
  const out: Array<{ role: 'user' | 'assistant'; content: unknown }> = []
  for (const msg of input.messages) {
    if (msg.role === 'user') {
      out.push({ role: 'user', content: msg.content })
    }
    else if (msg.role === 'assistant') {
      const blocks: unknown[] = []
      if (msg.content) blocks.push({ type: 'text', text: msg.content })
      if (msg.toolCalls) {
        for (const call of msg.toolCalls) {
          let parsedInput: unknown = {}
          try {
            parsedInput = JSON.parse(call.argumentsJson || '{}')
          }
          catch {
            parsedInput = {}
          }
          blocks.push({
            type: 'tool_use',
            id: call.id,
            name: call.name,
            input: parsedInput,
          })
        }
      }
      if (blocks.length > 0) {
        out.push({ role: 'assistant', content: blocks })
      }
    }
    else if (msg.role === 'tool') {
      const toolResultBlock = {
        type: 'tool_result',
        tool_use_id: msg.toolCallId,
        content: msg.content,
      }
      const prev = out[out.length - 1]
      if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
        prev.content.push(toolResultBlock)
      }
      else {
        out.push({ role: 'user', content: [toolResultBlock] })
      }
    }
  }
  return out
}

export async function* streamAnthropic(input: AiStreamCallInput): AsyncGenerator<AiStreamChunk> {
  const endpoint = normalizeAnthropicMessagesUrl(input.baseUrl)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'text/event-stream',
    'anthropic-version': '2023-06-01',
    'x-api-key': input.apiKey.trim(),
  }

  const tools: unknown[] = input.tools.map(tool => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  }))
  if (input.enableNativeWebSearch) {
    tools.push({
      type: 'web_search_20250305',
      name: 'web_search',
      max_uses: 3,
    })
  }

  const body: Record<string, unknown> = {
    model: input.model,
    max_tokens: input.enableThinking ? 8192 : 4096,
    stream: true,
    system: input.systemPrompt,
    messages: buildAnthropicMessages(input),
  }
  if (input.enableThinking) {
    body.thinking = { type: 'enabled', budget_tokens: 4096 }
  }
  else {
    body.temperature = input.temperature
  }
  if (tools.length > 0) body.tools = tools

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
    if (input.enableThinking && res.status === 400 && /thinking|budget_tokens|temperature/i.test(errText)) {
      throw new AiThinkingUnsupportedError(extractErrorMessageFromBody(errText) || '该端点不支持开启深度思考')
    }
    if (input.enableNativeWebSearch && res.status === 400 && /web_search|20250305|tool.*type/i.test(errText)) {
      throw new AiNativeWebSearchUnsupportedError(extractErrorMessageFromBody(errText) || '该端点不支持 Anthropic 原生联网')
    }
    if (input.tools.length > 0 && res.status === 400 && /tool|input_schema|not support/i.test(errText)) {
      throw new AiToolUnsupportedError(extractErrorMessageFromBody(errText) || '该模型不支持工具调用')
    }
    throw new AiUpstreamHttpError(res.status, errText, extractErrorMessageFromBody(errText) || `Anthropic 返回 HTTP ${res.status}`)
  }
  if (!res.body) {
    await res.cancel()
    throw new AiUpstreamHttpError(502, '', 'Anthropic 未返回响应流')
  }

  const blocks = new Map<number, { type: string; id: string; name: string; inputJson: string }>()

  for await (const frame of parseSseStream(res.body)) {
    if (!frame.data) continue
    let payload: {
      type?: string
      index?: number
      content_block?: { type?: string; id?: string; name?: string }
      delta?: {
        type?: string
        text?: string
        thinking?: string
        partial_json?: string
        citation?: { url?: string; title?: string }
      }
      error?: { message?: string }
    }
    try {
      payload = JSON.parse(frame.data)
    }
    catch {
      continue
    }
    if (payload.error?.message) {
      throw new AiUpstreamHttpError(502, frame.data, payload.error.message)
    }
    if (payload.type === 'content_block_start' && typeof payload.index === 'number') {
      const cb = payload.content_block
      if (cb?.type === 'tool_use') {
        blocks.set(payload.index, {
          type: 'tool_use',
          id: cb.id || `tool_${payload.index}`,
          name: cb.name || '',
          inputJson: '',
        })
      }
    }
    else if (payload.type === 'content_block_delta') {
      const delta = payload.delta
      if (!delta) continue
      if (delta.type === 'text_delta' && delta.text) {
        yield { type: 'text', text: delta.text }
      }
      else if (delta.type === 'thinking_delta' && delta.thinking) {
        yield { type: 'thinking', text: delta.thinking }
      }
      else if (delta.type === 'input_json_delta' && delta.partial_json && typeof payload.index === 'number') {
        const block = blocks.get(payload.index)
        if (block) block.inputJson += delta.partial_json
      }
      else if (delta.type === 'citations_delta' && delta.citation?.url) {
        yield {
          type: 'citation',
          item: {
            title: delta.citation.title || delta.citation.url,
            url: delta.citation.url,
            source: 'native',
          },
        }
      }
    }
    else if (payload.type === 'content_block_stop' && typeof payload.index === 'number') {
      const block = blocks.get(payload.index)
      if (block && block.type === 'tool_use' && block.name) {
        blocks.delete(payload.index)
        yield {
          type: 'tool_call',
          call: {
            id: block.id,
            name: block.name,
            argumentsJson: block.inputJson || '{}',
          },
        }
      }
    }
  }
}
