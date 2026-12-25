import type { AxiosRequestConfig } from 'axios'
import axios from 'axios'
import router from '@/router'
import { resolveApiBaseUrl } from './base-url'
import { isBinaryResponse, parseBinaryErrorPayload } from './binary-response'
import { isPermissionSnapshotStale } from './permission-snapshot'

// 请求重试配置
const MAX_RETRY_COUNT = 3 // 最大重试次数
const RETRY_DELAY = 1000 // 重试延迟时间（毫秒）

// 扩展 AxiosRequestConfig 类型
declare module 'axios' {
  export interface AxiosRequestConfig {
    retry?: boolean
    retryCount?: number
    fake?: boolean
    /** 登录、找回密码等认证入口自身处理未授权，不自动续期或清除会话。 */
    skipAuthRecovery?: boolean
    /** 由请求拦截器写入：请求发出时所属的登录凭据代次。 */
    authVersionAtSend?: number
    /** 这条逻辑请求已经自动恢复的次数，达到上限后不再重放。 */
    authRecoveryAttempts?: number
    /** 由这条请求的刷新产生，且尚未被证实可用的凭据代次；再次被拒即判定会话失效。 */
    authFreshVersion?: number
    /** 由调用页面展示错误；认证与权限处理仍然生效。 */
    suppressErrorToast?: boolean
  }
}

const MAX_AUTH_RECOVERY_ATTEMPTS = 2
const AUTH_NOT_RECOVERED = Symbol('AUTH_NOT_RECOVERED')
let refreshingAuth: { version: number, promise: Promise<AuthRefreshOutcome> } | null = null

type AuthRefreshOutcome
  = | { kind: 'rotated' }
    | { kind: 'rejected' }
    | { kind: 'superseded' }
    | { kind: 'unavailable', error: Error }

function createAuthRefreshUnavailableError(cause?: unknown) {
  const error = new Error('登录续期暂时无法完成，请检查网络后重试。') as Error & { code: string, cause?: unknown }
  error.name = 'AuthRefreshUnavailableError'
  error.code = 'AUTH_REFRESH_UNAVAILABLE'
  if (cause !== undefined) error.cause = cause
  return error
}

/** 同文案业务错误 8 秒内只提示一次，避免轮询期间 toast 刷屏 */
let lastToastMessage = ''
let lastToastAt = 0
function toastBusinessErrorOnce(message: string) {
  const now = Date.now()
  if (message === lastToastMessage && now - lastToastAt < 8000) {
    return
  }
  lastToastMessage = message
  lastToastAt = now
  faToast.warning('操作失败', {
    description: message,
  })
}

const api = axios.create({
  baseURL: resolveApiBaseUrl({
    dev: import.meta.env.DEV,
    proxyEnabled: import.meta.env.VITE_ENABLE_PROXY,
    configured: import.meta.env.VITE_APP_API_BASEURL,
  }),
  timeout: 1000 * 60,
  responseType: 'json',
})

/**
 * 权限被改过但页面没刷新时的自愈。
 *
 * 菜单与"我能进哪些页面"是**登录时的一次快照**（`/app/route/list` 注册路由、
 * `/app/account/permission` 决定按钮），而服务端每次请求都查库。管理员改完角色的那一刻，
 * 那个已登录的账号就进入错位状态：菜单和页面还在，请求开始 403——用户看着像坏了，
 * 唯一的解法是自己想到"刷新一下页面"。
 *
 * 这里在收到 403 时重新拉一次权限，**只有快照确实变了**才提示并重新加载：
 * 权限没变的 403 属于这个功能本身无权（或实例授权不足），刷新只会白闪一次。
 */
let permissionRefreshPromise: Promise<void> | null = null
let permissionRefreshNotified = false

function healStalePermissionSnapshot(): Promise<void> {
  const appAccountStore = useAppAccountStore()
  // 游客角色的权限点由代码固化、登录前也没有快照可谈
  if (!appAccountStore.isLogin || appAccountStore.isGuestRole) {
    return Promise.resolve()
  }
  if (permissionRefreshPromise) {
    return permissionRefreshPromise
  }
  permissionRefreshPromise = (async () => {
    const before = [...appAccountStore.permissions]
    try {
      await appAccountStore.getPermissions()
    }
    catch {
      // 拉取失败就当作没变化：这条 403 已经提示过一次，不必再打扰用户
      return
    }
    if (!isPermissionSnapshotStale(before, appAccountStore.permissions)) {
      return
    }
    if (!permissionRefreshNotified) {
      permissionRefreshNotified = true
      faToast.info('权限已变更', {
        description: '正在按最新权限重新加载菜单与页面',
      })
    }
    window.setTimeout(() => window.location.reload(), 800)
  })().finally(() => {
    permissionRefreshPromise = null
  })
  return permissionRefreshPromise
}

