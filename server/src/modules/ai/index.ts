import type { FastifyInstance } from 'fastify'
import { ErrorCode } from '../../../../shared/constants/error-code'
import {
  AI_LOCAL_PROFILE_ID,
  aiChatStreamRequestSchema,
  aiDeleteSessionSchema,
  aiDiagnoseLocalRequestSchema,
  aiSessionMessagesQuerySchema,
  aiSessionsQuerySchema,
  type AiCapabilitiesDto,
  type AiStreamEvent,
  deleteAiModelProfileSchema,
  fetchAiProviderModelsSchema,
  saveAiModelProfileSchema,
  saveAiSearchConfigSchema,
  testAiModelProfileSchema,
  testAiSearchConfigSchema,
} from '../../../../shared/contracts/ai'
import { loadServerConfig } from '../../shared/config'
import {
  appendAiChatMessage,
  createAiChatSession,
  deleteAiChatSessionForUser,
  deleteAiModelProfile,
  getAiChatSessionRecord,
  getAiModelProfileById,
  getAiSearchConfigMasked,
  getAiSearchConfigRaw,
  getGameInstanceById,
  listAiChatMessages,
  listAiChatSessions,
  listAiModelProfiles,
  listEnabledAiModelOptions,
  saveAiModelProfile,
  saveAiSearchConfig,
  updateAiChatSessionMeta,
} from '../../shared/db/index'
import { businessError, success } from '../../shared/http/response'
import { authorizeInstance, requirePermission } from '../system/auth'
import { resolveLlmTurnIntent, runAiChatTurn } from './chat-orchestrator'
import { collectAiDiagnosisContext } from './context-collector'
import { runLocalRulesDiagnosis } from './local-rules-engine'
import { describeAiSearchProvider, listAiProviderPresets } from './presets'
import { fetchAiProviderModels, testAiModelConnection } from './providers'
import { acquireAiSlot } from './rate-limit'
import { assertSafeAiTargetUrl } from './url-guard'
import { isAiSearchConfigReady, testAiWebSearchConfig } from './web-search'

