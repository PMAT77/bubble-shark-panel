import type { FastifyInstance } from 'fastify'
import type { ApiErrorResponse, ApiSuccessResponse } from '../../../../shared/contracts/api'
import type {
  ModDownloadQueueDto,
  ModInstallJobDto,
  ModInstallPayload,
} from '../../../../shared/contracts/mod'
import {
  modBatchUpdatePayloadSchema,
  modDownloadQueueStartSchema,
  modInstallJobsQuerySchema,
  modInstallPayloadSchema,
  modInstanceParamsSchema,
  modWorkshopParamsSchema,
} from '../../../../shared/contracts/mod'
import { ErrorCode } from '../../../../shared/constants/error-code'
import { isWorldSeedModId } from '../../infra/game-adapter/dst/world-seed'
import { getInstanceModByWorkshopId } from '../../shared/db/index'
import { resolveLocalDstInstance } from '../../shared/dst/local-dst-instance'
import { businessError, success } from '../../shared/http/response'
import { getModAccessStatus } from './mod-access-service'
import { findBlacklistedWorkshopEntries, formatModBlacklistError } from './mod-blacklist-service'
import {
  cancelModDownloadQueue,
  enqueueModDownload,
  enqueueModDownloads,
  listModInstallJobs,
  pauseModDownloadQueue,
  resolveModDownloadQueueState,
  resolveModInstallJob,
  startModDownloadQueue,
} from './mod-download-service'
import {
  authorizeModInstance,
  enrichInstallJobDto,
  MOD_INSTANCE_MESSAGES,
  normalizeDependencyIds,
  normalizeWorkshopId,
} from './mod-view-helpers'

