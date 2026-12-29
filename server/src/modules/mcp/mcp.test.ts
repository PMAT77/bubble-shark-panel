import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import { ErrorCode } from '../../../../shared/constants/error-code'
import { GUEST_ROLE_PERMISSIONS } from '../../../../shared/constants/permissions'
import {
  addUserInstanceGrants,
  closeDatabase,
  createGameInstance,
  initDatabase,
  updateUserStatusById,
  deleteUserCascade,
  createUserRecord,
  findRoleByKey,
  setUserRole,
  replaceUserPermissions,
} from '../../shared/db/index'
import { ensureDb } from '../../shared/db/connection'
import { apiTokens } from '../../shared/db/schema/index'
import { readOperationAudit, registerOperationAudit } from '../../shared/audit/operation-audit'
import { resolveClusterPaths } from '../../infra/game-adapter/dst/cluster-service'
import { registerAuthModule } from '../auth/index'
import { registerRbacRoutes } from '../system/rbac-routes'
import { registerMcpModule } from './index'

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-mcp-test-'))
const dbFilePath = path.join(workDir, 'bubblesharkpanel.sqlite')
const auditRoot = path.join(workDir, 'audit')
const instancesRoot = path.join(workDir, 'instances')
const backupsRoot = path.join(workDir, 'backups')
const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle')

process.env.DB_PATH = dbFilePath
process.env.BSP_OPERATION_AUDIT_ROOT = auditRoot
process.env.BSP_INSTANCES_ROOT = instancesRoot
process.env.BSP_BACKUPS_ROOT = backupsRoot
process.env.BSP_PLUGINS_ROOT = path.join(workDir, 'plugins')

let app: FastifyInstance
let adminToken = ''
let adminUserId = ''
let guestToken = ''
let instAId = ''
let instBId = ''
let instProtectedId = ''

async function mcpPost(rawToken: string | null, payload: Record<string, unknown>) {
  return app.inject({
    method: 'POST',
    url: '/mcp',
    headers: rawToken ? { authorization: `Bearer ${rawToken}` } : {},
    payload,
  })
}

