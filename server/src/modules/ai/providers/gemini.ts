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

/** 拼装 Gemini 原生流式地址（严格不把 API Key 放进 URL query，改走 x-goog-api-key Header） */
export function normalizeGeminiStreamUrl(rawBase: string, model: string): string {
  const trimmed = rawBase.trim().replace(/\/+$/, '')
  const normalizedModel = model.trim().replace(/^models\//, '')
  const base = trimmed.endsWith('/v1beta') ? trimmed : `${trimmed}/v1beta`
  return `${base}/models/${encodeURIComponent(normalizedModel)}:streamGenerateContent?alt=sse`
}

function buildGeminiContents(input: AiStreamCallInput): unknown[] {
  const out: Array<{ role: 'user' | 'model'; parts: unknown[] }> = []
  for (const msg of input.messages) {
    if (msg.role === 'user') {
      out.push({ role: 'user', parts: [{ text: msg.content }] })
    }
    else if (msg.role === 'assistant') {
      const parts: unknown[] = []
      if (msg.content) parts.push({ text: msg.content })
      if (msg.toolCalls) {
        for (const call of msg.toolCalls) {
          let args: unknown = {}
          try {
            args = JSON.parse(call.argumentsJson || '{}')
          }
          catch {
            args = {}
          }
          const part: Record<string, unknown> = {
            functionCall: {
              name: call.name,
              args,
            },
          }
          if (call.thoughtSignature) {
            part.thoughtSignature = call.thoughtSignature
          }
          parts.push(part)
        }
      }
      if (parts.length > 0) out.push({ role: 'model', parts })
    }
    else if (msg.role === 'tool') {
      const responsePart = {
        functionResponse: {
          name: msg.name,
          response: { output: msg.content },
        },
      }
      const prev = out[out.length - 1]
      if (prev && prev.role === 'user' && prev.parts.every(p => typeof p === 'object' && p !== null && 'functionResponse' in p)) {
        prev.parts.push(responsePart)
      }
      else {
        out.push({ role: 'user', parts: [responsePart] })
      }
    }
  }
  return out
}

export async function* streamGemini(input: AiStreamCallInput): AsyncGenerator<AiStreamChunk> {
  const endpoint = normalizeGeminiStreamUrl(input.baseUrl, input.model)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'text/event-stream',
    'x-goog-api-key': input.apiKey.trim(),
  }

  const tools: unknown[] = []
  if (input.tools.length > 0) {
    tools.push({
      functionDeclarations: input.tools.map(tool => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
    })
  }
  if (input.enableNativeWebSearch && input.tools.length === 0) {
    // Gemini 多款模型不支持 functionDeclarations 与 google_search 混用；
    // 仅在无自定义工具时直接注入原生 google_search，否则优先由联网只读工具协同。
    tools.push({ google_search: {} })
  }

  const generationConfig: Record<string, unknown> = {
    temperature: input.temperature,
  }
  if (input.enableThinking) {
    generationConfig.thinkingConfig = { includeThoughts: true }
  }
  const body: Record<string, unknown> = {
    systemInstruction: {
      parts: [{ text: input.systemPrompt }],
    },
    contents: buildGeminiContents(input),
    generationConfig,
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
    if (input.enableThinking && res.status === 400 && /thinkingConfig|includeThoughts|thinking/i.test(errText)) {
      throw new AiThinkingUnsupportedError(extractErrorMessageFromBody(errText) || '该 Gemini 模型不支持开启深度思考')
    }
    if (input.enableNativeWebSearch && res.status === 400 && /google_search|grounding/i.test(errText)) {
      throw new AiNativeWebSearchUnsupportedError(extractErrorMessageFromBody(errText) || '该 Gemini 模型不支持原生 Google 搜索')
    }
    if (input.tools.length > 0 && res.status === 400 && /function.?decl|tool|not support/i.test(errText)) {
      throw new AiToolUnsupportedError(extractErrorMessageFromBody(errText) || '该 Gemini 模型不支持工具调用')
    }
    throw new AiUpstreamHttpError(res.status, errText, extractErrorMessageFromBody(errText) || `Gemini 返回 HTTP ${res.status}`)
  }
  if (!res.body) {
    await res.cancel()
    throw new AiUpstreamHttpError(502, '', 'Gemini 未返回响应流')
  }

  let callSeq = 0
  const seenCitations = new Set<string>()

  for await (const frame of parseSseStream(res.body)) {
    if (!frame.data) continue
    let payload: {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string
            thought?: boolean
            thoughtSignature?: string
            functionCall?: { name?: string; args?: Record<string, unknown> }
          }>
        }
        groundingMetadata?: {
          groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>
        }
      }>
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
    const candidate = payload.candidates?.[0]
    if (!candidate) continue
    for (const part of candidate.content?.parts ?? []) {
      if (part.functionCall?.name) {
        callSeq += 1
        yield {
          type: 'tool_call',
          call: {
            id: `gemini_call_${callSeq}`,
            name: part.functionCall.name,
            argumentsJson: JSON.stringify(part.functionCall.args ?? {}),
            thoughtSignature: part.thoughtSignature,
          },
        }
      }
      else if (typeof part.text === 'string' && part.text) {
        if (part.thought) {
          yield { type: 'thinking', text: part.text }
        }
        else {
          yield { type: 'text', text: part.text }
        }
      }
    }
    for (const chunk of candidate.groundingMetadata?.groundingChunks ?? []) {
      const uri = chunk.web?.uri?.trim()
      if (!uri || !/^https?:\/\//i.test(uri) || seenCitations.has(uri)) continue
      seenCitations.add(uri)
      yield {
        type: 'citation',
        item: {
          title: chunk.web?.title?.trim() || uri,
          url: uri,
          source: 'native',
        },
      }
    }
  }
}
