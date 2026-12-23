import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
  AiThinkingUnsupportedError,
  AiToolUnsupportedError,
  fetchAiProviderModels,
  formatAiUpstreamError,
  normalizeAnthropicModelsUrl,
  normalizeGeminiModelsUrl,
  normalizeOpenAiModelsUrl,
  streamAiCompletion,
} from './providers'
import { normalizeOpenAiChatCompletionsUrl } from './providers/openai-compatible'
import { normalizeAnthropicMessagesUrl } from './providers/anthropic'
import { normalizeGeminiStreamUrl } from './providers/gemini'

const originalFetch = globalThis.fetch

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('AI 原生三协议适配层', () => {
  it('URL 规范化正确处理根域、/v1 与完整路径', () => {
    assert.equal(normalizeOpenAiChatCompletionsUrl('https://api.deepseek.com'), 'https://api.deepseek.com/v1/chat/completions')
    assert.equal(normalizeOpenAiChatCompletionsUrl('https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1/chat/completions')
    assert.equal(normalizeOpenAiChatCompletionsUrl('https://open.bigmodel.cn/api/paas/v4'), 'https://open.bigmodel.cn/api/paas/v4/chat/completions')
    assert.equal(normalizeAnthropicMessagesUrl('https://api.anthropic.com'), 'https://api.anthropic.com/v1/messages')
    const geminiUrl = normalizeGeminiStreamUrl('https://generativelanguage.googleapis.com', 'gemini-2.5-flash')
    assert.equal(geminiUrl, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse')
    assert.ok(!geminiUrl.includes('key='), 'Gemini API Key 不得拼进 URL query')
  })

  it('OpenAI 兼容协议解析思考链、文本流与工具调用增量', async () => {
    globalThis.fetch = async () => sseResponse([
      'data: {"choices":[{"delta":{"reasoning_content":"先查日志"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"发现"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"get_mod_","arguments":"{\\"work"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"detail","arguments":"shopId\\":\\"123\\"}"}}]}}]}\n\n',
      'data: [DONE]\n\n',
    ])

    const chunks = []
    for await (const chunk of streamAiCompletion({
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      model: 'demo',
      allowLocalAddress: false,
      useSystemProxy: false,
      temperature: 0.2,
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      enableNativeWebSearch: false,
    })) {
      chunks.push(chunk)
    }

    assert.deepEqual(chunks[0], { type: 'thinking', text: '先查日志' })
    assert.deepEqual(chunks[1], { type: 'text', text: '发现' })
    assert.deepEqual(chunks[2], {
      type: 'tool_call',
      call: { id: 'c1', name: 'get_mod_detail', argumentsJson: '{"workshopId":"123"}' },
    })
  })

  it('OpenAI 兼容模型不支持 tools 时抛出可降级错误', async () => {
    globalThis.fetch = async () => new Response(
      JSON.stringify({ error: { message: 'unknown parameter: tools is not supported' } }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    )
    await assert.rejects(async () => {
      for await (const _ of streamAiCompletion({
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test',
        model: 'demo',
        allowLocalAddress: false,
        useSystemProxy: false,
        temperature: 0.2,
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'get_host_and_port_health', label: '健康', description: 'd', parameters: { type: 'object' } }],
        enableNativeWebSearch: false,
      })) {
        // noop
      }
    }, AiToolUnsupportedError)
  })

  it('Anthropic 原生协议解析文本、tool_use 与原生 citation', async () => {
    let capturedHeaders: unknown
    let capturedBody: Record<string, unknown> | null = null
    globalThis.fetch = async (_url, init) => {
      capturedHeaders = init?.headers
      capturedBody = JSON.parse(String(init?.body ?? '{}'))
      return sseResponse([
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"结论"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"citations_delta","citation":{"title":"DST Wiki","url":"https://dontstarve.wiki.gg"}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_1","name":"get_host_and_port_health"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      ])
    }

    const chunks = []
    for await (const chunk of streamAiCompletion({
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-test',
      model: 'claude-sonnet-4-5',
      allowLocalAddress: false,
      useSystemProxy: false,
      temperature: 0.2,
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'diag' }],
      tools: [],
      enableNativeWebSearch: true,
    })) {
      chunks.push(chunk)
    }

    assert.equal((capturedHeaders as Record<string, string>)['x-api-key'], 'sk-ant-test')
    assert.ok(Array.isArray(capturedBody?.['tools']))
    assert.deepEqual(chunks, [
      { type: 'text', text: '结论' },
      { type: 'citation', item: { title: 'DST Wiki', url: 'https://dontstarve.wiki.gg', source: 'native' } },
      { type: 'tool_call', call: { id: 'tu_1', name: 'get_host_and_port_health', argumentsJson: '{}' } },
    ])
  })

  it('Gemini 原生协议使用 x-goog-api-key Header 并解析 groundingChunks 引用', async () => {
    let capturedUrl = ''
    let capturedHeaders: Record<string, string> = {}
    globalThis.fetch = async (url, init) => {
      capturedUrl = String(url)
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"诊断中"}]},"groundingMetadata":{"groundingChunks":[{"web":{"uri":"https://steamcommunity.com/sharedfiles/filedetails/?id=1","title":"Workshop"}}]}}]}\n\n',
      ])
    }

    const chunks = []
    for await (const chunk of streamAiCompletion({
      protocol: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'AIza-test-header',
      model: 'gemini-2.5-flash',
      allowLocalAddress: false,
      useSystemProxy: false,
      temperature: 0.2,
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'diag' }],
      tools: [],
      enableNativeWebSearch: true,
    })) {
      chunks.push(chunk)
    }

    assert.ok(!capturedUrl.includes('AIza-test-header'))
    assert.equal(capturedHeaders['x-goog-api-key'], 'AIza-test-header')
    assert.deepEqual(chunks, [
      { type: 'text', text: '诊断中' },
      { type: 'citation', item: { title: 'Workshop', url: 'https://steamcommunity.com/sharedfiles/filedetails/?id=1', source: 'native' } },
    ])
  })

  it('Docker 模式连接被拒绝错误给出 host.docker.internal 提示', () => {
    const msg = formatAiUpstreamError(new Error('fetch failed ECONNREFUSED'), 'docker')
    assert.ok(msg.includes('host.docker.internal'))
  })

  it('三协议获取可用模型列表：URL 规范化、鉴权头与模型解析', async () => {
    assert.equal(normalizeOpenAiModelsUrl('https://api.deepseek.com'), 'https://api.deepseek.com/v1/models')
    assert.equal(normalizeOpenAiModelsUrl('https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1/models')
    assert.equal(normalizeAnthropicModelsUrl('https://api.anthropic.com'), 'https://api.anthropic.com/v1/models')
    assert.equal(
      normalizeGeminiModelsUrl('https://generativelanguage.googleapis.com'),
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200',
    )

    // OpenAI 兼容
    globalThis.fetch = async () => new Response(
      JSON.stringify({ data: [{ id: 'deepseek-reasoner' }, { id: 'deepseek-chat' }, { id: 'deepseek-chat' }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
    const oaiRes = await fetchAiProviderModels({
      protocol: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-test',
      allowLocalAddress: false,
      useSystemProxy: false,
    })
    assert.equal(oaiRes.ok, true)
    assert.deepEqual(oaiRes.models, ['deepseek-chat', 'deepseek-reasoner'])

    // Anthropic
    let antHeader = ''
    globalThis.fetch = async (_url, init) => {
      antHeader = ((init?.headers ?? {}) as Record<string, string>)['x-api-key'] ?? ''
      return new Response(
        JSON.stringify({ data: [{ id: 'claude-sonnet-4-5' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    const antRes = await fetchAiProviderModels({
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-1',
      allowLocalAddress: false,
      useSystemProxy: false,
    })
    assert.equal(antHeader, 'sk-ant-1')
    assert.deepEqual(antRes.models, ['claude-sonnet-4-5'])

    // Gemini（仅保留支持 generateContent 的模型并剥离 models/ 前缀）
    let geminiUrl = ''
    let geminiKey = ''
    globalThis.fetch = async (url, init) => {
      geminiUrl = String(url)
      geminiKey = ((init?.headers ?? {}) as Record<string, string>)['x-goog-api-key'] ?? ''
      return new Response(
        JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    const gemRes = await fetchAiProviderModels({
      protocol: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'AIza-secret',
      allowLocalAddress: false,
      useSystemProxy: false,
    })
    assert.ok(!geminiUrl.includes('AIza-secret'))
    assert.equal(geminiKey, 'AIza-secret')
    assert.deepEqual(gemRes.models, ['gemini-2.5-flash'])
  })

  it('深度思考参数：DeepSeek thinking 与 reasoning_content 回传、降级异常、Anthropic/Gemini 推理参数', async () => {
    // DeepSeek deepseek-chat 开启 thinking + 多轮 Tool Calling 回传 reasoning_content
    let capturedBody: Record<string, unknown> | null = null
    globalThis.fetch = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}'))
      return sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', 'data: [DONE]\n\n'])
    }
    for await (const _ of streamAiCompletion({
      protocol: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-ds',
      model: 'deepseek-chat',
      allowLocalAddress: false,
      useSystemProxy: false,
      temperature: 0.2,
      systemPrompt: 'sys',
      messages: [
        { role: 'user', content: '查日志' },
        {
          role: 'assistant',
          content: '',
          reasoningContent: '先调用工具看日志',
          toolCalls: [{ id: 'c1', name: 'get_world_log_slice', argumentsJson: '{"worldId":"master"}' }],
        },
        { role: 'tool', toolCallId: 'c1', name: 'get_world_log_slice', content: 'log ok' },
      ],
      tools: [],
      enableNativeWebSearch: false,
      enableThinking: true,
    })) {
      // noop
    }
    assert.deepEqual(capturedBody?.['thinking'], { type: 'enabled' })
    const sentMessages = capturedBody?.['messages'] as Array<Record<string, unknown>>
    assert.equal(sentMessages[2]?.['reasoning_content'], '先调用工具看日志')

    // 端点不支持 thinking 参数时抛出 AiThinkingUnsupportedError
    globalThis.fetch = async () => new Response(
      JSON.stringify({ error: { message: 'unknown parameter: thinking' } }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    )
    await assert.rejects(async () => {
      for await (const _ of streamAiCompletion({
        protocol: 'openai-compatible',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-test',
        model: 'gpt-4o-mini',
        allowLocalAddress: false,
        useSystemProxy: false,
        temperature: 0.2,
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        enableNativeWebSearch: false,
        enableThinking: true,
      })) {
        // noop
      }
    }, AiThinkingUnsupportedError)

    // Anthropic 开启 thinking 时省略 temperature 且 max_tokens > budget_tokens
    let antBody: Record<string, unknown> | null = null
    globalThis.fetch = async (_url, init) => {
      antBody = JSON.parse(String(init?.body ?? '{}'))
      return sseResponse(['event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n'])
    }
    for await (const _ of streamAiCompletion({
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant',
      model: 'claude-sonnet-4-5',
      allowLocalAddress: false,
      useSystemProxy: false,
      temperature: 0.2,
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      enableNativeWebSearch: false,
      enableThinking: true,
    })) {
      // noop
    }
    assert.equal(antBody?.['temperature'], undefined)
    assert.equal(antBody?.['max_tokens'], 8192)
    assert.deepEqual(antBody?.['thinking'], { type: 'enabled', budget_tokens: 4096 })

    // Gemini 开启 thinking 时传 thinkingConfig.includeThoughts
    let gemBody: Record<string, unknown> | null = null
    globalThis.fetch = async (_url, init) => {
      gemBody = JSON.parse(String(init?.body ?? '{}'))
      return sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}\n\n'])
    }
    for await (const _ of streamAiCompletion({
      protocol: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'AIza-key',
      model: 'gemini-2.5-flash',
      allowLocalAddress: false,
      useSystemProxy: false,
      temperature: 0.2,
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      enableNativeWebSearch: false,
      enableThinking: true,
    })) {
      // noop
    }
    assert.ok(gemBody !== null)
    const gemConfig = (gemBody as Record<string, unknown>)['generationConfig'] as Record<string, unknown>
    assert.deepEqual(gemConfig['thinkingConfig'], { includeThoughts: true })
  })
})