api.interceptors.request.use(
  (request) => {
    // 开发环境可通过 VITE_USE_FAKE 全局开启 fake，也支持单请求 fake 强制走 mock。
    const shouldUseFake = Boolean(request.fake) || (import.meta.env.DEV && import.meta.env.VITE_USE_FAKE === true)
    if (shouldUseFake) {
      request.baseURL = '/fake/'
    }
    // 全局拦截请求发送前提交的参数
    const appAccountStore = useAppAccountStore()
    // 设置请求头
    if (request.headers) {
      request.headers['Accept-Language'] = 'zh-CN'
      if (appAccountStore.isLogin) {
        request.headers.Token = appAccountStore.token
      }
      else {
        delete request.headers.Token
      }
    }
    request.authVersionAtSend = appAccountStore.authVersion
    // 是否将 POST 请求参数进行字符串化处理
    if (request.method === 'post') {
      // request.data = qs.stringify(request.data, {
      //   arrayFormat: 'brackets',
      // })
    }
    return request
  },
)

interface ApiErrorShape {
  config?: AxiosRequestConfig
  response?: {
    data?: unknown
  }
  status?: number
  message?: string
}

// 处理错误信息的函数
async function handleError(rawError: unknown) {
  if (axios.isCancel(rawError)) return Promise.reject(rawError)
  const error = (typeof rawError === 'object' && rawError !== null ? rawError : {}) as ApiErrorShape
  const config = error.config
  /**
   * 下载类接口失败时后端同样返回 JSON 业务信封（HTTP 4xx + { status, error, code }），
   * 但 responseType: 'blob' 会把它包成 Blob，中文原因就此丢失。这里先把 Blob 读回对象，
   * 未授权、强制改密与失败原因才能按业务语义处理；非二进制响应完全沿用原来的逻辑。
   */
  const binaryRequest = isBinaryResponse(config, error.response?.data)
  const responseData = (binaryRequest
    ? await parseBinaryErrorPayload(error.response?.data)
    : error.response?.data) as { code?: string, error?: string, ok?: boolean } | undefined
  /** 二进制请求失败时把业务信封透出给调用方（含中文 error），其余仍是原来的 AxiosError */
  const rejectRequest = () => Promise.reject(binaryRequest ? (responseData ?? rawError) : rawError)

  if (responseData?.code === 'AUTH_FORCE_PASSWORD_CHANGE') {
    useAppAccountStore().setMustChangePassword(true)
    if (router.currentRoute.value.name !== 'forceChangePassword') {
      void router.replace('/force-change-password')
    }
    return rejectRequest()
  }
  if (responseData?.code === 'AUTH_UNAUTHORIZED' || error.status === 401) {
    const recovered = await recoverUnauthorized(config)
    if (recovered !== AUTH_NOT_RECOVERED) return recovered
    return rejectRequest()
  }
  if (responseData?.code === 'AUTH_FORBIDDEN') {
    void healStalePermissionSnapshot()
  }
  const showErrorToast = config?.suppressErrorToast !== true || responseData?.code === 'AUTH_FORBIDDEN'
  // 标准 /api/v1/* 信封失败时优先展示后端中文原因，而不是 "Request failed with status code 4xx"
  if (!binaryRequest && responseData?.ok === false && typeof responseData.error === 'string' && responseData.error) {
    if (showErrorToast) toastBusinessErrorOnce(responseData.error)
    return Promise.reject(responseData)
  }
  // 下载失败时如实显示后端给的原因，而不是 "Request failed with status code 404"
  if (binaryRequest && typeof responseData?.error === 'string' && responseData.error) {
    if (showErrorToast) toastBusinessErrorOnce(responseData.error)
    return rejectRequest()
  }
  if (showErrorToast) {
    faToast.error('请求失败', {
      description: error.message,
    })
  }
  return rejectRequest()
}

function getErrorResponseStatus(error: unknown) {
  if (typeof error !== 'object' || error === null) return undefined
  const shaped = error as { status?: unknown, response?: { status?: unknown } }
  if (typeof shaped.response?.status === 'number') return shaped.response.status
  return typeof shaped.status === 'number' ? shaped.status : undefined
}

