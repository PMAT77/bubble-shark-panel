import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import type { ApiErrorResponse, ApiSuccessResponse } from '../../../../shared/contracts/api'
import type {
  ConsoleExecuteResponseDto,
  ConsoleExecuteWorldResultDto,
  ConsoleLogHistoryDto,
  InstanceConnectInfoDto,
  InstanceConsoleLogsPayload,
  InstanceConsoleLogFilter,
  InstanceConsoleStreamTicketDto,
} from '../../../../shared/contracts/console'
import {
  consoleCommandBodySchema,
  consoleExecuteBodySchema,
  consoleInstanceQuerySchema,
  consoleLogsQuerySchema,
  consoleStreamQuerySchema,
  consoleStreamTicketRequestSchema,
} from '../../../../shared/contracts/console'
import {
  buildWrappedLuaCommand,
  formatCommandSuccessMessage,
  isInternalConsoleProtocolLine,
  parseCommandReceiptLine,
  shouldBypassCommandWrapper,
  translateDstLuaError,
} from './command-executor'
import type { ConsoleLogLine } from '../../shared/instance-runtime/console-log-store'
import type { DbGameInstance } from '../../shared/db/index'
import { getGameInstanceById } from '../../shared/db/index'
import { DST_APP_ID } from '../../infra/game-adapter/dst/constants'
import { buildDstConnectInfo } from '../../infra/game-adapter/dst/direct-connect'
import { resolveInstanceInstallPath } from '../../infra/game-adapter/dst/cluster-service'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { getActiveConsoleLogFile } from '../../shared/instance-runtime/console-log-file'
import {
  ensureContainerRuntimeReady,
  isInstanceContainerRunning,
  sendInstanceContainerCommand,
} from '../instance/container-lifecycle'
import { ErrorCode } from '../../../../shared/constants/error-code'
import { sendFileDownload } from '../../shared/http/file-download'
import { businessError, success } from '../../shared/http/response'
import { httpStatusForAuthError } from '../../shared/http/v1-response'
import { authorizeInstance } from '../system/auth'
import { consoleStreamTicketStore } from './stream-ticket'
import { createConsoleStreamSession } from './stream-session'
import { queryInstanceWorldRuntime } from '../../shared/instance/world-query-plan'

const LOCAL_NODE_ID = 'local-node'

type ResolveLocalInstanceResult =
  | { ok: false; error: ApiErrorResponse }
  | { ok: true; instance: DbGameInstance }

async function resolveLocalInstance(
  instanceId: string,
  request: FastifyRequest,
): Promise<ResolveLocalInstanceResult> {
  if (!instanceId) {
    return { ok: false, error: businessError('实例 ID 不能为空', request) }
  }
  const instance = await getGameInstanceById(instanceId)
  if (!instance) {
    return { ok: false, error: businessError('实例不存在', request, ErrorCode.NOT_FOUND) }
  }
  if (instance.nodeId !== LOCAL_NODE_ID) {
    return { ok: false, error: businessError('当前仅支持本地节点实例控制台', request) }
  }
  return { ok: true, instance }
}

function filterConsoleLines(lines: ConsoleLogLine[], filter: InstanceConsoleLogFilter): ConsoleLogLine[] {
  const visible = lines.filter(line => !isInternalConsoleProtocolLine(line.text))
  if (filter === 'all') {
    return visible
  }
  if (filter === 'game') {
    return visible.filter(line => line.stream === 'stdout' || line.stream === 'stderr')
  }
  return visible.filter(line => line.stream === 'system')
}

interface ExecuteTargetWorld {
  worldId: string
  worldName: string
  shard: 'master' | 'caves' | null
}

function defaultWorldName(worldId: string): string {
  if (worldId === 'master') return '地上'
  if (worldId === 'caves') return '洞穴'
  return worldId
}

function toLegacyShard(worldId: string): 'master' | 'caves' | null {
  if (worldId === 'master' || worldId === 'caves') return worldId
  return null
}