describe('PAT 与内置 MCP 服务', () => {
  before(async () => {
    fs.mkdirSync(instancesRoot, { recursive: true })
    fs.mkdirSync(backupsRoot, { recursive: true })
    await initDatabase(dbFilePath, migrationsFolder, {
      adminUsername: 'admin',
      adminPassword: 'StrongPassword123!',
      seedDevelopmentUsers: false,
      guestAccount: { enabled: true, account: 'guest' },
    })

    app = Fastify({ logger: false })
    registerOperationAudit(app)
    registerAuthModule(app)
    registerRbacRoutes(app)
    registerMcpModule(app)
    await app.ready()

    const loginRes = await app.inject({
      method: 'POST',
      url: '/app/account/login',
      payload: { account: 'admin', password: 'StrongPassword123!' },
    })
    const loginBody = JSON.parse(loginRes.body) as { data: { token: string } }
    adminToken = loginBody.data.token

    const guestLoginRes = await app.inject({
      method: 'POST',
      url: '/app/account/guest-login',
      payload: {},
    })
    const guestLoginBody = JSON.parse(guestLoginRes.body) as { data?: { token?: string } }
    if (guestLoginBody.data?.token) {
      guestToken = guestLoginBody.data.token
    }
    else {
      const guestRole = await findRoleByKey('guest')
      assert.ok(guestRole)
      await createUserRecord({
        id: 'guest-test-user',
        account: 'guest-manual',
        passwordHash: 'unused:unused',
        email: 'guest@local',
        avatar: '',
        status: 1,
        mustChangePassword: false,
      })
      await setUserRole('guest-test-user', guestRole.id)
      await replaceUserPermissions('guest-test-user', GUEST_ROLE_PERMISSIONS)
    }

    const { drizzleDb } = ensureDb()
    const userRows = await drizzleDb.select().from(apiTokens)
    assert.equal(userRows.length, 0)

    const instA = await createGameInstance({
      nodeId: 'local-node',
      name: 'AlphaSurvival',
      gameCode: '343050',
      installPath: path.join(instancesRoot, 'alpha'),
    })
    const instB = await createGameInstance({
      nodeId: 'local-node',
      name: 'BetaEndless',
      gameCode: '343050',
      installPath: path.join(instancesRoot, 'beta'),
    })
    const instProt = await createGameInstance({
      nodeId: 'local-node',
      name: 'ProtectedWorld',
      gameCode: '343050',
      installPath: path.join(instancesRoot, 'protected'),
    })
    instAId = instA.id
    instBId = instB.id
    instProtectedId = instProt.id

    // 写入含敏感凭据的 cluster.ini 用于验证脱敏
    const { clusterRoot, clusterIniPath } = resolveClusterPaths(path.join(instancesRoot, 'alpha'))
    fs.mkdirSync(clusterRoot, { recursive: true })
    fs.writeFileSync(
      clusterIniPath,
      [
        '[NETWORK]',
        'cluster_name = AlphaWorld',
        'cluster_password = SuperSecretPassword!',
        'cluster_token = pds-g^KU_secret_1234567890abcdef',
      ].join('\n'),
      'utf8',
    )

    // 标记 ProtectedWorld 为内存保护停服
    const { sqliteDb } = ensureDb()
    const adminRow = sqliteDb.prepare(`SELECT id FROM users WHERE account = 'admin'`).get() as { id: string }
    adminUserId = adminRow.id
    sqliteDb.prepare(`UPDATE game_instances SET runtime_failure_kind = 'memory_protection' WHERE id = ?`).run(instProtectedId)

    await addUserInstanceGrants(adminUserId, [instAId, instBId, instProtectedId], adminUserId)
  })

  after(async () => {
    // 等待异步 onResponse 审计与系统初始化短任务收尾后再关库
    await new Promise(resolve => setTimeout(resolve, 150))
    await app.close()
    closeDatabase()
    fs.rmSync(workDir, { recursive: true, force: true })
  })

  it('游客无权创建 PAT', async () => {
    if (!guestToken) return
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tokens',
      headers: { token: guestToken },
      payload: { name: 'guest-pat', mcpProfile: 'readonly' },
    })
    assert.equal(res.statusCode, 403)
    const body = JSON.parse(res.body) as { ok: boolean, code: string }
    assert.equal(body.ok, false)
    assert.equal(body.code, ErrorCode.FORBIDDEN)
  })

  it('支持 PAT 创建、脱敏列表、禁止用 PAT 管理令牌/成员/角色、过期与吊销', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/tokens',
      headers: { token: adminToken },
      payload: {
        name: 'Cursor ReadOnly',
        mcpProfile: 'readonly',
        instanceScope: 'selected',
        instanceIds: [instAId],
        expiresInDays: 30,
      },
    })
    assert.equal(createRes.statusCode, 201)
    const created = JSON.parse(createRes.body) as {
      ok: boolean
      data: { rawToken: string, token: { id: string, tokenPrefix: string, mcpProfile: string } }
    }
    assert.equal(created.ok, true)
    assert.ok(created.data.rawToken.startsWith('bsp_pat_'))
    assert.equal(created.data.token.mcpProfile, 'readonly')

    // 列表中不得包含 tokenHash 或明文
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/tokens',
      headers: { token: adminToken },
    })
    assert.equal(listRes.statusCode, 200)
    assert.equal(listRes.body.includes(created.data.rawToken), false)
    assert.equal(listRes.body.includes('tokenHash'), false)

    // PAT 禁止访问令牌管理、成员管理、角色管理
    const patHeader = { authorization: `Bearer ${created.data.rawToken}` }
    const selfTokenList = await app.inject({ method: 'GET', url: '/api/v1/tokens', headers: patHeader })
    assert.equal(selfTokenList.statusCode, 403)

    const membersRes = await app.inject({ method: 'GET', url: '/app/system/members', headers: patHeader })
    const membersBody = JSON.parse(membersRes.body) as { code: string }
    assert.equal(membersBody.code, ErrorCode.FORBIDDEN)

    const rolesRes = await app.inject({ method: 'GET', url: '/app/system/roles', headers: patHeader })
    const rolesBody = JSON.parse(rolesRes.body) as { code: string }
    assert.equal(rolesBody.code, ErrorCode.FORBIDDEN)

    // 过期令牌返回 TOKEN_REVOKED (401)
    const { drizzleDb } = ensureDb()
    await drizzleDb
      .update(apiTokens)
      .set({ expiresAt: '2020-01-01T00:00:00.000Z' })
      .where(eq(apiTokens.id, created.data.token.id))

    const expiredMcp = await mcpPost(created.data.rawToken, { jsonrpc: '2.0', id: 1, method: 'ping' })
    assert.equal(expiredMcp.statusCode, 401)

    // 吊销与不存在返回 404
    const delMissing = await app.inject({ method: 'DELETE', url: '/api/v1/tokens/pat_missing', headers: { token: adminToken } })
    assert.equal(delMissing.statusCode, 404)

    const delOk = await app.inject({ method: 'DELETE', url: `/api/v1/tokens/${created.data.token.id}`, headers: { token: adminToken } })
    assert.equal(delOk.statusCode, 200)
  })

  it('MCP 拒绝缺失或会话令牌，GET/DELETE 返回 405，并支持 JSON-RPC 全流程', async () => {
    const getRes = await app.inject({ method: 'GET', url: '/mcp' })
    assert.equal(getRes.statusCode, 405)
    assert.equal(getRes.headers.allow, 'POST')

    const delRes = await app.inject({ method: 'DELETE', url: '/mcp' })
    assert.equal(delRes.statusCode, 405)

    const noToken = await mcpPost(null, { jsonrpc: '2.0', id: 1, method: 'ping' })
    assert.equal(noToken.statusCode, 401)

    const sessionTokenAttempt = await mcpPost(adminToken, { jsonrpc: '2.0', id: 1, method: 'ping' })
    assert.equal(sessionTokenAttempt.statusCode, 401)

    // 创建只读令牌（仅限 instA）与安全运维令牌（全实例）
    const roRes = await app.inject({
      method: 'POST',
      url: '/api/v1/tokens',
      headers: { token: adminToken },
      payload: {
        name: 'RO-Agent',
        mcpProfile: 'readonly',
        instanceScope: 'selected',
        instanceIds: [instAId],
      },
    })
    const roToken = (JSON.parse(roRes.body) as { data: { rawToken: string } }).data.rawToken

    const opsRes = await app.inject({
      method: 'POST',
      url: '/api/v1/tokens',
      headers: { token: adminToken },
      payload: {
        name: 'Ops-Agent',
        mcpProfile: 'safe-ops',
        instanceScope: 'all',
      },
    })
    const opsToken = (JSON.parse(opsRes.body) as { data: { rawToken: string } }).data.rawToken

    // initialize
    const initRes = await mcpPost(roToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    })
    assert.equal(initRes.statusCode, 200)
    const initBody = JSON.parse(initRes.body) as { result: { protocolVersion: string, serverInfo: { name: string } } }
    assert.equal(initBody.result.protocolVersion, '2025-03-26')
    assert.equal(initBody.result.serverInfo.name, 'bubblesharkpanel-mcp')

    // notifications/initialized
    const notifRes = await mcpPost(roToken, { jsonrpc: '2.0', method: 'notifications/initialized' })
    assert.equal(notifRes.statusCode, 202)

    // ping
    const pingRes = await mcpPost(roToken, { jsonrpc: '2.0', id: 2, method: 'ping' })
    assert.equal(pingRes.statusCode, 200)

    // tools/list：readonly 不含写工具且不含 get_operation_audit（selected 范围），safe-ops 含 20 项，均不含毁灭性工具
    const roToolsRes = await mcpPost(roToken, { jsonrpc: '2.0', id: 3, method: 'tools/list' })
    const roToolNames = (JSON.parse(roToolsRes.body) as { result: { tools: Array<{ name: string }> } }).result.tools.map(t => t.name)
    assert.equal(roToolNames.includes('list_instances'), true)
    assert.equal(roToolNames.includes('start_instance'), false)
    assert.equal(roToolNames.includes('get_operation_audit'), false)

    const opsToolsRes = await mcpPost(opsToken, { jsonrpc: '2.0', id: 4, method: 'tools/list' })
    const opsToolNames = (JSON.parse(opsToolsRes.body) as { result: { tools: Array<{ name: string }> } }).result.tools.map(t => t.name)
    assert.equal(opsToolNames.length, 22)
    assert.equal(opsToolNames.includes('check_instance_mod_updates'), true)
    assert.equal(opsToolNames.includes('trigger_instance_mod_update'), true)
    for (const forbidden of ['delete_instance', 'delete_backup', 'restore_backup', 'reset_world', 'rollback_world', 'exec_lua', 'write_file']) {
      assert.equal(opsToolNames.includes(forbidden), false, `毁灭性工具 ${forbidden} 不得注册`)
    }

    // list_instances 严格按 selected 实例范围过滤
    const listInstRes = await mcpPost(roToken, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'list_instances', arguments: {} },
    })
    const listInstText = (JSON.parse(listInstRes.body) as { result: { content: Array<{ text: string }> } }).result.content[0].text
    assert.equal(listInstText.includes(instAId), true)
    assert.equal(listInstText.includes(instBId), false)

    // 读取 cluster.ini 强制脱敏（无 pds- 与密码）
    const cfgRes = await mcpPost(roToken, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'get_cluster_and_world_config', arguments: { instanceId: instAId } },
    })
    const cfgText = (JSON.parse(cfgRes.body) as { result: { content: Array<{ text: string }> } }).result.content[0].text
    assert.equal(cfgText.includes('pds-'), false)
    assert.equal(cfgText.includes('SuperSecretPassword'), false)
    assert.equal(cfgText.includes('AlphaWorld'), true)

    // readonly 拒绝写工具，并写入 denied 审计（含 [PAT:RO-Agent]）
    const denyWriteRes = await mcpPost(roToken, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'start_instance', arguments: { instanceId: instAId } },
    })
    const denyWriteBody = JSON.parse(denyWriteRes.body) as { result: { isError: boolean, content: Array<{ text: string }> } }
    assert.equal(denyWriteBody.result.isError, true)
    assert.ok(denyWriteBody.result.content[0].text.includes(ErrorCode.MCP_TOOL_FORBIDDEN))

    // safe-ops 启动 memory_protection 实例必须被强制拒绝，并记录审计
    const protRes = await mcpPost(opsToken, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'start_instance', arguments: { instanceId: instProtectedId } },
    })
    const protBody = JSON.parse(protRes.body) as { result: { isError: boolean, content: Array<{ text: string }> } }
    assert.equal(protBody.result.isError, true)
    assert.ok(protBody.result.content[0].text.includes('内存保护'))

    // safe-ops 调用永久禁用工具被拒
    const forbidRes = await mcpPost(opsToken, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'delete_instance', arguments: { instanceId: instAId } },
    })
    const forbidBody = JSON.parse(forbidRes.body) as { result: { isError: boolean, content: Array<{ text: string }> } }
    assert.equal(forbidBody.result.isError, true)
    assert.ok(forbidBody.result.content[0].text.includes(ErrorCode.MCP_TOOL_FORBIDDEN))

    const auditRecords = readOperationAudit({ limit: 50 })
    assert.ok(auditRecords.some(r => r.path === '/mcp/tools/start_instance' && r.account === 'admin [PAT:RO-Agent]' && r.outcome === 'denied'))
    assert.ok(auditRecords.some(r => r.path === '/mcp/tools/start_instance' && r.account === 'admin [PAT:Ops-Agent]'))
    assert.ok(auditRecords.some(r => r.path === '/mcp/tools/delete_instance' && r.account === 'admin [PAT:Ops-Agent]' && r.outcome === 'denied'))
    // 只读 MCP 调用（如 initialize/tools/list/list_instances）不刷爆操作审计
    assert.equal(auditRecords.some(r => r.path === '/mcp'), false)
  })

  it('停用或删除成员时级联吊销其全部 PAT', async () => {
    const tempUserId = 'pat-cascade-user'
    await createUserRecord({
      id: tempUserId,
      account: 'temp-op',
      passwordHash: 'x:y',
      email: 'temp@local',
      avatar: '',
      status: 1,
      mustChangePassword: false,
    })
    await replaceUserPermissions(tempUserId, ['settings:read', 'instance:read'])

    const { createApiTokenRecord } = await import('../../shared/db/index')
    const { rawToken } = await createApiTokenRecord({
      userId: tempUserId,
      name: 'Temp-PAT',
      mcpProfile: 'readonly',
      scopes: ['instance:read'],
      instanceScope: 'all',
      instanceIds: [],
    })

    const activeRes = await mcpPost(rawToken, { jsonrpc: '2.0', id: 1, method: 'ping' })
    assert.equal(activeRes.statusCode, 200)

    await updateUserStatusById(tempUserId, 0)
    const disabledRes = await mcpPost(rawToken, { jsonrpc: '2.0', id: 2, method: 'ping' })
    assert.equal(disabledRes.statusCode, 401)

    await deleteUserCascade(tempUserId)
  })
})
