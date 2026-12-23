import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, describe, it } from 'node:test'
import { createServerApp } from '../../app'
import {
  closeDatabase,
  createGameInstance,
  createSessionTokens,
  createUserRecord,
  deleteAiSessionsByInstanceId,
  deleteAiSessionsByUserId,
  hashPassword,
  initDatabase,
  replaceUserInstanceGrants,
  replaceUserPermissions,
  saveServerNode,
} from '../../shared/db/index'
import { ALL_PERMISSIONS, GUEST_ROLE_PERMISSIONS } from '../../../../shared/constants/permissions'
import { resetAiRateLimitForTests } from './rate-limit'

describe('AI 模块路由鉴权、脱敏、隔离与级联清理', () => {
  let tmpDir = ''
  let app: Awaited<ReturnType<typeof createServerApp>>
  let adminToken = ''
  let guestToken = ''
  let userAToken = ''
  let userBToken = ''
  let userAId = 'user-ai-a'
  let userBId = 'user-ai-b'
  let instId = 'inst-ai-1'
  let savedDbPath: string | undefined

  before(async () => {
    savedDbPath = process.env.BSP_DB_PATH
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-ai-routes-'))
    process.env.BSP_DB_PATH = path.join(tmpDir, 'test.sqlite')
    await initDatabase(process.env.BSP_DB_PATH, path.resolve(process.cwd(), 'server/drizzle'), {
      seedDevelopmentUsers: false,
    })
    await saveServerNode({ id: 'local-node', name: 'local', host: '127.0.0.1', status: 'online' })
    await createGameInstance({
      id: instId,
      nodeId: 'local-node',
      name: 'AI 测试服',
      gameCode: '343050',
      status: 'stopped',
      installPath: path.join(tmpDir, 'inst-1'),
      gamePort: 10999,
    })

    const pwd = hashPassword('Str0ng!Pass123')
    await createUserRecord({ id: 'user-ai-admin', account: 'aiadmin', passwordHash: pwd, email: '', avatar: '', status: 1, mustChangePassword: false })
    await replaceUserPermissions('user-ai-admin', ALL_PERMISSIONS)
    await replaceUserInstanceGrants('user-ai-admin', [instId], null)
    adminToken = (await createSessionTokens('user-ai-admin', { remember: false })).accessToken

    await createUserRecord({ id: 'user-ai-guest', account: 'aiguest', passwordHash: pwd, email: '', avatar: '', status: 1, mustChangePassword: false })
    await replaceUserPermissions('user-ai-guest', GUEST_ROLE_PERMISSIONS)
    await replaceUserInstanceGrants('user-ai-guest', [instId], null)
    guestToken = (await createSessionTokens('user-ai-guest', { remember: false })).accessToken

    await createUserRecord({ id: userAId, account: 'aiusera', passwordHash: pwd, email: '', avatar: '', status: 1, mustChangePassword: false })
    await replaceUserPermissions(userAId, ['instance:read', 'ai:diagnose'])
    await replaceUserInstanceGrants(userAId, [instId], null)
    userAToken = (await createSessionTokens(userAId, { remember: false })).accessToken

    await createUserRecord({ id: userBId, account: 'aiuserb', passwordHash: pwd, email: '', avatar: '', status: 1, mustChangePassword: false })
    await replaceUserPermissions(userBId, ['instance:read', 'ai:diagnose'])
    await replaceUserInstanceGrants(userBId, [], null)
    userBToken = (await createSessionTokens(userBId, { remember: false })).accessToken

    app = await createServerApp({
      mode: 'test',
      logLevel: 'silent',
      port: 0,
      corsOrigin: false,
      runtimeMode: 'native',
      releaseVersion: '1.3.7',
      buildSha: 'test',
    })
  })

  beforeEach(() => {
    resetAiRateLimitForTests()
  })

  after(async () => {
    await app?.close()
    closeDatabase()
    if (savedDbPath === undefined) delete process.env.BSP_DB_PATH
    else process.env.BSP_DB_PATH = savedDbPath
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('游客与未授权实例账号无法调用 AI 诊断', async () => {
    const guestRes = await app.inject({
      method: 'POST',
      url: '/app/ai/diagnose/local',
      headers: { Token: guestToken },
      payload: { instanceId: instId },
    })
    assert.equal(guestRes.json().code, 'AUTH_FORBIDDEN')

    const ungrantedRes = await app.inject({
      method: 'POST',
      url: '/app/ai/diagnose/local',
      headers: { Token: userBToken },
      payload: { instanceId: instId },
    })
    assert.equal(ungrantedRes.json().code, 'AUTH_FORBIDDEN')
  })

  it('模型档案永不明文返回 apiKey，且编辑留空保留原 Key', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/app/ai/providers/save',
      headers: { Token: adminToken },
      payload: {
        name: '智谱测试',
        presetId: 'zhipu',
        protocol: 'openai-compatible',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        apiKey: 'sk-super-secret-value-1234',
        model: 'glm-4-flash',
        allowLocalAddress: false,
        useSystemProxy: false,
        enableToolCalling: true,
        temperature: 0.2,
        isDefault: true,
        enabled: true,
      },
    })
    const created = createRes.json().data.profile
    assert.equal(created.hasApiKey, true)
    assert.equal(created.apiKey, undefined)
    assert.ok(!JSON.stringify(createRes.json()).includes('sk-super-secret-value-1234'))
    assert.equal(created.apiKeyMasked, 'sk-****1234')

    const editRes = await app.inject({
      method: 'POST',
      url: '/app/ai/providers/save',
      headers: { Token: adminToken },
      payload: {
        id: created.id,
        name: '智谱测试改名',
        presetId: 'zhipu',
        protocol: 'openai-compatible',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        apiKey: '',
        model: 'glm-4-flash',
        allowLocalAddress: false,
        useSystemProxy: false,
        enableToolCalling: true,
        temperature: 0.2,
        isDefault: true,
        enabled: true,
      },
    })
    assert.equal(editRes.json().data.profile.hasApiKey, true)
    assert.equal(editRes.json().data.profile.apiKeyMasked, 'sk-****1234')

    // 非管理员不可读/写模型配置或拉取模型列表
    const denied = await app.inject({
      method: 'GET',
      url: '/app/ai/providers',
      headers: { Token: userAToken },
    })
    assert.equal(denied.json().code, 'AUTH_FORBIDDEN')

    const deniedModels = await app.inject({
      method: 'POST',
      url: '/app/ai/providers/models',
      headers: { Token: userAToken },
      payload: { protocol: 'openai-compatible', baseUrl: 'https://api.deepseek.com' },
    })
    assert.equal(deniedModels.json().code, 'AUTH_FORBIDDEN')

    // 普通诊断用户拉 capabilities 不暴露 baseUrl 或 apiKey
    const caps = await app.inject({
      method: 'GET',
      url: '/app/ai/capabilities',
      headers: { Token: userAToken },
    })
    const capsBody = JSON.stringify(caps.json())
    assert.ok(!capsBody.includes('open.bigmodel.cn'))
    assert.ok(!capsBody.includes('sk-****1234'))
  })

  it('POST SSE 本地免费诊断正常推送并落库，跨用户会话严格隔离，删实例级联清理', async () => {
    const streamRes = await app.inject({
      method: 'POST',
      url: '/app/ai/chat/stream',
      headers: { Token: userAToken },
      payload: {
        instanceId: instId,
        profileId: 'local',
        message: '帮我体检一下',
        webSearch: false,
      },
    })
    assert.equal(streamRes.statusCode, 200)
    assert.ok(streamRes.headers['content-type']?.toString().includes('text/event-stream'))
    assert.ok(streamRes.body.includes('event: meta'))
    assert.ok(streamRes.body.includes('event: report'))
    assert.ok(streamRes.body.includes('event: done'))

    const sessionsRes = await app.inject({
      method: 'GET',
      url: `/app/ai/sessions?instanceId=${instId}`,
      headers: { Token: userAToken },
    })
    const sessionId = sessionsRes.json().data.sessions[0].id as string
    assert.ok(sessionId)

    // 给 B 临时授权该实例，但 B 依然不能读取 A 的会话消息
    await replaceUserInstanceGrants(userBId, [instId], null)
    const crossRead = await app.inject({
      method: 'GET',
      url: `/app/ai/sessions/messages?instanceId=${instId}&sessionId=${sessionId}`,
      headers: { Token: userBToken },
    })
    assert.equal(crossRead.json().error, '会话不存在或无权访问')

    await deleteAiSessionsByInstanceId(instId)
    const afterDelete = await app.inject({
      method: 'GET',
      url: `/app/ai/sessions?instanceId=${instId}`,
      headers: { Token: userAToken },
    })
    assert.equal(afterDelete.json().data.sessions.length, 0)

    await deleteAiSessionsByUserId(userAId)
  })
})