async function executeCommandOnWorld(
  instanceId: string,
  command: string,
  target: ExecuteTargetWorld,
  wrapped: boolean,
  timeoutMs: number,
): Promise<ConsoleExecuteWorldResultDto> {
  const startedAt = Date.now()
  instanceConsoleLogStore.appendSystem(instanceId, `> ${command}`, target.shard, target.worldId)

  if (!wrapped) {
    const sent = await sendInstanceContainerCommand(instanceId, command, target.worldId, { silent: true })
    const durationMs = Math.max(0, Date.now() - startedAt)
    if (!sent.ok) {
      return {
        worldId: target.worldId,
        worldName: target.worldName,
        status: 'error',
        output: '',
        rawError: sent.message ?? '命令发送失败',
        friendlyMessage: sent.message ?? '命令发送失败',
        durationMs,
      }
    }
    return {
      worldId: target.worldId,
      worldName: target.worldName,
      status: 'sent',
      output: '',
      rawError: null,
      friendlyMessage: '命令已发送（该命令会触发世界重载或停服，请留意世界状态）',
      durationMs,
    }
  }

  const token = randomUUID()
  return await new Promise<ConsoleExecuteWorldResultDto>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = instanceConsoleLogStore.subscribe(instanceId, (line) => {
      if (settled || line.stream !== 'stdout') return
      if ((line.worldId ?? line.shard) !== target.worldId) return
      const receipt = parseCommandReceiptLine(line.text, token)
      if (!receipt) return
      settled = true
      if (timer) clearTimeout(timer)
      unsubscribe()
      const durationMs = Math.max(0, Date.now() - startedAt)
      if (receipt.status === 'ok') {
        resolve({
          worldId: target.worldId,
          worldName: target.worldName,
          status: 'ok',
          output: receipt.payload,
          rawError: null,
          friendlyMessage: formatCommandSuccessMessage(receipt.payload),
          durationMs,
        })
      }
      else {
        resolve({
          worldId: target.worldId,
          worldName: target.worldName,
          status: 'error',
          output: '',
          rawError: receipt.payload,
          friendlyMessage: translateDstLuaError(receipt.payload),
          durationMs,
        })
      }
    })

    timer = setTimeout(() => {
      if (settled) return
      settled = true
      unsubscribe()
      resolve({
        worldId: target.worldId,
        worldName: target.worldName,
        status: 'timeout',
        output: '',
        rawError: null,
        friendlyMessage: '命令已发送，暂未收到游戏回执（可能耗时较长或无输出）',
        durationMs: Math.max(0, Date.now() - startedAt),
      })
    }, timeoutMs)

    const wrappedLua = buildWrappedLuaCommand(command, token)
    void sendInstanceContainerCommand(instanceId, wrappedLua, target.worldId, { silent: true })
      .then((sent) => {
        if (settled || sent.ok) return
        settled = true
        if (timer) clearTimeout(timer)
        unsubscribe()
        resolve({
          worldId: target.worldId,
          worldName: target.worldName,
          status: 'error',
          output: '',
          rawError: sent.message ?? '命令发送失败',
          friendlyMessage: sent.message ?? '命令发送失败',
          durationMs: Math.max(0, Date.now() - startedAt),
        })
      })
      .catch((error: unknown) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        unsubscribe()
        const msg = error instanceof Error ? error.message : '命令发送失败'
        resolve({
          worldId: target.worldId,
          worldName: target.worldName,
          status: 'error',
          output: '',
          rawError: msg,
          friendlyMessage: msg,
          durationMs: Math.max(0, Date.now() - startedAt),
        })
      })
  })
}

import { registerMaintenanceAnnounceRoutes } from './maintenance-routes'
import { registerWorldStateRoutes } from './world-state-routes'

/**
 * console 模块：游戏实例运行时控制台（日志流 + 命令下发）。
 * 与「主机监控台」`/console/monitor` 区分，API 统一挂在 `/app/instance/console/*`。
 */
