import fs from 'node:fs'
import { ErrorCode } from '../../../../shared/constants/error-code'
import type { FastifyInstance } from 'fastify'
import type { ApiErrorResponse, ApiSuccessResponse } from '../../../../shared/contracts/api'
import type {
  ModConfigDto,
  ModConfigSaveResult,
  ModDeleteResult,
  ModListDto,
  ModMutationResult,
  ModReorderResult,
  ModUpdateCheckResult,
  SteamModDetailDto,
  SteamModListQueryResult,
} from '../../../../shared/contracts/mod'
import {
  modConfigPayloadSchema,
  modInstanceParamsSchema,
  modItemParamsSchema,
  modListQuerySchema,
  modReorderPayloadSchema,
  modUpdateCheckPayloadSchema,
  modUpdatePayloadSchema,
  modWorkshopParamsSchema,
  steamModDetailQuerySchema,
  steamModListQuerySchema,
} from '../../../../shared/contracts/mod'
import {
  modAutoUpdateRunRequestSchema,
  modAutoUpdateUpdateRequestSchema,
} from '../../../../shared/contracts/mod-auto-update'
import { modVersionRollbackRequestSchema } from '../../../../shared/contracts/mod-version'
import { resolveInstanceInstallPath } from '../../infra/game-adapter/dst/cluster-service'
import { DST_APP_ID } from '../../infra/game-adapter/dst/constants'
import { readModDependencyMap, writeModDependencyMap } from '../../infra/game-adapter/dst/mod-service'
import {
  fetchDstSteamWorkshopMods,
  fetchWorkshopFileDetail,
  scheduleWarmSteamWorkshopModCache,
} from '../../infra/game-adapter/dst/steam-workshop'
import { removeDstLegacyModLinks } from '../../infra/game-adapter/dst/ugc-mod-install'
import {
  deleteInstanceModByWorkshopId,
  getInstanceModByWorkshopId,
  listGameInstances,
  listInstanceMods,
  updateInstanceModByWorkshopId,
} from '../../shared/db/index'
import { LOCAL_NODE_ID, resolveLocalDstInstance } from '../../shared/dst/local-dst-instance'
import { businessError, success } from '../../shared/http/response'
import {
  InstanceContentBusyError,
  needsInstanceContentRecovery,
  withInstanceContentActivity,
} from '../../shared/instance-content/operation'
import { registerModBlacklistRoutes } from './mod-blacklist-routes'
import { formatModBlacklistError, getBlacklistedWorkshopEntry, getBlacklistLookupMapSafe } from './mod-blacklist-service'
import { readModConfig } from './mod-config-read-service'
import { registerModDownloadRoutes } from './mod-download-routes'
import { isModDownloadAutoStartEnabled, startModDownloadQueue } from './mod-download-service'
import { syncInstanceModFilesFromDb } from './mod-file-sync-service'
import { registerModIdentityRoutes } from './mod-identity-routes'
import { registerModImportRoutes } from './mod-import-routes'
import { reconcileInstanceModReadiness } from './mod-readiness-service'
import { checkInstanceModUpdates, scheduleModUpdateChecks, stopModUpdateChecks } from './mod-update-service'
import {
  resolveModAutoUpdateConfig,
  resolveModAutoUpdateState,
  runInstanceModAutoUpdate,
  saveModAutoUpdateConfig,
  startModAutoUpdateScheduler,
  stopModAutoUpdateScheduler,
} from './mod-auto-update-service'
import { listModVersionHistory, rollbackModToVersion } from './mod-version-service'
import {
  authorizeModInstance,
  buildLightweightModDto,
  buildModListPayload,
  buildSubscribedModStatusMap,
  collectPendingWorkshopIds,
  getRuntimeRiskTip,
  logModReadinessResult,
  MOD_INSTANCE_MESSAGES,
  normalizeDependencyIds,
  normalizeLoadOrder,
  normalizeModContentLocale,
  normalizePositiveNumber,
  normalizeSteamSort,
  normalizeSteamWorkshopError,
  normalizeTrendDays,
  parseModListEnrich,
} from './mod-view-helpers'