/** Mod 安装、批量更新、下载任务与队列控制路由 */
export function registerModDownloadRoutes(app: FastifyInstance) {
  app.post('/app/instances/:instanceId/mods/install', async (request): Promise<ApiSuccessResponse<ModInstallJobDto> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:install')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modInstanceParamsSchema.safeParse(request.params)
    const parsedBody = modInstallPayloadSchema.safeParse(request.body ?? {})
    if (!parsedParams.success || !parsedBody.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = parsedParams.data.instanceId
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) {
      return resolved.error
    }
    const body = parsedBody.data
    const workshopId = normalizeWorkshopId(body.workshopId)
    if (!workshopId) {
      return businessError('创意工坊 ID 不能为空', request)
    }
    // 面板内置的世界种子 Mod 占用了这个 ID：允许订阅会把它的文件与面板落位的内容互相覆盖
    if (isWorldSeedModId(workshopId)) {
      return businessError('该创意工坊 ID 为面板保留，请换一个 Mod', request)
    }
    const dependencyIds = normalizeDependencyIds(body.dependencyIds).filter(id => id !== workshopId)
    const blockedEntries = await findBlacklistedWorkshopEntries([workshopId, ...dependencyIds])
    if (blockedEntries.length > 0) {
      const first = blockedEntries[0]!
      const isDependencyBlocked = first.workshopId !== workshopId
      const message = isDependencyBlocked
        ? `安装中止：前置依赖${formatModBlacklistError(first)}`
        : formatModBlacklistError(first)
      return businessError(message, request, ErrorCode.MOD_BLACKLISTED, {
        blacklistedWorkshopIds: blockedEntries.map(item => item.workshopId),
        entries: blockedEntries.map(item => ({
          workshopId: item.workshopId,
          modName: item.modName,
          reason: item.reason,
        })),
      })
    }
    const job = await enqueueModDownload({
      instanceId,
      installPath: resolved.instance.installPath,
      payload: body,
      force: body.force === true,
    })
    return success(await enrichInstallJobDto(instanceId, job), request)
  })

  app.post('/app/instances/:instanceId/mods/batch-update', async (request): Promise<ApiSuccessResponse<ModInstallJobDto[]> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:install')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modInstanceParamsSchema.safeParse(request.params)
    const parsedBody = modBatchUpdatePayloadSchema.safeParse(request.body ?? {})
    if (!parsedParams.success || !parsedBody.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = parsedParams.data.instanceId
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) {
      return resolved.error
    }
    const workshopIds = [...new Set(parsedBody.data.workshopIds.map(id => id.trim()).filter(Boolean))]
    const blockedEntries = await findBlacklistedWorkshopEntries(workshopIds)
    if (blockedEntries.length > 0) {
      return businessError(
        `批量更新中止：${formatModBlacklistError(blockedEntries[0]!)}`,
        request,
        ErrorCode.MOD_BLACKLISTED,
        {
          blacklistedWorkshopIds: blockedEntries.map(item => item.workshopId),
        },
      )
    }
    const payloads: ModInstallPayload[] = []
    const notFoundJobs: ModInstallJobDto[] = []
    for (const workshopId of workshopIds) {
      const mod = await getInstanceModByWorkshopId(instanceId, workshopId)
      if (!mod) {
        notFoundJobs.push({
          instanceId,
          workshopId,
          status: 'not_found',
          phase: null,
          error: 'Mod 不存在',
          startedAt: null,
          finishedAt: null,
        })
        continue
      }
      payloads.push({
        workshopId,
        name: mod.name,
        previewImage: mod.previewImage ?? undefined,
      })
    }
    // 一次把整批交给队列：逐个入队会让每个 Mod 各成一批，等于多跑几次 SteamCMD
    const startedJobs = payloads.length > 0
      ? await enqueueModDownloads({
          instanceId,
          installPath: resolved.instance.installPath,
          payloads,
          force: true,
        })
      : []
    const jobByWorkshopId = new Map(
      [...startedJobs, ...notFoundJobs].map(job => [job.workshopId, job]),
    )
    const jobs = workshopIds
      .map(workshopId => jobByWorkshopId.get(workshopId))
      .filter((job): job is ModInstallJobDto => Boolean(job))
    return success(jobs, request)
  })

  app.get('/app/instances/:instanceId/mods/install-jobs/:workshopId', async (request): Promise<ApiSuccessResponse<ModInstallJobDto> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:read')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modWorkshopParamsSchema.safeParse(request.params)
    if (!parsedParams.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = parsedParams.data.instanceId
    const workshopId = parsedParams.data.workshopId
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) {
      return resolved.error
    }
    if (!workshopId) {
      return businessError('创意工坊 ID 不能为空', request)
    }
    const job = await resolveModInstallJob(instanceId, workshopId)
    return success(await enrichInstallJobDto(instanceId, job), request)
  })

  app.get('/app/instances/:instanceId/mods/install-jobs', async (request): Promise<ApiSuccessResponse<ModInstallJobDto[]> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:read')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modInstanceParamsSchema.safeParse(request.params)
    const parsedQuery = modInstallJobsQuerySchema.safeParse(request.query)
    if (!parsedParams.success || !parsedQuery.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = parsedParams.data.instanceId
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) {
      return resolved.error
    }
    const rawIds = parsedQuery.data.workshopIds
    const workshopIds = Array.isArray(rawIds)
      ? rawIds.flatMap(id => normalizeDependencyIds([id]))
      : (typeof rawIds === 'string' && rawIds.trim()
          ? normalizeDependencyIds(rawIds.split(','))
          : undefined)
    const jobs = listModInstallJobs(instanceId, workshopIds)
    return success(jobs, request)
  })

  app.get('/app/instances/:instanceId/mods/download-queue', async (request): Promise<ApiSuccessResponse<ModDownloadQueueDto> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:read')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modInstanceParamsSchema.safeParse(request.params)
    if (!parsedParams.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = parsedParams.data.instanceId
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) {
      return resolved.error
    }
    const queue = await resolveModDownloadQueueState({
      instanceId,
      installPath: resolved.instance.installPath,
    })
    return success(queue, request)
  })

  app.get('/app/instances/:instanceId/mods/access-status', async (request) => {
    const authorized = await authorizeModInstance(request, 'mod:read')
    if (authorized.error) return authorized.error
    const parsed = modInstanceParamsSchema.safeParse(request.params)
    if (!parsed.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const resolved = await resolveLocalDstInstance(parsed.data.instanceId, request, { ensureClusterDirectory: false })
    if (!resolved.ok) return resolved.error
    return success(getModAccessStatus(parsed.data.instanceId), request)
  })

  app.post('/app/instances/:instanceId/mods/download-queue/start', async (request): Promise<ApiSuccessResponse<ModDownloadQueueDto> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:install')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modInstanceParamsSchema.safeParse(request.params)
    if (!parsedParams.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const parsedBody = modDownloadQueueStartSchema.safeParse(request.body ?? {})
    if (!parsedBody.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const instanceId = parsedParams.data.instanceId
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) {
      return resolved.error
    }
    const queue = await startModDownloadQueue({
      instanceId,
      installPath: resolved.instance.installPath,
      retryFailed: parsedBody.data.retryFailed,
    })
    return success(queue, request)
  })

  app.post('/app/instances/:instanceId/mods/download-queue/pause', async (request): Promise<ApiSuccessResponse<ModDownloadQueueDto> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:install')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modInstanceParamsSchema.safeParse(request.params)
    if (!parsedParams.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = parsedParams.data.instanceId
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) {
      return resolved.error
    }
    const paused = pauseModDownloadQueue(instanceId)
    if (paused) {
      return success(paused, request)
    }
    return success(await resolveModDownloadQueueState({
      instanceId,
      installPath: resolved.instance.installPath,
    }), request)
  })

  app.post('/app/instances/:instanceId/mods/download-queue/cancel', async (request): Promise<ApiSuccessResponse<ModDownloadQueueDto> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:install')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modInstanceParamsSchema.safeParse(request.params)
    if (!parsedParams.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = parsedParams.data.instanceId
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) {
      return resolved.error
    }
    const cancelled = await cancelModDownloadQueue(instanceId)
    if (cancelled) {
      return success(cancelled, request)
    }
    return success(await resolveModDownloadQueueState({
      instanceId,
      installPath: resolved.instance.installPath,
    }), request)
  })
}
