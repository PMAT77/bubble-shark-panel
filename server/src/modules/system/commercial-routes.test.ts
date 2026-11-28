import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import { commercialSupportSchema } from '../../../../shared/contracts/commercial'
import { registerAuthModule } from '../auth/index'
import { registerSystemModule } from './index'
import { closeDatabase, initDatabase } from '../../shared/db/index'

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

let app: FastifyInstance
let token = ''

function parseBody<T>(body: string): ApiEnvelope<T> {
  return JSON.parse(body) as ApiEnvelope<T>
}

describe('commercial support routes', () => {
  before(async () => {
    await initDatabase(dbFilePath, migrationsFolder, {
      adminUsername: 'superadmin',
      adminPassword: '123456',
      seedDevelopmentUsers: false,
    })
    app = Fastify({ logger: false })
    registerAuthModule(app)
    registerSystemModule(app)
    await app.ready()
    const login = await app.inject({
      method: 'POST',
      url: '/app/account/login',
      payload: { account: 'superadmin', password: '123456' },
    })
    const body = parseBody<{ token: string }>(login.body)
    assert.equal(body.status, 1, `登录失败：${login.body}`)
    token = body.data.token
  })

  after(async () => {
    await app.close()
    closeDatabase()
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
})
