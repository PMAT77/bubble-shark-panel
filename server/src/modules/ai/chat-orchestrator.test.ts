import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import type { AiStreamEvent } from '../../../../shared/contracts/ai'
import type { DbAiModelProfileRaw } from '../../shared/db/ai-repository'
import type { AiCollectedContext } from './context-collector'
import { resolveLlmTurnIntent, runAiChatTurn } from './chat-orchestrator'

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

function makeProfile(): DbAiModelProfileRaw {
  return {
    id: 'p-ds',
    name: 'DeepSeek',
    presetId: 'deepseek',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test',
    model: 'deepseek-chat',
    allowLocalAddress: false,
    useSystemProxy: false,
    enableToolCalling: true,
    temperature: 0.2,
    isDefault: true,
    enabled: true,
    createdAt: '',
    updatedAt: '',
  }
}

function makeCtx(): AiCollectedContext {
  return {
    instance: {
      id: 'inst-1',
      nodeId: 'local-node',
      name: '测试森林服',
      gameCode: '343050',
      status: 'running',
      containerId: 'c1',
      runtimePid: 100,
      runtimeStartedAt: new Date().toISOString(),
      installPath: '/data/inst-1',
      configPath: null,
      queryPort: null,
      gamePort: 10999,
      rconPort: null,
      lastCommand: null,
      lastExitCode: null,
      lastError: null,
      lastErrorPhase: null,
      runtimeWarning: null,
      runtimeReadyAt: new Date().toISOString(),
      runtimeFailureKind: null,
      unexpectedExitAt: null,
      installLogStatus: null,
      installPercent: null,
      installLogUpdatedAt: null,
      updateAvailable: false,
      localBuildId: null,
      remoteBuildId: null,
      updateCheckedAt: null,
      autoStart: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    runtimeMode: 'native',
    installPath: '/data/inst-1',
    worlds: [
      { id: 'master', displayName: '地上', kind: 'surface', role: 'master', enabled: true, configured: true, state: 'running' },
    ],
    worldLogSlices: [],
    consoleLogText: '',
    combinedLogText: 'E_INVALID_TOKEN: Invalid cluster token',
    mods: [],
    blacklistedMap: new Map(),
    overlappingPorts: [],
    hostPortConflicts: [],
    hostMemory: { totalMb: 8192, availableMb: 4096, swapTotalMb: 2048, swapFreeMb: 2048 },
    estimatedRequiredMemoryMb: 512,
    clusterConfigSnippet: '',
    summary: {
      instanceId: 'inst-1',
      instanceName: '测试森林服',
      status: 'running',
      runtimeMode: 'native',
      worldCount: 1,
      logLinesCount: 10,
      modCount: 0,
      enabledModCount: 0,
      includeLogs: true,
      includeMods: true,
      includeConfig: true,
      redaction: { secrets: 0, playerIds: 0, paths: 0, ips: 0 },
    },
    promptSnapshotText: 'SECRET_LOG_MARKER_123',
  }
}

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('AI 对话编排分流与深度思考降级', () => {
  it('resolveLlmTurnIntent 精准区分普通对话、明确诊断、显式上下文与追问', () => {
    assert.equal(resolveLlmTurnIntent({ userMessage: '你好', explicitContext: false, history: [] }), 'chat')
    assert.equal(resolveLlmTurnIntent({ userMessage: '怎么打龙蝇', explicitContext: false, history: [] }), 'chat')
    assert.equal(resolveLlmTurnIntent({ userMessage: '123', explicitContext: false, history: [] }), 'chat')
    assert.equal(resolveLlmTurnIntent({ userMessage: '为什么启动失败', explicitContext: false, history: [] }), 'diagnose')
    assert.equal(resolveLlmTurnIntent({ userMessage: '哪个 mod 报错', explicitContext: false, history: [] }), 'diagnose')
    assert.equal(resolveLlmTurnIntent({ userMessage: '帮我分析日志', explicitContext: false, history: [] }), 'diagnose')
    assert.equal(resolveLlmTurnIntent({ userMessage: '帮我看看这个', explicitContext: true, history: [] }), 'diagnose')

    const ctxHistory = [
      {
        id: 'a1',
        sessionId: 's1',
        role: 'assistant' as const,
        content: '发现令牌无效',
        meta: { contextSummary: makeCtx().summary },
        createdAt: '',
      },
    ]
    assert.equal(resolveLlmTurnIntent({ userMessage: '那怎么修', explicitContext: false, history: ctxHistory }), 'diagnose_followup')
    assert.equal(resolveLlmTurnIntent({ userMessage: '你好', explicitContext: false, history: ctxHistory }), 'chat')
  })

  it('自定义模型普通对话不注入日志快照、不推送 report 卡片、不传面板诊断工具', async () => {
    let sentBody: Record<string, unknown> | null = null
    globalThis.fetch = async (_url, init) => {
      sentBody = JSON.parse(String(init?.body ?? '{}'))
      return sseResponse(['data: {"choices":[{"delta":{"content":"你好，有什么可以帮你的？"}}]}\n\n', 'data: [DONE]\n\n'])
    }
    const events: AiStreamEvent[] = []
    const res = await runAiChatTurn({
      ctx: null,
      history: [],
      userMessage: '你好',
      profile: makeProfile(),
      searchConfig: null,
      webSearch: false,
      thinking: false,
      explicitContext: false,
      signal: new AbortController().signal,
      emit: event => events.push(event),
    })
    assert.equal(res.intent, 'chat')
    assert.equal(res.report, undefined)
    assert.ok(!events.some(e => e.type === 'report'))
    assert.ok(!events.some(e => e.type === 'context'))
    assert.equal(sentBody?.['tools'], undefined)
    assert.ok(!JSON.stringify(sentBody).includes('untrusted_log_data'))
  })

  it('自定义模型明确排障注入脱敏快照与只读工具，但不向前端发射本地 report 卡片', async () => {
    let sentBody: Record<string, unknown> | null = null
    globalThis.fetch = async (_url, init) => {
      sentBody = JSON.parse(String(init?.body ?? '{}'))
      return sseResponse(['data: {"choices":[{"delta":{"content":"集群令牌已失效。"}}]}\n\n', 'data: [DONE]\n\n'])
    }
    const events: AiStreamEvent[] = []
    const res = await runAiChatTurn({
      ctx: makeCtx(),
      history: [],
      userMessage: '为什么启动失败',
      profile: makeProfile(),
      searchConfig: null,
      webSearch: false,
      thinking: false,
      explicitContext: false,
      signal: new AbortController().signal,
      emit: event => events.push(event),
    })
    assert.equal(res.intent, 'diagnose')
    assert.equal(res.report, undefined)
    assert.ok(!events.some(e => e.type === 'report'))
    assert.ok(events.some(e => e.type === 'context'))
    const tools = (sentBody as Record<string, unknown> | null)?.['tools']
    assert.ok(Array.isArray(tools) && tools.length > 0)
    assert.ok(JSON.stringify(sentBody).includes('SECRET_LOG_MARKER_123'))
  })

  it('开启深度思考遇到不支持端点时自动降级重试并推送 notice', async () => {
    let callCount = 0
    globalThis.fetch = async () => {
      callCount += 1
      if (callCount === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'unknown parameter: thinking' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return sseResponse(['data: {"choices":[{"delta":{"content":"回退成功"}}]}\n\n', 'data: [DONE]\n\n'])
    }
    const events: AiStreamEvent[] = []
    const res = await runAiChatTurn({
      ctx: null,
      history: [],
      userMessage: '怎么打龙蝇',
      profile: makeProfile(),
      searchConfig: null,
      webSearch: false,
      thinking: true,
      explicitContext: false,
      signal: new AbortController().signal,
      emit: event => events.push(event),
    })
    assert.equal(callCount, 2)
    assert.equal(res.content, '回退成功')
    assert.ok(events.some(e => e.type === 'notice' && e.data.text.includes('深度思考')))
  })
})
