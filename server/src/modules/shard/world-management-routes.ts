import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { z } from 'zod'
import { worldRegistryQuerySchema } from '../../../../shared/contracts/world'
import { portalPairSchema, portalUnpairSchema, worldAddSchema, worldAdoptSchema, worldEnabledSchema } from '../../../../shared/contracts/world-management'
import { ErrorCode } from '../../../../shared/constants/error-code'
import { resolveLocalDstInstance, type ResolvedLocalDstInstance } from '../../shared/dst/local-dst-instance'
import { businessError, success } from '../../shared/http/response'
import { InstanceContentBusyError } from '../../shared/instance-content/operation'
import { authorizeInstance } from '../system/auth'
import { changeWorldStructure } from './world-management-service'
import { PortalPersistenceError, listWorldPortals, pairWorldPortals, unpairWorldPortals } from './world-portal-service'

async function authorize<T extends { instanceId: string }>(request: FastifyRequest, schema: z.ZodType<T>,
  permission: 'world:read' | 'world:write', action: (instance: ResolvedLocalDstInstance, body: T, actor: string) => Promise<unknown>) {
  const parsed = schema.safeParse(request.method === 'GET' ? request.query : request.body)
  if (!parsed.success) return businessError('世界操作参数无效', request)
  const access = await authorizeInstance(request, parsed.data.instanceId, permission)
  if (!access.context || access.error) return access.error
  const local = await resolveLocalDstInstance(parsed.data.instanceId, request, { ensureClusterDirectory: false })
  if (!local.ok) return local.error
  try {
    return success(await action(local.instance, parsed.data, access.context.user.account), request)
  } catch (error) {
    if (error instanceof InstanceContentBusyError) return businessError(error.message, request, ErrorCode.INSTANCE_CONTENT_BUSY)
    if (error instanceof PortalPersistenceError) return businessError(error.message, request, ErrorCode.WORLD_PORTAL_PERSISTENCE_FAILED)
    return businessError(error instanceof Error ? error.message : '世界操作失败', request)
  }
}

export function registerWorldManagementRoutes(app: FastifyInstance) {
  app.post('/app/instance/worlds/add', request => authorize(request, worldAddSchema, 'world:write',
    (instance, input, actor) => changeWorldStructure(instance.nodeId, { action: 'add', input }, actor)))
  app.post('/app/instance/worlds/adopt/preview', request => authorize(request, worldAdoptSchema, 'world:write',
    (instance, input, actor) => changeWorldStructure(instance.nodeId, { action: 'adopt', input }, actor, true)))
  app.post('/app/instance/worlds/adopt', request => authorize(request, worldAdoptSchema, 'world:write',
    (instance, input, actor) => changeWorldStructure(instance.nodeId, { action: 'adopt', input }, actor)))
  app.put('/app/instance/worlds/enabled', request => authorize(request, worldEnabledSchema, 'world:write',
    (instance, input, actor) => changeWorldStructure(instance.nodeId, { action: 'enabled', input }, actor)))
  app.get('/app/instance/worlds/portals', request => authorize(request, worldRegistryQuerySchema, 'world:read', listWorldPortals))
  app.put('/app/instance/worlds/portals/pair', request => authorize(request, portalPairSchema, 'world:write', pairWorldPortals))
  app.put('/app/instance/worlds/portals/unpair', request => authorize(request, portalUnpairSchema, 'world:write', unpairWorldPortals))
}