/** AI 日志诊断模块（第 15 个业务模块，挂在 /app/ai/*） */
export function registerAiModule(app: FastifyInstance) {
  // ── 管理员配置：厂商预设与模型档案（settings:read / settings:write）─────
  app.get('/app/ai/providers/presets', async (request) => {
    const authError = await requirePermission(request, 'settings:read')
    if (authError) return authError
    const runtimeMode = loadServerConfig().runtimeMode
    return success({
      runtimeMode,
      presets: listAiProviderPresets(runtimeMode),
    }, request)
  })

  app.get('/app/ai/providers', async (request) => {
    const authError = await requirePermission(request, 'settings:read')
    if (authError) return authError
    const profiles = await listAiModelProfiles()
    return success({ profiles }, request)
  })

  app.post('/app/ai/providers/save', async (request) => {
    const authError = await requirePermission(request, 'settings:write')
    if (authError) return authError
    const parsed = saveAiModelProfileSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return businessError(parsed.error.issues[0]?.message ?? '模型配置参数无效', request)
    }
    try {
      await assertSafeAiTargetUrl(parsed.data.baseUrl, {
        allowLocalAddress: parsed.data.allowLocalAddress,
      })
    }
    catch (error) {
      return businessError(error instanceof Error ? error.message : '接口地址未通过安全校验', request)
    }
    const saved = await saveAiModelProfile(parsed.data)
    return success({ profile: saved }, request)
  })

  app.post('/app/ai/providers/delete', async (request) => {
    const authError = await requirePermission(request, 'settings:write')
    if (authError) return authError
    const parsed = deleteAiModelProfileSchema.safeParse(request.body ?? {})
    if (!parsed.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const deleted = await deleteAiModelProfile(parsed.data.id)
    if (!deleted) return businessError('模型档案不存在', request)
    return success({ isSuccess: true }, request)
  })

  app.post('/app/ai/providers/test', async (request) => {
    const authError = await requirePermission(request, 'settings:write')
    if (authError) return authError
    const parsed = testAiModelProfileSchema.safeParse(request.body ?? {})
    if (!parsed.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)

    const existing = parsed.data.id ? await getAiModelProfileById(parsed.data.id) : null
    const protocol = parsed.data.protocol ?? existing?.protocol ?? 'openai-compatible'
    const baseUrl = (parsed.data.baseUrl ?? existing?.baseUrl ?? '').trim()
    const model = (parsed.data.model ?? existing?.model ?? '').trim()
    const apiKey = parsed.data.apiKey?.trim() || existing?.apiKey || ''
    const allowLocalAddress = parsed.data.allowLocalAddress ?? existing?.allowLocalAddress ?? false
    const useSystemProxy = parsed.data.useSystemProxy ?? existing?.useSystemProxy ?? true

    const result = await testAiModelConnection({
      protocol,
      baseUrl,
      apiKey,
      model,
      allowLocalAddress,
      useSystemProxy,
      runtimeMode: loadServerConfig().runtimeMode,
    })
    return success(result, request)
  })

  app.post('/app/ai/providers/models', async (request) => {
    const authError = await requirePermission(request, 'settings:write')
    if (authError) return authError
    const parsed = fetchAiProviderModelsSchema.safeParse(request.body ?? {})
    if (!parsed.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)

    const existing = parsed.data.id ? await getAiModelProfileById(parsed.data.id) : null
    const protocol = parsed.data.protocol ?? existing?.protocol ?? 'openai-compatible'
    const baseUrl = (parsed.data.baseUrl ?? existing?.baseUrl ?? '').trim()
    const apiKey = parsed.data.apiKey?.trim() || existing?.apiKey || ''
    const allowLocalAddress = parsed.data.allowLocalAddress ?? existing?.allowLocalAddress ?? false
    const useSystemProxy = parsed.data.useSystemProxy ?? existing?.useSystemProxy ?? true

    const result = await fetchAiProviderModels({
      protocol,
      baseUrl,
      apiKey,
      allowLocalAddress,
      useSystemProxy,
      runtimeMode: loadServerConfig().runtimeMode,
    })
    return success(result, request)
  })

  // ── 管理员配置：可选外部联网搜索（settings:read / settings:write）───────
  app.get('/app/ai/search-config', async (request) => {
    const authError = await requirePermission(request, 'settings:read')
    if (authError) return authError
    const config = await getAiSearchConfigMasked()
    return success({ config }, request)
  })

  app.post('/app/ai/search-config/save', async (request) => {
    const authError = await requirePermission(request, 'settings:write')
    if (authError) return authError
    const parsed = saveAiSearchConfigSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return businessError(parsed.error.issues[0]?.message ?? '搜索配置参数无效', request)
    }
    if (parsed.data.baseUrl.trim()) {
      try {
        await assertSafeAiTargetUrl(parsed.data.baseUrl, {
          allowLocalAddress: parsed.data.allowLocalAddress,
        })
      }
      catch (error) {
        return businessError(error instanceof Error ? error.message : '搜索服务地址未通过安全校验', request)
      }
    }
    if (parsed.data.enabled && parsed.data.provider === 'searxng' && !parsed.data.baseUrl.trim()) {
      return businessError('启用 SearXNG 时必须填写服务地址', request)
    }
    const saved = await saveAiSearchConfig(parsed.data)
    return success({ config: saved }, request)
  })

  app.post('/app/ai/search-config/test', async (request) => {
    const authError = await requirePermission(request, 'settings:write')
    if (authError) return authError
    const parsed = testAiSearchConfigSchema.safeParse(request.body ?? {})
    if (!parsed.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const existing = await getAiSearchConfigRaw()
    const result = await testAiWebSearchConfig(parsed.data.query, {
      provider: parsed.data.provider,
      baseUrl: parsed.data.baseUrl || existing.baseUrl,
      apiKey: parsed.data.apiKey?.trim() || existing.apiKey,
      allowLocalAddress: parsed.data.allowLocalAddress,
      useSystemProxy: parsed.data.useSystemProxy,
      enabled: true,
    })
    return success(result, request)
  })

  // ── 诊断能力探测（不含 Base URL 与密钥）─────────────────────────────────
  app.get('/app/ai/capabilities', async (request) => {
    const authError = await requirePermission(request, 'ai:diagnose')
    if (authError) return authError
    const [models, searchConfig] = await Promise.all([
      listEnabledAiModelOptions(),
      getAiSearchConfigRaw(),
    ])
    const payload: AiCapabilitiesDto = {
      runtimeMode: loadServerConfig().runtimeMode,
      models,
      searchConfigured: isAiSearchConfigReady(searchConfig),
      searchProviderLabel: describeAiSearchProvider(searchConfig.provider),
      workshopOnlineSupported: true,
    }
    return success(payload, request)
  })

  // ── 本地离线规则诊断 ────────────────────────────────────────────────
  app.post('/app/ai/diagnose/local', async (request) => {
    const parsed = aiDiagnoseLocalRequestSchema.safeParse(request.body ?? {})
    if (!parsed.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const authorized = await authorizeInstance(request, parsed.data.instanceId, 'ai:diagnose')
    if (authorized.error || !authorized.context) {
      return authorized.error ?? businessError('无权限执行 AI 诊断', request)
    }
    const slot = acquireAiSlot(authorized.context.user.id, 'local')
    if (!slot.ok) {
      return businessError(slot.message, request, ErrorCode.AI_RATE_LIMITED)
    }
    try {
      const ctx = await collectAiDiagnosisContext(parsed.data.instanceId, parsed.data.contextOptions)
      if (!ctx) return businessError('实例不存在', request, ErrorCode.NOT_FOUND)
      const report = runLocalRulesDiagnosis(ctx, parsed.data.message)
      return success({ report }, request)
    }
    finally {
      slot.release()
    }
  })

  // ── 诊断会话 CRUD（严格按 userId + instanceId 隔离）─────────────────────
  app.get('/app/ai/sessions', async (request) => {
    const parsed = aiSessionsQuerySchema.safeParse(request.query ?? {})
    if (!parsed.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const authorized = await authorizeInstance(request, parsed.data.instanceId, 'ai:diagnose')
    if (authorized.error || !authorized.context) {
      return authorized.error ?? businessError('无权限访问诊断会话', request)
    }
    const sessions = await listAiChatSessions(authorized.context.user.id, parsed.data.instanceId)
    return success({ sessions }, request)
  })

  app.get('/app/ai/sessions/messages', async (request) => {
    const parsed = aiSessionMessagesQuerySchema.safeParse(request.query ?? {})
    if (!parsed.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const authorized = await authorizeInstance(request, parsed.data.instanceId, 'ai:diagnose')
    if (authorized.error || !authorized.context) {
      return authorized.error ?? businessError('无权限访问诊断会话', request)
    }
    const session = await getAiChatSessionRecord(parsed.data.sessionId)
    if (!session || session.userId !== authorized.context.user.id || session.instanceId !== parsed.data.instanceId) {
      return businessError('会话不存在或无权访问', request)
    }
    const messages = await listAiChatMessages(session.id)
    return success({ session, messages }, request)
  })

  app.post('/app/ai/sessions/delete', async (request) => {
    const parsed = aiDeleteSessionSchema.safeParse(request.body ?? {})
    if (!parsed.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const authorized = await authorizeInstance(request, parsed.data.instanceId, 'ai:diagnose')
    if (authorized.error || !authorized.context) {
      return authorized.error ?? businessError('无权限删除诊断会话', request)
    }
    const ok = await deleteAiChatSessionForUser(
      parsed.data.sessionId,
      authorized.context.user.id,
      parsed.data.instanceId,
    )
    if (!ok) return businessError('会话不存在或无权删除', request)
    return success({ isSuccess: true }, request)
  })

  // ── POST SSE 流式实时诊断对话（Token 走 Header，不暴露 URL query）────────
  app.post('/app/ai/chat/stream', async (request, reply) => {
    const parsed = aiChatStreamRequestSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return businessError(parsed.error.issues[0]?.message ?? '请求参数无效', request)
    }
    const authorized = await authorizeInstance(request, parsed.data.instanceId, 'ai:diagnose')
    if (authorized.error || !authorized.context) {
      return authorized.error ?? businessError('无权限执行 AI 诊断', request)
    }

    const userId = authorized.context.user.id
    const { instanceId, message, webSearch, thinking, explicitContext, contextOptions } = parsed.data
    const requestedProfileId = parsed.data.profileId || AI_LOCAL_PROFILE_ID

    let profile = null
    if (requestedProfileId !== AI_LOCAL_PROFILE_ID) {
      const found = await getAiModelProfileById(requestedProfileId)
      if (!found || !found.enabled) {
        return businessError('所选模型档案不存在或已停用，请切换为其他模型或本地离线诊断', request)
      }
      profile = found
    }

    const mode: 'local' | 'llm' = profile ? 'llm' : 'local'
    const slot = acquireAiSlot(userId, mode)
    if (!slot.ok) {
      return businessError(slot.message, request, ErrorCode.AI_RATE_LIMITED)
    }

    const abortController = new AbortController()
    const onClose = () => {
      if (!reply.raw.writableEnded) {
        abortController.abort()
      }
    }
    request.raw.once('close', onClose)

    let heartbeat: ReturnType<typeof setInterval> | null = null
    const startedAt = Date.now()

    try {
      const inst = await getGameInstanceById(instanceId)
      if (!inst) {
        return businessError('实例不存在', request, ErrorCode.NOT_FOUND)
      }

      let sessionId = parsed.data.sessionId
      let history = [] as Awaited<ReturnType<typeof listAiChatMessages>>
      if (sessionId) {
        const existingSession = await getAiChatSessionRecord(sessionId)
        if (!existingSession || existingSession.userId !== userId || existingSession.instanceId !== instanceId) {
          return businessError('诊断会话不存在或无权访问', request)
        }
        history = await listAiChatMessages(sessionId)
        await updateAiChatSessionMeta(sessionId, {
          mode,
          profileId: profile?.id ?? null,
        })
      }
      else {
        const created = await createAiChatSession({
          userId,
          instanceId,
          title: message.replace(/\s+/g, ' ').slice(0, 32),
          mode,
          profileId: profile?.id ?? null,
        })
        sessionId = created.id
      }

      const runtimeMode = loadServerConfig().runtimeMode
      const llmIntent = profile
        ? resolveLlmTurnIntent({ userMessage: message, explicitContext, history })
        : null
      // 自定义模型的普通对话不读取磁盘日志与端口探测，避免无关分析并降低首字延迟
      const ctx = !profile || llmIntent !== 'chat'
        ? await collectAiDiagnosisContext(instanceId, contextOptions)
        : null
      if ((!profile || llmIntent !== 'chat') && !ctx) {
        return businessError('实例不存在', request, ErrorCode.NOT_FOUND)
      }

      const userMessageRecord = await appendAiChatMessage({
        sessionId,
        role: 'user',
        content: message,
      })

      const searchConfig = webSearch ? await getAiSearchConfigRaw() : null

      reply.hijack()
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      })

      const writeEvent = (event: AiStreamEvent) => {
        if (reply.raw.destroyed || reply.raw.writableEnded) return
        try {
          reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`)
        }
        catch {
          abortController.abort()
        }
      }

      heartbeat = setInterval(() => {
        if (reply.raw.destroyed || reply.raw.writableEnded) return
        try {
          reply.raw.write(': heartbeat\n\n')
        }
        catch {
          abortController.abort()
        }
      }, 15_000)
      heartbeat.unref?.()

      const modelLabel = profile ? `${profile.name} (${profile.model})` : '本地离线规则诊断'
      writeEvent({
        type: 'meta',
        data: {
          sessionId,
          userMessageId: userMessageRecord.id,
          mode,
          modelLabel,
          webSearch: Boolean(profile && webSearch),
        },
      })

      try {
        const turnResult = await runAiChatTurn({
          ctx,
          history,
          userMessage: message,
          profile,
          searchConfig,
          webSearch: Boolean(profile && webSearch),
          thinking: Boolean(profile && thinking),
          explicitContext,
          intentOverride: llmIntent ?? undefined,
          runtimeMode,
          contextOptions,
          signal: abortController.signal,
          emit: writeEvent,
        })

        const durationMs = Date.now() - startedAt
        const assistantMessage = await appendAiChatMessage({
          sessionId,
          role: 'assistant',
          content: turnResult.content,
          meta: {
            mode,
            modelLabel,
            thinking: turnResult.thinking || undefined,
            tools: turnResult.tools.length > 0 ? turnResult.tools : undefined,
            citations: turnResult.citations.length > 0 ? turnResult.citations : undefined,
            report: turnResult.report,
            suggestions: turnResult.suggestions.length > 0 ? turnResult.suggestions : undefined,
            contextSummary: ctx && (!profile || llmIntent !== 'chat') ? ctx.summary : undefined,
            notices: turnResult.notices.length > 0 ? turnResult.notices : undefined,
            durationMs,
          },
        })
        writeEvent({
          type: 'done',
          data: {
            sessionId,
            messageId: assistantMessage.id,
            durationMs,
          },
        })
      }
      catch (error) {
        const errMessage = error instanceof Error ? error.message : 'AI 诊断执行失败'
        writeEvent({
          type: 'error',
          data: {
            message: errMessage,
            code: ErrorCode.AI_UPSTREAM_ERROR,
          },
        })
      }
      finally {
        if (!reply.raw.writableEnded) {
          reply.raw.end()
        }
      }
    }
    finally {
      if (heartbeat) clearInterval(heartbeat)
      request.raw.off('close', onClose)
      slot.release()
    }
  })
}
