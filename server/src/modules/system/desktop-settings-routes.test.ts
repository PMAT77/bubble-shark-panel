import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import { registerAuthModule } from '../auth/index'
import { registerDesktopSettingsRoutes, resolveDesktopNetworkFilePath } from './desktop-settings-routes'
import { closeDatabase, initDatabase } from '../../shared/db/index'

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-desktop-net-'))
const dbFilePath = path.join(workDir, 'panel', 'bubblesharkpanel.sqlite')
const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle')

const savedEnv: Record<string, string | undefined> = {}

let app: FastifyInstance
let token = ''

before(async () => {
  for (const key of ['DB_PATH', 'BSP_DATA_ROOT', 'BSP_RUNTIME_MODE', 'ADMIN_USERNAME']) {
    savedEnv[key] = process.env[key]
  }
  process.env.DB_PATH = dbFilePath
  process.env.BSP_DATA_ROOT = workDir
  process.env.BSP_RUNTIME_MODE = 'desktop'
  process.env.ADMIN_USERNAME = 'superadmin'

  await initDatabase(dbFilePath, migrationsFolder, {
    adminUsername: 'superadmin',
    adminPassword: '123456',
    seedDevelopmentUsers: false,
  })

  app = Fastify({ logger: false })
  registerAuthModule(app)
  registerDesktopSettingsRoutes(app)
  await app.ready()

  const loginRes = await app.inject({
    method: 'POST',
    url: '/app/account/login',
    payload: { account: 'superadmin', password: '123456' },
  })
  token = (loginRes.json() as { data: { token: string } }).data.token
})

after(async () => {
  await app.close()
  await closeDatabase()
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(workDir, { recursive: true, force: true })
})

describe('desktop network settings routes', () => {
  it('rejects non-desktop runtimeMode', async () => {
    process.env.BSP_RUNTIME_MODE = 'docker'
    const res = await app.inject({
      method: 'GET',
      url: '/app/system/desktop/network',
      headers: { token },
    })
    const body = res.json() as { status: number, error: string, code: string }
    assert.equal(body.status, 1)
    assert.notEqual(body.code, 'OK')
    assert.match(body.error, /不支持/)
    process.env.BSP_RUNTIME_MODE = 'desktop'
    // 测试里默认使用 desktop 运行模式
  })

  it('requires strong password on first LAN enable and updates admin password + runtime json', async () => {
    const initial = await app.inject({
      method: 'GET',
      url: '/app/system/desktop/network',
      headers: { token },
    })
    const initData = (initial.json() as { status: number, data: { lanAccessEnabled: boolean, hasCustomPassword: boolean, host: string } }).data
    assert.equal(initData.lanAccessEnabled, false)
    assert.equal(initData.hasCustomPassword, false)
    assert.equal(initData.host, '127.0.0.1')

    // 首次开启未设密码被拒
    const noPwd = await app.inject({
      method: 'POST',
      url: '/app/system/desktop/network',
      headers: { token },
      payload: { lanAccessEnabled: true, port: 8888 },
    })
    const noPwdBody = noPwd.json() as { status: number, error: string, code: string }
    assert.equal(noPwdBody.status, 1)
    assert.notEqual(noPwdBody.code, 'OK')
    assert.match(noPwdBody.error, /必须设置管理员密码/)

    // 弱密码被拒
    const weakPwd = await app.inject({
      method: 'POST',
      url: '/app/system/desktop/network',
      headers: { token },
      payload: { lanAccessEnabled: true, port: 8888, newPassword: '123' },
    })
    const weakPwdBody = weakPwd.json() as { status: number, error: string, code: string }
    assert.equal(weakPwdBody.status, 1)
    assert.notEqual(weakPwdBody.code, 'OK')
    assert.match(weakPwdBody.error, /密码必须为/)

    // 强密码成功，保留现有会话并写 desktop-network.json
    const okRes = await app.inject({
      method: 'POST',
      url: '/app/system/desktop/network',
      headers: { token },
      payload: { lanAccessEnabled: true, port: 9600, newPassword: 'Bsp@2026Strong!' },
    })
    const okJson = okRes.json() as {
      status: number
      code: string
      error: string
      data: { lanAccessEnabled: boolean, port: number, host: string, hasCustomPassword: boolean, restartRequired: boolean }
    }
    assert.equal(okJson.status, 1, okJson.error)
    assert.equal(okJson.code, 'OK', okJson.error)
    assert.equal(okJson.error, '')
    assert.equal(okJson.data.lanAccessEnabled, true)
    assert.equal(okJson.data.port, 9600)
    assert.equal(okJson.data.host, '0.0.0.0')
    assert.equal(okJson.data.hasCustomPassword, true)
    assert.equal(okJson.data.restartRequired, true)

    const diskJson = JSON.parse(fs.readFileSync(resolveDesktopNetworkFilePath(workDir), 'utf8')) as {
      lanAccessEnabled: boolean
      port: number
    }
    assert.deepEqual(diskJson, { lanAccessEnabled: true, port: 9600 })

    // 用新密码登录验证管理员密码确实更新成功
    const relogin = await app.inject({
      method: 'POST',
      url: '/app/account/login',
      payload: { account: 'superadmin', password: 'Bsp@2026Strong!' },
    })
    const reloginJson = relogin.json() as { status: number, code: string, error: string }
    assert.equal(reloginJson.status, 1, reloginJson.error)
    assert.equal(reloginJson.code, 'OK', reloginJson.error)

    // 关闭局域网共享时即使携带残留弱密码也应成功保存并更新运行时文件
    const disableRes = await app.inject({
      method: 'POST',
      url: '/app/system/desktop/network',
      headers: { token },
      payload: { lanAccessEnabled: false, port: 9600, newPassword: '4455tt' },
    })
    const disableJson = disableRes.json() as {
      status: number
      code: string
      error: string
      data: { lanAccessEnabled: boolean, port: number, host: string, restartRequired: boolean }
    }
    assert.equal(disableJson.status, 1, disableJson.error)
    assert.equal(disableJson.code, 'OK', disableJson.error)
    assert.equal(disableJson.data.lanAccessEnabled, false)
    assert.equal(disableJson.data.host, '127.0.0.1')
    assert.equal(disableJson.data.restartRequired, true)

    const disabledDiskJson = JSON.parse(fs.readFileSync(resolveDesktopNetworkFilePath(workDir), 'utf8')) as {
      lanAccessEnabled: boolean
      port: number
    }
    assert.deepEqual(disabledDiskJson, { lanAccessEnabled: false, port: 9600 })
  })
})