function getApiErrorCode(error: unknown) {
  if (typeof error !== 'object' || error === null) return undefined
  if (axios.isAxiosError(error)) {
    const data = error.response?.data
    return typeof data === 'object' && data !== null ? (data as { code?: unknown }).code : undefined
  }
  return (error as { code?: unknown }).code
}

/** 只有认证服务器明确拒绝刷新凭证才结束会话；断网、超时与 5xx 都只是暂时不可用。 */
function isRefreshRejected(error: unknown) {
  return getApiErrorCode(error) === 'AUTH_UNAUTHORIZED' || getErrorResponseStatus(error) === 401
}

async function requestRefresh(version: number): Promise<AuthRefreshOutcome> {
  const appAccountStore = useAppAccountStore()
  const refreshToken = appAccountStore.refreshToken?.trim()
  if (!refreshToken) return { kind: 'rejected' }

  let res: { data?: { token?: unknown, refreshToken?: unknown } } | undefined
  try {
    res = await api.post('app/account/token/refresh', { refreshToken }, {
      skipAuthRecovery: true,
      timeout: 15_000,
    })
  }
  catch (error) {
    if (appAccountStore.authVersion !== version) return { kind: 'superseded' }
    if (isRefreshRejected(error)) return { kind: 'rejected' }
    return { kind: 'unavailable', error: createAuthRefreshUnavailableError(error) }
  }

  // 等待期间用户可能已重新登录或登出；迟到的旧刷新结果不能覆盖新凭据。
  if (appAccountStore.authVersion !== version) return { kind: 'superseded' }
  const token = String(res?.data?.token ?? '')
  const nextRefreshToken = String(res?.data?.refreshToken ?? '')
  if (!token || !nextRefreshToken) {
    return { kind: 'unavailable', error: createAuthRefreshUnavailableError() }
  }
  appAccountStore.applySessionTokens({ token, refreshToken: nextRefreshToken })
  return { kind: 'rotated' }
}

function refreshAuthSession(version: number): Promise<AuthRefreshOutcome> {
  const appAccountStore = useAppAccountStore()
  if (appAccountStore.authVersion !== version) return Promise.resolve({ kind: 'superseded' })
  if (refreshingAuth?.version === version) return refreshingAuth.promise

  const promise = requestRefresh(version).finally(() => {
    if (refreshingAuth?.promise === promise) refreshingAuth = null
  })
  refreshingAuth = { version, promise }
  return promise
}

function replayAfterUnauthorized(config: AxiosRequestConfig, attempts: number, freshVersion?: number) {
  return api({
    ...config,
    authRecoveryAttempts: attempts + 1,
    ...(freshVersion === undefined ? {} : { authFreshVersion: freshVersion }),
    skipAuthRecovery: false,
  })
}

/**
 * 所有未授权响应都从这里恢复：
 * - 旧代次请求迟到了：新会话已经存在，直接用当前 token 重放，绝不再刷新；
 * - 当前代次失效：同一代次的并发 401 共用一次刷新，刷新成功后重放；
 * - 刚刷新得到的令牌仍被拒绝：不再刷新，把它视为真正失效；
 * - 刷新被服务端明确拒绝：只清除被拒绝的那一代凭据并转登录；
 * - 刷新断网/超时：保留会话，抛可重试错误；每次逻辑请求最多恢复两次。
 */
async function recoverUnauthorized(config: AxiosRequestConfig | undefined): Promise<unknown | typeof AUTH_NOT_RECOVERED> {
  if (!config || config.skipAuthRecovery) return AUTH_NOT_RECOVERED
  const appAccountStore = useAppAccountStore()
  const attempts = config.authRecoveryAttempts ?? 0
  if (!appAccountStore.isLogin) {
    return AUTH_NOT_RECOVERED
  }

  const failedVersion = config.authVersionAtSend ?? appAccountStore.authVersion
  if (appAccountStore.authVersion !== failedVersion) {
    if (attempts >= MAX_AUTH_RECOVERY_ATTEMPTS) return AUTH_NOT_RECOVERED
    return replayAfterUnauthorized(config, attempts)
  }
  if (config.authFreshVersion === failedVersion) {
    appAccountStore.requestLogout()
    return AUTH_NOT_RECOVERED
  }
  if (attempts >= MAX_AUTH_RECOVERY_ATTEMPTS) return AUTH_NOT_RECOVERED

  const outcome = await refreshAuthSession(failedVersion)
  if (outcome.kind === 'rotated') {
    return replayAfterUnauthorized(config, attempts, appAccountStore.authVersion)
  }
  if (outcome.kind === 'unavailable') throw outcome.error
  if (outcome.kind === 'superseded') {
    return appAccountStore.authVersion !== failedVersion && appAccountStore.isLogin
      ? replayAfterUnauthorized(config, attempts)
      : AUTH_NOT_RECOVERED
  }
  if (outcome.kind === 'rejected' && appAccountStore.authVersion === failedVersion) {
    // 多个旧请求可能一起等到了拒绝结果；第一次清除已推进代次，其余请求不会再清一次。
    appAccountStore.requestLogout()
  }
  return AUTH_NOT_RECOVERED
}