/**
 * mod 模块注册入口
 * 负责创意工坊安装、启停与排序，并维护 modoverrides.lua。
 */
export function registerModModule(app: FastifyInstance) {
  registerModBlacklistRoutes(app)
  registerModImportRoutes(app, buildLightweightModDto)
  registerModDownloadRoutes(app)
  registerModIdentityRoutes(app)

  app.addHook('onReady', async () => {
    scheduleWarmSteamWorkshopModCache()
    scheduleModUpdateChecks(app)
    startModAutoUpdateScheduler(app)
    const instances = await listGameInstances({ nodeId: LOCAL_NODE_ID })
    for (const instance of instances) {
      if (instance.gameCode !== DST_APP_ID || needsInstanceContentRecovery(instance.id)) {
        continue
      }
      const installPath = resolveInstanceInstallPath(instance)
      if (!fs.existsSync(installPath)) {
        continue
      }
      const readiness = await reconcileInstanceModReadiness({
        instanceId: instance.id,
        installPath,
      })
      logModReadinessResult(app, instance.id, readiness)
      if (isModDownloadAutoStartEnabled()) {
        await startModDownloadQueue({
          instanceId: instance.id,
          installPath,
        })
      }
      void reconcileInstanceModReadiness({
        instanceId: instance.id,
        installPath,
        relocate: true,
      })
        .then(result => logModReadinessResult(app, instance.id, result))
        .catch((error) => {
          app.log.warn({ instanceId: instance.id, err: error }, 'Mod 状态校准时发生异常')
        })
    }
  })

  app.addHook('onClose', async () => {
    stopModUpdateChecks()
    stopModAutoUpdateScheduler()
  })

  app.get('/app/instances/:instanceId/mods/auto-update', async (request) => {
    const authorized = await authorizeModInstance(request, 'mod:read')
    if (authorized.error) return authorized.error
    const parsedParams = modInstanceParamsSchema.safeParse(request.params)
    if (!parsedParams.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const resolved = await resolveLocalDstInstance(parsedParams.data.instanceId, request, {
      ensureClusterDirectory: false,
      messages: MOD_INSTANCE_MESSAGES,
    })
    if (!resolved.ok) return resolved.error
    return success({
      instanceId: resolved.instance.id,
      config: resolveModAutoUpdateConfig(resolved.instance),
      state: resolveModAutoUpdateState(resolved.instance),
    }, request)
  })

  app.put('/app/instances/:instanceId/mods/auto-update', async (request) => {
    const authorized = await authorizeModInstance(request, 'mod:install')
    if (authorized.error) return authorized.error
    const parsedParams = modInstanceParamsSchema.safeParse(request.params)
    const parsedBody = modAutoUpdateUpdateRequestSchema.safeParse(request.body ?? {})
    if (!parsedParams.success || !parsedBody.success) {
      return businessError('模组自动更新配置参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const resolved = await resolveLocalDstInstance(parsedParams.data.instanceId, request, {
      ensureClusterDirectory: false,
      messages: MOD_INSTANCE_MESSAGES,
    })
    if (!resolved.ok) return resolved.error
    const saved = await saveModAutoUpdateConfig(resolved.instance.id, parsedBody.data)
    if (!saved) return businessError('实例不存在', request, ErrorCode.NOT_FOUND)
    return success({
      instanceId: resolved.instance.id,
      config: saved.config,
      state: saved.state,
    }, request)
  })

  app.post('/app/instances/:instanceId/mods/auto-update/run', async (request) => {
    const authorized = await authorizeModInstance(request, 'mod:install')
    if (authorized.error) return authorized.error
    const parsedParams = modInstanceParamsSchema.safeParse(request.params)
    const parsedBody = modAutoUpdateRunRequestSchema.safeParse(request.body ?? {})
    if (!parsedParams.success || !parsedBody.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const resolved = await resolveLocalDstInstance(parsedParams.data.instanceId, request, {
      ensureClusterDirectory: false,
      messages: MOD_INSTANCE_MESSAGES,
    })
    if (!resolved.ok) return resolved.error
    const result = await runInstanceModAutoUpdate(app, resolved.instance.id, {
      trigger: 'manual',
      forceCheck: parsedBody.data.forceCheck ?? true,
      restartWhenEmpty: parsedBody.data.restartWhenEmpty,
    })
    return success({
      instanceId: resolved.instance.id,
      outcome: result.outcome,
      message: result.message,
      updatedWorkshopIds: result.updatedWorkshopIds,
      skippedPinnedIds: result.skippedPinnedIds,
      state: result.state,
    }, request)
  })

  app.get('/app/instances/:instanceId/mods', async (request): Promise<ApiSuccessResponse<ModListDto> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:read')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modInstanceParamsSchema.safeParse(request.params)
    const parsedQuery = modListQuerySchema.safeParse(request.query)
    if (!parsedParams.success || !parsedQuery.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = parsedParams.data.instanceId
    const readList = async (allowCalibration: boolean) => {
      const resolved = await resolveLocalDstInstance(instanceId, request, {
        ensureClusterDirectory: allowCalibration,
        messages: MOD_INSTANCE_MESSAGES,
      })
      if (!resolved.ok) return resolved.error
      if (allowCalibration) {
        const readiness = await reconcileInstanceModReadiness({ instanceId, installPath: resolved.instance.installPath })
        logModReadinessResult(app, instanceId, readiness)
      }
      const enrich = allowCalibration ? parseModListEnrich(parsedQuery.data.enrich) : undefined
      return success(await buildModListPayload(instanceId, enrich), request)
    }
    try {
      return await withInstanceContentActivity(instanceId, () => readList(true)).catch((error: unknown) => {
        if (!(error instanceof InstanceContentBusyError)) throw error
        return readList(false)
      })
    }
    catch (error) {
      const message = error instanceof Error ? error.message : '读取 Mod 列表失败'
      return businessError(message, request)
    }
  })

  app.get('/app/instances/:instanceId/mods/steam', async (request): Promise<ApiSuccessResponse<SteamModListQueryResult> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:read')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modInstanceParamsSchema.safeParse(request.params)
    const parsedQuery = steamModListQuerySchema.safeParse(request.query)
    if (!parsedParams.success || !parsedQuery.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = parsedParams.data.instanceId
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) {
      return resolved.error
    }
    try {
      const installedMods = await listInstanceMods(instanceId)
      const subscribedModStatusByWorkshopId = buildSubscribedModStatusMap(installedMods)
      const pendingWorkshopIds = collectPendingWorkshopIds(instanceId, installedMods)
      const payload = await fetchDstSteamWorkshopMods({
        keyword: parsedQuery.data.keyword ?? '',
        page: normalizePositiveNumber(parsedQuery.data.page, 1),
        pageSize: normalizePositiveNumber(parsedQuery.data.pageSize, 20),
        sort: normalizeSteamSort(parsedQuery.data.sort),
        trendDays: normalizeTrendDays(parsedQuery.data.trendDays),
        subscribedModStatusByWorkshopId,
        pendingWorkshopIds,
      })
      const blacklistMap = await getBlacklistLookupMapSafe(payload.items.map(item => item.workshopId))
      return success({
        ...payload,
        items: payload.items.map((item) => {
          const entry = blacklistMap.get(item.workshopId)
          return {
            ...item,
            blacklisted: Boolean(entry),
            blacklistReason: entry?.reason ?? null,
          }
        }),
      }, request)
    }
    catch (error) {
      const normalized = normalizeSteamWorkshopError(error)
      return businessError(normalized.message, request, undefined, normalized.data)
    }
  })

  app.get('/app/instances/:instanceId/mods/steam/:workshopId', async (request): Promise<ApiSuccessResponse<SteamModDetailDto> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:read')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modWorkshopParamsSchema.safeParse(request.params)
    const parsedQuery = steamModDetailQuerySchema.safeParse(request.query)
    if (!parsedParams.success || !parsedQuery.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = parsedParams.data.instanceId
    const workshopId = parsedParams.data.workshopId
    const locale = normalizeModContentLocale(parsedQuery.data.locale)
    if (!workshopId) {
      return businessError('创意工坊 ID 不能为空', request)
    }
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) {
      return resolved.error
    }
    try {
      const installedMods = await listInstanceMods(instanceId)
      const detail = await fetchWorkshopFileDetail(workshopId, locale)
      const modRecord = installedMods.find(mod => mod.workshopId === workshopId)
      const subscribeStatus = modRecord?.installStatus ?? null
      const blacklistedEntry = await getBlacklistedWorkshopEntry(workshopId)
      const payload: SteamModDetailDto = {
        ...detail,
        subscribed: subscribeStatus !== null,
        subscribeStatus,
        installed: subscribeStatus === 'ready',
        blacklisted: Boolean(blacklistedEntry),
        blacklistReason: blacklistedEntry?.reason ?? null,
      }
      return success(payload, request)
    }
    catch (error) {
      const normalized = normalizeSteamWorkshopError(error)
      return businessError(normalized.message, request, undefined, normalized.data)
    }
  })

  app.post('/app/instances/:instanceId/mods/check-updates', async (request): Promise<ApiSuccessResponse<ModUpdateCheckResult> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:read')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modInstanceParamsSchema.safeParse(request.params)
    const parsedBody = modUpdateCheckPayloadSchema.safeParse(request.body ?? {})
    if (!parsedParams.success || !parsedBody.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = parsedParams.data.instanceId
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) {
      return resolved.error
    }
    try {
      const outcome = await checkInstanceModUpdates({
        instanceId,
        installPath: resolved.instance.installPath,
        force: parsedBody.data.force === true,
      })
      if (outcome.renamed.length > 0) {
        app.log.info({ instanceId, renamed: outcome.renamed }, '已按创意工坊标题补齐 Mod 名称')
      }
      if (!outcome.upstreamOk && outcome.metadataResolved === 0) {
        return businessError(outcome.message ?? '无法连接 Steam 创意工坊，请检查服务器网络或代理设置后重试', request)
      }
      const { renamed: _renamed, metadataResolved: _metadataResolved, ...result } = outcome
      return success(result, request)
    }
    catch (error) {
      const normalized = normalizeSteamWorkshopError(error)
      return businessError(normalized.message, request, undefined, normalized.data)
    }
  })

  app.put('/app/instances/:instanceId/mods/:modId', async (request): Promise<ApiSuccessResponse<ModMutationResult> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:toggle')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modItemParamsSchema.safeParse(request.params)
    const parsedBody = modUpdatePayloadSchema.safeParse(request.body ?? {})
    if (!parsedParams.success || !parsedBody.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = parsedParams.data.instanceId
    const modId = parsedParams.data.modId
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) {
      return resolved.error
    }
    if (!modId) {
      return businessError('Mod ID 不能为空', request)
    }
    const body = parsedBody.data
    const mod = await getInstanceModByWorkshopId(instanceId, modId)
    if (!mod) {
      return businessError('Mod 不存在', request)
    }
    if (mod.installStatus !== 'ready') {
      return businessError('Mod 尚未下载完成，请等待订阅完成后再操作', request)
    }
    if (body.enabled === true) {
      const blacklistedEntry = await getBlacklistedWorkshopEntry(modId)
      if (blacklistedEntry) {
        return businessError(
          formatModBlacklistError(blacklistedEntry),
          request,
          ErrorCode.MOD_BLACKLISTED,
          {
            workshopId: blacklistedEntry.workshopId,
            reason: blacklistedEntry.reason,
          },
        )
      }
    }
    const updated = await updateInstanceModByWorkshopId(instanceId, modId, {
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
      name: typeof body.name === 'string' ? body.name.trim() || mod.name : undefined,
      version: typeof body.version === 'string' ? body.version.trim() || null : undefined,
    })
    const dependencyMap = readModDependencyMap(resolved.instance.installPath)
    if (Array.isArray(body.dependencyIds)) {
      dependencyMap[modId] = normalizeDependencyIds(body.dependencyIds)
      writeModDependencyMap(resolved.instance.installPath, dependencyMap)
    }
    await syncInstanceModFilesFromDb(instanceId, resolved.instance.installPath)
    const payload = await buildModListPayload(instanceId)
    const dto = payload.mods.find(item => item.workshopId === modId)
    if (!updated || !dto) {
      return businessError('Mod 更新失败', request)
    }
    return success({
      saved: true,
      riskTip: payload.riskTip,
      mod: dto,
    }, request)
  })

  app.put('/app/instances/:instanceId/mods/reorder', async (request): Promise<ApiSuccessResponse<ModReorderResult> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:toggle')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modInstanceParamsSchema.safeParse(request.params)
    const parsedBody = modReorderPayloadSchema.safeParse(request.body ?? {})
    if (!parsedParams.success || !parsedBody.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = parsedParams.data.instanceId
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) {
      return resolved.error
    }
    const body = parsedBody.data
    const workshopIds = normalizeDependencyIds(body.workshopIds)
    const currentMods = normalizeLoadOrder(
      (await listInstanceMods(instanceId)).filter(mod => mod.installStatus === 'ready'),
    )
    if (currentMods.length !== workshopIds.length) {
      return businessError('排序参数与当前 Mod 数量不一致', request)
    }
    const currentIdSet = new Set(currentMods.map(mod => mod.workshopId))
    if (workshopIds.some(workshopId => !currentIdSet.has(workshopId))) {
      return businessError('排序参数包含未知 Mod ID', request)
    }
    for (let index = 0; index < workshopIds.length; index++) {
      const workshopId = workshopIds[index]
      await updateInstanceModByWorkshopId(instanceId, workshopId, { loadOrder: index })
    }
    await syncInstanceModFilesFromDb(instanceId, resolved.instance.installPath)
    const payload = await buildModListPayload(instanceId)
    return success({
      saved: true,
      riskTip: payload.riskTip,
      mods: payload.mods,
    }, request)
  })

  app.get('/app/instances/:instanceId/mods/:modId/config', async (request): Promise<ApiSuccessResponse<ModConfigDto> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:read')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modItemParamsSchema.safeParse(request.params)
    if (!parsedParams.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = parsedParams.data.instanceId
    const workshopId = parsedParams.data.modId
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) {
      return resolved.error
    }
    if (!workshopId) {
      return businessError('Mod ID 不能为空', request)
    }
    const mod = await getInstanceModByWorkshopId(instanceId, workshopId)
    if (!mod) {
      return businessError('Mod 不存在', request)
    }
    const payload = await readModConfig(instanceId, resolved.instance.installPath, workshopId, mod.config)
    return success(payload, request)
  })

  app.put('/app/instances/:instanceId/mods/:modId/config', async (request): Promise<ApiSuccessResponse<ModConfigSaveResult> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:config')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modItemParamsSchema.safeParse(request.params)
    const parsedBody = modConfigPayloadSchema.safeParse(request.body ?? {})
    if (!parsedParams.success || !parsedBody.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = parsedParams.data.instanceId
    const workshopId = parsedParams.data.modId
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) {
      return resolved.error
    }
    if (!workshopId) {
      return businessError('Mod ID 不能为空', request)
    }
    const mod = await getInstanceModByWorkshopId(instanceId, workshopId)
    if (!mod) {
      return businessError('Mod 不存在', request)
    }
    if (mod.installStatus !== 'ready') {
      return businessError('Mod 尚未下载完成，请等待订阅完成后再配置', request)
    }
    const options = parsedBody.data.options
    const updated = await updateInstanceModByWorkshopId(instanceId, workshopId, {
      config: Object.keys(options).length > 0 ? JSON.stringify(options) : null,
    })
    if (!updated) {
      return businessError('Mod 配置保存失败', request)
    }
    await syncInstanceModFilesFromDb(instanceId, resolved.instance.installPath)
    return success({
      saved: true,
      riskTip: getRuntimeRiskTip(resolved.instance.status),
    }, request)
  })

  app.get('/app/instances/:instanceId/mods/:modId/versions', async (request) => {
    const authorized = await authorizeModInstance(request, 'mod:read')
    if (authorized.error) return authorized.error
    const parsedParams = modItemParamsSchema.safeParse(request.params)
    if (!parsedParams.success) return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    const { instanceId, modId } = parsedParams.data
    const resolved = await resolveLocalDstInstance(instanceId, request, {
      ensureClusterDirectory: false,
      messages: MOD_INSTANCE_MESSAGES,
    })
    if (!resolved.ok) return resolved.error
    const history = await listModVersionHistory(instanceId, resolved.instance.installPath, modId)
    if (!history) return businessError('Mod 不存在', request, ErrorCode.NOT_FOUND)
    return success(history, request)
  })

  app.post('/app/instances/:instanceId/mods/:modId/rollback', async (request) => {
    const authorized = await authorizeModInstance(request, 'mod:install')
    if (authorized.error) return authorized.error
    const parsedParams = modItemParamsSchema.safeParse(request.params)
    const parsedBody = modVersionRollbackRequestSchema.safeParse(request.body ?? {})
    if (!parsedParams.success || !parsedBody.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const { instanceId, modId } = parsedParams.data
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) return resolved.error
    try {
      const result = await rollbackModToVersion({
        instanceId,
        installPath: resolved.instance.installPath,
        workshopId: modId,
        versionId: parsedBody.data.versionId,
      })
      if (!result.ok) return businessError(result.message, request)
      return success(result.data, request)
    }
    catch (error) {
      return businessError(error instanceof Error ? error.message : '回退模组版本失败', request)
    }
  })

  app.delete('/app/instances/:instanceId/mods/:modId', async (request): Promise<ApiSuccessResponse<ModDeleteResult> | ApiErrorResponse> => {
    const authorized = await authorizeModInstance(request, 'mod:install')
    if (authorized.error) {
      return authorized.error
    }
    const parsedParams = modItemParamsSchema.safeParse(request.params)
    if (!parsedParams.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }
    const instanceId = parsedParams.data.instanceId
    const modId = parsedParams.data.modId
    const resolved = await resolveLocalDstInstance(instanceId, request, { messages: MOD_INSTANCE_MESSAGES })
    if (!resolved.ok) {
      return resolved.error
    }
    if (!modId) {
      return businessError('Mod ID 不能为空', request)
    }
    const deleted = await deleteInstanceModByWorkshopId(instanceId, modId)
    if (!deleted) {
      return businessError('Mod 不存在', request)
    }
    removeDstLegacyModLinks(resolved.instance.installPath, [modId])
    const dependencyMap = readModDependencyMap(resolved.instance.installPath)
    delete dependencyMap[modId]
    for (const workshopId of Object.keys(dependencyMap)) {
      dependencyMap[workshopId] = dependencyMap[workshopId].filter(dep => dep !== modId)
    }
    writeModDependencyMap(resolved.instance.installPath, dependencyMap)
    const normalized = normalizeLoadOrder(await listInstanceMods(instanceId))
    for (const mod of normalized) {
      await updateInstanceModByWorkshopId(instanceId, mod.workshopId, { loadOrder: mod.loadOrder })
    }
    await syncInstanceModFilesFromDb(instanceId, resolved.instance.installPath)
    return success({
      deleted: true,
      riskTip: getRuntimeRiskTip(resolved.instance.status),
    }, request)
  })
}
