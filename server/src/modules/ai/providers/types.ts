import type { AiCitationDto, AiProtocol } from '../../../../../shared/contracts/ai'
import type { AiToolSchemaDefinition } from '../readonly-tools'

export interface AiToolCallRequest {
  id: string
  name: string
  argumentsJson: string
  /** Gemini 部分模型在函数调用中携带的 thoughtSignature */
  thoughtSignature?: string
}

export type AiConversationMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; reasoningContent?: string; toolCalls?: AiToolCallRequest[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string }

export interface AiStreamCallInput {
  protocol: AiProtocol
  baseUrl: string
  apiKey: string
  model: string
  allowLocalAddress: boolean
  useSystemProxy: boolean
  temperature: number
  systemPrompt: string
  messages: AiConversationMessage[]
  tools: AiToolSchemaDefinition[]
  enableNativeWebSearch: boolean
  enableThinking?: boolean
  signal?: AbortSignal
  timeoutMs?: number
}

export type AiStreamChunk =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_call'; call: AiToolCallRequest }
  | { type: 'citation'; item: AiCitationDto }

export class AiToolUnsupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AiToolUnsupportedError'
  }
}

export class AiNativeWebSearchUnsupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AiNativeWebSearchUnsupportedError'
  }
}

export class AiThinkingUnsupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AiThinkingUnsupportedError'
  }
}

export class AiUpstreamHttpError extends Error {
  status: number
  bodyText: string

  constructor(status: number, bodyText: string, message?: string) {
    super(message ?? `上游模型返回 HTTP ${status}`)
    this.name = 'AiUpstreamHttpError'
    this.status = status
    this.bodyText = bodyText
  }
}

/** 从 ReadableStream 增量解析 SSE 事件（兼容 CRLF 与分片边界） */
export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<{ event: string; data: string }> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  const parseBlock = (block: string): { event: string; data: string } | null => {
    const lines = block.split('\n')
    let event = 'message'
    const dataLines: string[] = []
    for (const rawLine of lines) {
      const line = rawLine.trimEnd()
      if (!line || line.startsWith(':')) continue
      if (line.startsWith('event:')) {
        event = line.slice(6).trim()
      }
      else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart())
      }
    }
    if (dataLines.length === 0) return null
    return { event, data: dataLines.join('\n') }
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
        const parsed = parseBlock(block)
        if (parsed) yield parsed
        boundary = buffer.indexOf('\n\n')
      }
    }
    const rest = buffer.trim()
    if (rest) {
      const parsed = parseBlock(rest)
      if (parsed) yield parsed
    }
  }
  finally {
    reader.releaseLock()
  }
}

export function extractErrorMessageFromBody(raw: string): string {
  if (!raw) return ''
  try {
    const parsed = JSON.parse(raw) as {
      error?: { message?: string } | string
      message?: string
    }
    if (typeof parsed.error === 'string') return parsed.error
    if (typeof parsed.error?.message === 'string') return parsed.error.message
    if (typeof parsed.message === 'string') return parsed.message
  }
  catch {
    // 非 JSON 文本原样截断
  }
  return raw.replace(/\s+/g, ' ').trim().slice(0, 240)
}
