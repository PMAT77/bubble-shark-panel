import assert from 'node:assert/strict'
import { generateKeyPairSync, sign as signWithKey } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import { commercialSupportSchema } from '../../../../shared/contracts/commercial'
import {
  canonicalizeLicensePayload,
  encodeLicenseActivationCode,
  licenseStatusResponseSchema,
  type LicensePayload,
} from '../../../../shared/contracts/license'
import { registerAuthModule } from '../auth/index'
import { registerCommercialSupportRoutes } from './commercial'
import { closeDatabase, findUserByToken, initDatabase } from '../../shared/db/index'
import { createApiTokenRecord } from '../../shared/db/api-token-repository'
import { clearLicenseCache } from '../../shared/license/index'

/**
 * 「商业支持与 Pro」接口的测试。
 *
 * 这个接口本身只读，但它承载的是**对外承诺**：核心免费、Pro 未开发、
 * 付费服务卖的是人工。正因如此，测试要盯住三件事——
 * 鉴权（不能对未登录者泄露联系方式与授权状态）、
 * 文案纪律（不得出现暗示 Pro 可用的说法）、
 * 以及环境变量覆盖行为（个人联系方式可换，不改代码）。
 */

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-commercial-'))
const dbFilePath = path.join(workDir, 'bubblesharkpanel.sqlite')
const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle')

process.env.DB_PATH = dbFilePath

interface ApiEnvelope<T> {
  status: 0 | 1
  error: string
  code: string
  data: T
}

const licenseKeypair = generateKeyPairSync('ed25519')
const licenseFilePath = path.join(workDir, 'license.json')
const originalLicenseFile = process.env.BSP_LICENSE_FILE
const originalLicensePubKey = process.env.BSP_LICENSE_PUBLIC_KEY

function makeSignedLicense(overrides: Partial<LicensePayload> = {}) {
  const payload: LicensePayload = {
    version: 1,
    customer: '路由测试客户',
    capabilities: ['remote-backup'],
    issuedAt: new Date('2026-09-01T00:00:00.000Z').toISOString(),
    expiresAt: null,
    fingerprint: null,
    ...overrides,
  }
  const signature = signWithKey(
    null,
    Buffer.from(canonicalizeLicensePayload(payload), 'utf8'),
    licenseKeypair.privateKey,
  ).toString('base64')
  return { payload, signature }
}

let app: FastifyInstance
let token = ''
let patToken = ''

function parseBody<T>(body: string): ApiEnvelope<T> {
  return JSON.parse(body) as ApiEnvelope<T>
}

