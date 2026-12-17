import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, beforeEach, describe, it } from 'node:test'
import axios, { type InternalAxiosRequestConfig } from 'axios'
import { build } from 'esbuild'

interface TestAccount {
  isLogin: boolean
  isGuestRole: boolean
  permissions: string[]
  token: string
  refreshToken: string
  authVersion: number
  requestLogout: () => void
  applySessionTokens: (tokens: { token: string, refreshToken: string }) => void
}

function ok(config: InternalAxiosRequestConfig, data: unknown) {
  return { status: 200, statusText: 'OK', headers: {}, config, data }
}

function unauthorized(config: InternalAxiosRequestConfig) {
  return ok(config, { status: 0, code: 'AUTH_UNAUTHORIZED', data: {} })
}

function sentToken(config: InternalAxiosRequestConfig) {
  return String((config.headers as unknown as Record<string, unknown>).Token ?? '')
}

async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  throw new Error('condition was not reached')
}

describe('authentication refresh recovery', () => {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.agent-auth-recovery-'))
  const globals = globalThis as unknown as Record<string, unknown>
  const saved = new Map(['faToast', 'useAppAccountStore'].map(key => [key, globals[key]]))
  let api: typeof import('./index').default
  let app: typeof import('./modules/app').default
  let account: TestAccount
  let logouts = 0

  function setSession(token: string, refreshToken: string, version = 0) {
    logouts = 0
    account = {
      isLogin: true,
      isGuestRole: false,
      permissions: [],
      token,
      refreshToken,
      authVersion: version,
      requestLogout() {
        logouts++
        account.isLogin = false
        account.token = ''
        account.refreshToken = ''
        account.authVersion++
      },
      applySessionTokens(tokens) {
        account.token = tokens.token
        account.refreshToken = tokens.refreshToken
        account.authVersion++
      },
    }
  }

  before(async () => {
    globals.faToast = { error: () => {}, warning: () => {}, info: () => {} }
    globals.useAppAccountStore = () => account
    const modulePath = path.join(root, 'api.mjs')
    await build({
      stdin: {
        contents: 'export {default as api} from "./src/api/index.ts"; export {default as app} from "./src/api/modules/app.ts"',
        resolveDir: process.cwd(),
        loader: 'ts',
      },
      outfile: modulePath,
      bundle: true,
      platform: 'node',
      format: 'esm',
      external: ['axios'],
      define: { 'import.meta.env': JSON.stringify({ DEV: false, VITE_APP_API_BASEURL: '/' }) },
      plugins: [{
        name: 'router-fixture',
        setup(builder) {
          builder.onResolve({ filter: /^@\/router$/ }, () => ({ path: 'router', namespace: 'fixture' }))
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
            contents: 'export default {currentRoute:{value:{name:"instance"}},replace(){return Promise.resolve()},push(){return Promise.resolve()}}',
            loader: 'js',
          }))
        },
      }],
    })
    const loaded = await import(pathToFileURL(modulePath).href)
    api = loaded.api
    app = loaded.app
  })

  beforeEach(() => {
    setSession('token-1', 'refresh-1')
  })

  after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete globals[key]
      else globals[key] = value
    }
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('shares one refresh for concurrent same-version 401s', async () => {
    let refreshCalls = 0
    let releaseRefresh!: () => void
    const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve })
    const sentTokens: string[] = []
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      if (config.url?.endsWith('token/refresh')) {
        refreshCalls++
        await refreshGate
        return ok(config, { status: 1, data: { token: 'token-2', refreshToken: 'refresh-2' } })
      }
      const token = sentToken(config)
      sentTokens.push(token)
      return token === 'token-2' ? ok(config, { status: 1, data: { ok: true } }) : unauthorized(config)
    }

    const pending = Promise.all([
      api.get('instance/a'),
      api.get('instance/b'),
      api.get('instance/c'),
    ])
    await until(() => refreshCalls === 1)
    releaseRefresh()
    const responses = await pending

    assert.equal(responses.length, 3)
    assert.equal(refreshCalls, 1)
    assert.equal(account.authVersion, 1)
    assert.equal(account.token, 'token-2')
    assert.deepEqual(sentTokens, ['token-1', 'token-1', 'token-1', 'token-2', 'token-2', 'token-2'])
  })

  it('replays a late old-version 401 with current credentials without refreshing again', async () => {
    let refreshCalls = 0
    let firstLateRequest = true
    let releaseLate!: () => void
    const lateGate = new Promise<void>(resolve => { releaseLate = resolve })
    const lateTokens: string[] = []
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      if (config.url?.endsWith('token/refresh')) {
        refreshCalls++
        return ok(config, { status: 1, data: { token: 'token-2', refreshToken: 'refresh-2' } })
      }
      if (config.url === 'late/b') {
        lateTokens.push(sentToken(config))
        if (firstLateRequest) {
          firstLateRequest = false
          await lateGate
          return unauthorized(config)
        }
      }
      return sentToken(config) === 'token-2' ? ok(config, { status: 1, data: { ok: true } }) : unauthorized(config)
    }

    const lateRequest = api.get('late/b')
    await until(() => !firstLateRequest)
    await api.get('late/a')
    assert.equal(refreshCalls, 1)
    releaseLate()
    const response = await lateRequest

    assert.equal(response.status, 1)
    assert.equal(refreshCalls, 1)
    assert.deepEqual(lateTokens, ['token-1', 'token-2'])
    assert.equal(account.authVersion, 1)
    assert.equal(account.token, 'token-2')
  })

  it('keeps the session on a refresh network error and allows a later retry', async () => {
    let refreshCalls = 0
    let networkDown = true
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      if (config.url?.endsWith('token/refresh')) {
        refreshCalls++
        if (networkDown) throw new axios.AxiosError('refresh timed out', 'ECONNABORTED', config)
        return ok(config, { status: 1, data: { token: 'token-2', refreshToken: 'refresh-2' } })
      }
      return sentToken(config) === 'token-2' ? ok(config, { status: 1, data: { ok: true } }) : unauthorized(config)
    }

    await assert.rejects(api.get('instance/a'), (failure: Error & { code?: string }) => {
      assert.equal(failure.code, 'AUTH_REFRESH_UNAVAILABLE')
      return /登录续期暂时无法完成/.test(failure.message)
    })
    assert.equal(refreshCalls, 1)
    assert.equal(account.isLogin, true)
    assert.equal(account.authVersion, 0)
    assert.equal(account.refreshToken, 'refresh-1')
    assert.equal(logouts, 0)

    networkDown = false
    const response = await api.get('instance/a')
    assert.equal(response.status, 1)
    assert.equal(refreshCalls, 2)
    assert.equal(account.token, 'token-2')
  })

  it('does not let an old refresh failure or success overwrite a newer login', async () => {
    for (const oldRefreshSucceeds of [false, true]) {
      setSession('old-token', 'old-refresh')
      let refreshCalls = 0
      let releaseRefresh!: () => void
      const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve })
      api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
        if (config.url?.endsWith('token/refresh')) {
          refreshCalls++
          await refreshGate
          if (!oldRefreshSucceeds) throw new axios.AxiosError('network unavailable', 'ERR_NETWORK', config)
          return ok(config, { status: 1, data: { token: 'stale-token', refreshToken: 'stale-refresh' } })
        }
        return sentToken(config) === 'fresh-token'
          ? ok(config, { status: 1, data: { ok: true } })
          : unauthorized(config)
      }

      const oldRequest = api.get('instance/a')
      await until(() => refreshCalls === 1)
      account.token = 'fresh-token'
      account.refreshToken = 'fresh-refresh'
      account.authVersion++
      releaseRefresh()
      const response = await oldRequest

      assert.equal(response.status, 1, `old refresh success=${oldRefreshSucceeds}`)
      assert.equal(account.token, 'fresh-token')
      assert.equal(account.refreshToken, 'fresh-refresh')
      assert.equal(account.authVersion, 1)
      assert.equal(account.isLogin, true)
      assert.equal(logouts, 0)
    }
  })

  it('clears the rejected session once for concurrent 401s', async () => {
    let refreshCalls = 0
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      if (config.url?.endsWith('token/refresh')) {
        refreshCalls++
        throw new axios.AxiosError('invalid refresh token', 'ERR_BAD_REQUEST', config, undefined, {
          status: 401,
          statusText: 'Unauthorized',
          headers: {},
          config,
          data: { status: 0, code: 'AUTH_UNAUTHORIZED' },
        })
      }
      return unauthorized(config)
    }

    const results = await Promise.allSettled([api.get('instance/a'), api.get('instance/b')])
    assert.ok(results.every(result => result.status === 'rejected'))
    assert.equal(refreshCalls, 1)
    assert.equal(logouts, 1)
    assert.equal(account.isLogin, false)
  })

  it('clears the session when the token just minted by a refresh is rejected again', async () => {
    let refreshCalls = 0
    let protectedCalls = 0
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      if (config.url?.endsWith('token/refresh')) {
        refreshCalls++
        return ok(config, { status: 1, data: { token: `renewed-${refreshCalls}`, refreshToken: `refresh-${refreshCalls}` } })
      }
      protectedCalls++
      return unauthorized(config)
    }

    await assert.rejects(api.get('instance/a'), (failure: { code?: string }) => failure.code === 'AUTH_UNAUTHORIZED')
    assert.equal(protectedCalls, 2)
    assert.equal(refreshCalls, 1)
    assert.equal(account.isLogin, false)
    assert.equal(logouts, 1)
  })

  it('stops stale replays at the recovery attempt limit', async () => {
    let protectedCalls = 0
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      protectedCalls++
      if (protectedCalls < 3) {
        // 模拟其他请求恰好连续完成登录：这次响应属于刚被替换的旧代次。
        account.authVersion++
        account.token = `concurrent-login-${protectedCalls}`
      }
      return unauthorized(config)
    }

    await assert.rejects(api.get('instance/a'), (failure: { code?: string }) => failure.code === 'AUTH_UNAUTHORIZED')
    assert.equal(protectedCalls, 3)
    assert.equal(account.isLogin, true)
    assert.equal(logouts, 0)
  })

  it('does not recover or clear the session for an auth entry request that rejects credentials', async () => {
    let refreshCalls = 0
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      if (config.url?.endsWith('token/refresh')) refreshCalls++
      throw new axios.AxiosError('bad credentials', 'ERR_BAD_REQUEST', config, undefined, {
        status: 401,
        statusText: 'Unauthorized',
        headers: {},
        config,
        data: { status: 0, code: 'AUTH_UNAUTHORIZED' },
      })
    }

    await assert.rejects(app.login({ account: 'someone', password: 'wrong' }))
    assert.equal(refreshCalls, 0)
    assert.equal(logouts, 0)
    assert.equal(account.isLogin, true)
    assert.equal(account.token, 'token-1')
  })
})