api.interceptors.response.use(
  async (response) => {
    /**
     * 下载类接口（responseType: 'blob'）的响应体不是 { status, data } 业务信封：
     * 原样透传整个响应，调用方按 { data: Blob } 取用。
     * 否则 Blob 没有 status 字段，会被下面的业务分支判成登录失效并触发
     * requestLogout()，表现为「点下载就直接退出登录」。
     */
    if (isBinaryResponse(response.config, response.data)) {
      return response
    }
    if (response.data?.code === 'AUTH_UNAUTHORIZED') {
      const recovered = await recoverUnauthorized(response.config)
      if (recovered !== AUTH_NOT_RECOVERED) return recovered
      return Promise.reject(response.data)
    }
    /**
     * 全局拦截请求发送后返回的数据，如果数据有报错则在这做全局的错误提示
     * 约定的数据格式：{ status: 1 | 0, error: string, data: object }
     * status 只有两种状态，1 表示请求成功，0 表示接口需要登录或者登录状态失效，需要重新登录
     * error 只有在请求出错时才会有值，表示错误信息
     * data 只有在请求成功时才会有值，表示请求返回的数据
     */
    if (typeof response.data === 'object' && response.data !== null) {
      // 标准 /api/v1/* 信封：{ ok: boolean, code, data, error }
      if ('ok' in response.data && typeof response.data.ok === 'boolean') {
        if (response.data.ok) {
          return Promise.resolve(response.data)
        }
        if (response.data.code === 'AUTH_FORCE_PASSWORD_CHANGE') {
          useAppAccountStore().setMustChangePassword(true)
          if (router.currentRoute.value.name !== 'forceChangePassword') {
            void router.replace('/force-change-password')
          }
          return Promise.reject(response.data)
        }
        if (
          response.data.error
          && (response.config.suppressErrorToast !== true || response.data.code === 'AUTH_FORBIDDEN')
        ) {
          toastBusinessErrorOnce(response.data.error)
        }
        if (response.data.code === 'AUTH_FORBIDDEN') {
          void healStalePermissionSnapshot()
        }
        return Promise.reject(response.data)
      }
      if (response.data.status === 1) {
        if (response.data.error) {
          if (
            response.data.code !== 'INSTANCE_PORT_CONFLICT'
            && response.data.code !== 'HOST_MEMORY_PRESSURE'
            && (response.config.suppressErrorToast !== true || response.data.code === 'AUTH_FORBIDDEN')
          ) {
            toastBusinessErrorOnce(response.data.error)
          }
          /**
           * 403 可能是"我的权限刚被改过、页面还是旧快照"：这种情况自动重新拉权限、
           * 提示并重新加载，而不是只告诉用户"你没权限"（他根本不知道该刷新页面）。
           */
          if (response.data.code === 'AUTH_FORBIDDEN') {
            void healStalePermissionSnapshot()
          }
          return Promise.reject(response.data)
        }
      }
      else {
        if (response.data.code === 'AUTH_FORCE_PASSWORD_CHANGE') {
          useAppAccountStore().setMustChangePassword(true)
          if (router.currentRoute.value.name !== 'forceChangePassword') {
            void router.replace('/force-change-password')
          }
          return Promise.reject(response.data)
        }
        return Promise.reject(response.data)
      }
      return Promise.resolve(response.data)
    }
    else {
      return Promise.reject(response.data)
    }
  },
  async (error) => {
    if (axios.isCancel(error)) return Promise.reject(error)
    // 获取请求配置
    const config = error.config
    // 如果配置不存在或未启用重试，则直接处理错误
    if (!config || !config.retry) {
      return handleError(error)
    }
    // 设置重试次数
    config.retryCount = config.retryCount || 0
    // 判断是否超过重试次数
    if (config.retryCount >= MAX_RETRY_COUNT) {
      return handleError(error)
    }
    // 重试次数自增
    config.retryCount += 1
    // 延迟重试
    await new Promise(resolve => setTimeout(resolve, RETRY_DELAY))
    // 重新发起请求
    return api(config)
  },
)

export default api