describe('commercial support routes', () => {
  before(async () => {
    process.env.BSP_LICENSE_FILE = licenseFilePath
    process.env.BSP_LICENSE_PUBLIC_KEY = (licenseKeypair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64')
    clearLicenseCache()
    await initDatabase(dbFilePath, migrationsFolder, {
      adminUsername: 'superadmin',
      adminPassword: '123456',
      seedDevelopmentUsers: false,
    })
    app = Fastify({ logger: false })
    registerAuthModule(app)
    registerCommercialSupportRoutes(app)
    await app.ready()
    const login = await app.inject({
      method: 'POST',
      url: '/app/account/login',
      payload: { account: 'superadmin', password: '123456' },
    })
    const body = parseBody<{ token: string }>(login.body)
    assert.equal(body.status, 1, `登录失败：${login.body}`)
    token = body.data.token

    const user = await findUserByToken(token)
    assert.ok(user, '应当能查到登录用户')
    const createdPat = await createApiTokenRecord({
      userId: user.id,
      name: 'test-pat',
      mcpProfile: 'readonly',
      scopes: ['plugin:read', 'plugin:manage', 'license:read'],
      instanceScope: 'all',
      instanceIds: [],
      expiresInDays: null,
    })
    patToken = createdPat.rawToken
  })

  after(async () => {
    await app.close()
    closeDatabase()
    if (originalLicenseFile === undefined) delete process.env.BSP_LICENSE_FILE
    else process.env.BSP_LICENSE_FILE = originalLicenseFile
    if (originalLicensePubKey === undefined) delete process.env.BSP_LICENSE_PUBLIC_KEY
    else process.env.BSP_LICENSE_PUBLIC_KEY = originalLicensePubKey
    clearLicenseCache()
    fs.rmSync(workDir, { recursive: true, force: true })
  })

  it('未登录时拒绝，不泄露联系方式', async () => {
    const response = await app.inject({ method: 'GET', url: '/app/system/commercial' })
    const body = parseBody<unknown>(response.body)
    assert.equal(body.status, 0)
    assert.doesNotMatch(response.body, /PMAT77/)
  })

  it('登录后返回符合契约的结构化数据', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/app/system/commercial',
      headers: { token },
    })
    const body = parseBody<unknown>(response.body)
    assert.equal(body.status, 1, `接口应成功：${response.body}`)
    const parsed = commercialSupportSchema.safeParse(body.data)
    assert.equal(parsed.success, true, `响应不符合契约：${JSON.stringify(parsed.error?.issues)}`)
    const data = parsed.data!
    assert.equal(data.coreFree, true)
    // 未授权时 proLicensed 必须为 false，避免界面出现「已授权」的暗示
    assert.equal(data.proLicensed, false)
    assert.ok(data.proCapabilities.some(item => item.id === 'multi-node'), '多节点应在 Pro 能力清单里')
  })

  it('联系方式可用环境变量覆盖，且不需要改代码', async () => {
    const original = process.env.BSP_COMMERCIAL_WECHAT
    process.env.BSP_COMMERCIAL_WECHAT = 'test-wechat-id'
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/app/system/commercial',
        headers: { token },
      })
      const data = parseBody<{ contact: { wechat: string } }>(response.body).data
      assert.equal(data.contact.wechat, 'test-wechat-id')
    }
    finally {
      if (original === undefined) {
        delete process.env.BSP_COMMERCIAL_WECHAT
      }
      else {
        process.env.BSP_COMMERCIAL_WECHAT = original
      }
    }
  })

  it('未设置环境变量时回落到仓库 README 里的默认联系方式', async () => {
    const original = process.env.BSP_COMMERCIAL_WECHAT
    delete process.env.BSP_COMMERCIAL_WECHAT
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/app/system/commercial',
        headers: { token },
      })
      const data = parseBody<{ contact: { wechat: string, repository: string } }>(response.body).data
      assert.equal(data.contact.wechat, 'PMAT77')
      assert.match(data.contact.repository, /github\.com\/PMAT77\/bubble-shark-panel/)
    }
    finally {
      if (original !== undefined) {
        process.env.BSP_COMMERCIAL_WECHAT = original
      }
    }
  })

  it('GET /api/v1/license/status 返回授权状态与公钥配置标志', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/license/status',
      headers: { token },
    })
    assert.equal(res.statusCode, 200)
    const body = JSON.parse(res.body) as { ok: boolean, data: unknown }
    assert.equal(body.ok, true)
    const parsed = licenseStatusResponseSchema.safeParse(body.data)
    assert.equal(parsed.success, true)
    assert.equal(parsed.data?.publicKeyConfigured, true)
  })

  it('POST /api/v1/license/activate 支持激活码与 JSON、拒绝篡改且不覆盖旧许可、拒绝 PAT', async () => {
    const patRes = await app.inject({
      method: 'POST',
      url: '/api/v1/license/activate',
      headers: { authorization: `Bearer ${patToken}` },
      payload: { input: encodeLicenseActivationCode(makeSignedLicense()) },
    })
    assert.equal(patRes.statusCode, 403)

    const codeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/license/activate',
      headers: { token },
      payload: { input: encodeLicenseActivationCode(makeSignedLicense({ customer: '激活码客户', capabilities: ['audit-log'] })) },
    })
    assert.equal(codeRes.statusCode, 200)
    const codeBody = JSON.parse(codeRes.body) as { ok: boolean, data: { license: { status: string, customer: string, capabilities: string[] } } }
    assert.equal(codeBody.ok, true)
    assert.equal(codeBody.data.license.status, 'active')
    assert.equal(codeBody.data.license.customer, '激活码客户')

    const tampered = makeSignedLicense({ customer: '篡改者', capabilities: ['audit-log'] })
    tampered.payload.capabilities = ['remote-backup']
    const badRes = await app.inject({
      method: 'POST',
      url: '/api/v1/license/activate',
      headers: { token },
      payload: { input: JSON.stringify(tampered) },
    })
    assert.equal(badRes.statusCode, 400)

    const afterBad = await app.inject({
      method: 'GET',
      url: '/api/v1/license/status',
      headers: { token },
    })
    const afterBadBody = JSON.parse(afterBad.body) as { ok: boolean, data: { license: { customer: string, capabilities: string[] } } }
    assert.equal(afterBadBody.data.license.customer, '激活码客户')
    assert.deepEqual(afterBadBody.data.license.capabilities, ['audit-log'])

    const jsonRes = await app.inject({
      method: 'POST',
      url: '/api/v1/license/activate',
      headers: { token },
      payload: { input: JSON.stringify(makeSignedLicense({ customer: 'JSON客户', capabilities: ['remote-backup'] })) },
    })
    assert.equal(jsonRes.statusCode, 200)
    const jsonBody = JSON.parse(jsonRes.body) as { ok: boolean, data: { license: { customer: string, capabilities: string[] } } }
    assert.equal(jsonBody.data.license.customer, 'JSON客户')
    assert.deepEqual(jsonBody.data.license.capabilities, ['remote-backup'])
  })
})