export function registerConsoleModule(app: FastifyInstance) {
  app.get('/app/instance/connect-info', async (request): Promise<ApiSuccessResponse<InstanceConnectInfoDto> | ApiErrorResponse> => {
    const query = consoleInstanceQuerySchema.safeParse(request.query)
    if (!query.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = query.data.instanceId
    const authorized = await authorizeInstance(request, instanceId, 'instance.console:read')
    if (authorized.error) {
      return authorized.error
    }
    const resolved = await resolveLocalInstance(instanceId, request)
    if (!resolved.ok) {
      return resolved.error
    }
    const instance = resolved.instance
    if (instance.gameCode.trim() !== DST_APP_ID) {
      return businessError('当前仅支持饥荒（343050）连接信息', request)
    }
    const installPath = resolveInstanceInstallPath(instance)
    try {
      const consoleWorlds = await queryInstanceWorldRuntime({ ...instance, installPath })
      const masterRunning = consoleWorlds.find(world => world.role === 'master')?.state === 'running'
      const caves = consoleWorlds.find(world => world.id === 'caves')
      const cavesConfigured = !!caves?.configured && caves.enabled
      const cavesRunning = caves?.state === 'running'
      const info = await buildDstConnectInfo(installPath, {
        gamePort: instance.gamePort,
        running: masterRunning,
      })
      return success({
        ...info,
        consoleWorlds,
        consoleShards: {
          masterRunning,
          cavesConfigured,
          cavesRunning,
        },
      }, request)
    }
    catch (error) { return businessError(error instanceof Error ? error.message : '读取连接信息失败', request) }
  })

  app.get('/app/instance/console/logs', async (request): Promise<ApiSuccessResponse<InstanceConsoleLogsPayload> | ApiErrorResponse> => {
    const query = consoleLogsQuerySchema.safeParse(request.query)
    if (!query.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = query.data.instanceId
    const authorized = await authorizeInstance(request, instanceId, 'instance.console:read')
    if (authorized.error) {
      return authorized.error
    }
    const resolved = await resolveLocalInstance(instanceId, request)
    if (!resolved.ok) {
      return resolved.error
    }
    const running = await isInstanceContainerRunning(instanceId)
    const lines = filterConsoleLines(
      instanceConsoleLogStore.listLogs(instanceId, query.data.afterId),
      query.data.stream,
    )
    return success({
      lines,
      running,
    }, request)
  })

  app.get('/app/instance/console/logs/history', async (request): Promise<ApiSuccessResponse<ConsoleLogHistoryDto> | ApiErrorResponse> => {
    const query = consoleInstanceQuerySchema.safeParse(request.query ?? {})
    if (!query.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const authorized = await authorizeInstance(request, query.data.instanceId, 'instance.console:read')
    if (authorized.error) {
      return authorized.error
    }
    const resolved = await resolveLocalInstance(query.data.instanceId, request)
    if (!resolved.ok) {
      return resolved.error
    }
    const content = getActiveConsoleLogFile()?.readTail(resolved.instance.id) ?? null
    return success({
      instanceId: resolved.instance.id,
      available: content !== null,
      content: content ?? '',
    }, request)
  })

  app.get('/app/instance/console/logs/download', async (request, reply): Promise<void | FastifyReply> => {
    const query = consoleInstanceQuerySchema.safeParse(request.query ?? {})
    if (!query.success) {
      reply.status(400).send(businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS))
      return
    }
    const authorized = await authorizeInstance(request, query.data.instanceId, 'instance.console:read')
    if (authorized.error) {
      reply.status(httpStatusForAuthError(authorized.error)).send(authorized.error)
      return
    }
    const resolved = await resolveLocalInstance(query.data.instanceId, request)
    if (!resolved.ok) {
      reply.status(400).send(resolved.error)
      return
    }
    const filePath = getActiveConsoleLogFile()?.resolveFilePath(resolved.instance.id)
    if (!filePath || !fs.existsSync(filePath)) {
      reply.status(404).send(businessError('还没有可下载的日志，实例启动过一次后才会生成', request))
      return
    }
    return sendFileDownload(reply, {
      filePath,
      contentType: 'text/plain; charset=utf-8',
      fileName: `${resolved.instance.id}-console.log`,
    })
  })

  app.post('/app/instance/console/logs/clear', async (request): Promise<ApiSuccessResponse<{ isSuccess: boolean }> | ApiErrorResponse> => {
    const body = consoleInstanceQuerySchema.safeParse(request.body)
    if (!body.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = body.data.instanceId
    const authorized = await authorizeInstance(request, instanceId, 'console:clear')
    if (authorized.error) {
      return authorized.error
    }
    const resolved = await resolveLocalInstance(instanceId, request)
    if (!resolved.ok) {
      return resolved.error
    }
    instanceConsoleLogStore.clearLogs(instanceId)
    return success({ isSuccess: true }, request)
  })

  app.post('/app/instance/console/command', async (request): Promise<ApiSuccessResponse<{ isSuccess: boolean }> | ApiErrorResponse> => {
    const body = consoleCommandBodySchema.safeParse(request.body)
    if (!body.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const { instanceId, command, shard, worldId } = body.data
    const authorized = await authorizeInstance(request, instanceId, 'console:command')
    if (authorized.error) {
      return authorized.error
    }
    const resolved = await resolveLocalInstance(instanceId, request)
    if (!resolved.ok) {
      return resolved.error
    }
    if (resolved.instance.status !== 'running') {
      return businessError('实例未运行，无法发送控制台命令', request)
    }
    const runtimeReady = await ensureContainerRuntimeReady()
    if (!runtimeReady.ok) {
      return businessError(runtimeReady.message ?? '容器运行时未就绪', request)
    }
    const result = await sendInstanceContainerCommand(instanceId, command, worldId ?? shard)
    if (!result.ok) {
      return businessError(result.message ?? '命令发送失败', request)
    }
    return success({ isSuccess: true }, request)
  })

  app.post('/app/instance/console/execute', async (request): Promise<ApiSuccessResponse<ConsoleExecuteResponseDto> | ApiErrorResponse> => {
    const body = consoleExecuteBodySchema.safeParse(request.body)
    if (!body.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const { instanceId, command, shard, worldId, worldIds, targetAllRunning, timeoutMs } = body.data
    const authorized = await authorizeInstance(request, instanceId, 'console:command')
    if (authorized.error) {
      return authorized.error
    }
    const resolved = await resolveLocalInstance(instanceId, request)
    if (!resolved.ok) {
      return resolved.error
    }
    if (resolved.instance.status !== 'running') {
      return businessError('实例未运行，无法发送控制台命令', request)
    }
    const runtimeReady = await ensureContainerRuntimeReady()
    if (!runtimeReady.ok) {
      return businessError(runtimeReady.message ?? '容器运行时未就绪', request)
    }

    const installPath = resolveInstanceInstallPath(resolved.instance)
    const consoleWorlds = await queryInstanceWorldRuntime({ ...resolved.instance, installPath }).catch(() => [])
    const worldById = new Map(consoleWorlds.map(world => [world.id, world]))

    let targets: ExecuteTargetWorld[] = []
    if (targetAllRunning) {
      targets = consoleWorlds
        .filter(world => world.enabled && world.state === 'running')
        .map(world => ({
          worldId: world.id,
          worldName: world.displayName || defaultWorldName(world.id),
          shard: toLegacyShard(world.id),
        }))
      if (targets.length === 0) {
        return businessError('当前没有运行中的世界，无法发送命令', request)
      }
    }
    else if (worldIds && worldIds.length > 0) {
      const seen = new Set<string>()
      for (const id of worldIds) {
        if (seen.has(id)) continue
        seen.add(id)
        const meta = worldById.get(id)
        targets.push({
          worldId: id,
          worldName: meta?.displayName || defaultWorldName(id),
          shard: toLegacyShard(id),
        })
      }
    }
    else {
      const singleId = worldId ?? shard ?? 'master'
      const meta = worldById.get(singleId)
      targets = [{
        worldId: singleId,
        worldName: meta?.displayName || defaultWorldName(singleId),
        shard: toLegacyShard(singleId),
      }]
    }

    const wrapped = !shouldBypassCommandWrapper(command)
    const results = await Promise.all(
      targets.map(target => executeCommandOnWorld(instanceId, command, target, wrapped, timeoutMs)),
    )
    return success({ command, wrapped, results }, request)
  })

  app.post('/app/instance/console/stream-ticket', async (request): Promise<ApiSuccessResponse<InstanceConsoleStreamTicketDto> | ApiErrorResponse> => {
    const body = consoleStreamTicketRequestSchema.safeParse(request.body)
    if (!body.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = body.data.instanceId
    /**
     * 鉴权在这一步完成：签出去的票据只绑定 instanceId，`/stream` 那边不再校验权限
     * （票据是一次性的、60 秒过期）。所以这里是唯一的关口。
     */
    const auth = await authorizeInstance(request, instanceId, 'instance.console:read')
    if (auth.error || !auth.context) {
      return auth.error ?? businessError('Unable to issue console stream authorization', request)
    }
    const resolved = await resolveLocalInstance(instanceId, request)
    if (!resolved.ok) {
      return resolved.error
    }
    const issued = consoleStreamTicketStore.issue({
      instanceId,
      userId: auth.context.user.id,
    })
    return success({
      ticket: issued.ticket,
      expiresAt: new Date(issued.expiresAt).toISOString(),
    }, request)
  })

  app.get('/app/instance/console/stream', async (request, reply) => {
    const query = consoleStreamQuerySchema.safeParse(request.query)
    if (!query.success) {
      reply.status(401).send(businessError('控制台日志流授权已过期或无效', request, ErrorCode.UNAUTHORIZED))
      return
    }
    const { instanceId, streamTicket } = query.data
    const ticketRecord = consoleStreamTicketStore.consume(streamTicket, instanceId)
    if (!ticketRecord) {
      reply.status(401).send(businessError('控制台日志流授权已过期或无效', request, ErrorCode.UNAUTHORIZED))
      return
    }

    /**
     * 同一账号的并发流上限。
     *
     * 票据是一次性的，但账号可以反复签票——所以票据制不构成任何并发上限。
     * 没有这道闸门时，一个已登录的游客就能挂着一串 SSE 长连接，每条都在服务端留一个
     * 订阅回调与一个 15 秒心跳。上限的取值与理由见 `stream-ticket.ts`。
     */
    const streamOwner = consoleStreamTicketStore.openStream(ticketRecord.userId)
    if (!streamOwner) {
      reply.status(429).send(businessError(
        `同时打开的日志流过多（上限 ${consoleStreamTicketStore.maxStreamsPerUser} 条），请关闭其它控制台页面后重试`,
        request,
      ))
      return
    }

    const session = createConsoleStreamSession(reply.raw, () => consoleStreamTicketStore.closeStream(streamOwner))
    request.raw.once('aborted', session.close)
    session.onCleanup(() => request.raw.off('aborted', session.close))
    if (request.raw.aborted || session.closed) {
      session.close()
      return
    }
    try {
      const resolved = await resolveLocalInstance(instanceId, request)
      if (session.closed) return
      if (!resolved.ok) {
        session.dispose()
        reply.status(400).send(resolved.error)
        return
      }
      const running = await isInstanceContainerRunning(instanceId)
      if (session.closed) return
      reply.hijack()
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      })
      const write = (event: string, data: unknown) => session.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
      write('ready', { instanceId, running })
      for (const line of instanceConsoleLogStore.listLogs(instanceId)) {
        if (isInternalConsoleProtocolLine(line.text)) continue
        if (!write('log', line)) break
      }
      if (session.closed) return
      session.onCleanup(instanceConsoleLogStore.subscribe(instanceId, (line) => {
        if (isInternalConsoleProtocolLine(line.text)) return
        write('log', line)
      }))
      const heartbeat = setInterval(() => { session.write(': heartbeat\n\n') }, 15000)
      session.onCleanup(() => clearInterval(heartbeat))
    }
    catch (error) {
      session.dispose()
      if (reply.raw.headersSent) reply.raw.destroy()
      throw error
    }
  })

  registerMaintenanceAnnounceRoutes(app)
  registerWorldStateRoutes(app)
}
