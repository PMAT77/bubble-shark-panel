import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import type {
  DesktopBackendToMainMessage,
  DesktopBootstrapSession,
  DesktopMainToBackendMessage,
  DesktopRunningInstanceInfo,
} from '../../../shared/contracts/desktop-ipc'
import type { RunningInstanceActivity } from '../infra/container'
import type { RuntimeMode } from './config'
import { createSessionTokens, findUserByAccount } from './db/index'

export interface DesktopParentPort {
  postMessage: (message: DesktopBackendToMainMessage) => void
  on: (event: 'message', listener: (event: { data?: unknown } | unknown) => void) => void
  off?: (event: 'message', listener: (event: { data?: unknown } | unknown) => void) => void
  removeListener?: (event: 'message', listener: (event: { data?: unknown } | unknown) => void) => void
}

export interface DesktopIpcBridgeOptions {
  runtimeMode: RuntimeMode
  parentPort?: DesktopParentPort | null
  onShutdown: (timeoutMs?: number) => Promise<void> | void
  onStopInstance: (instanceId: string) => Promise<void> | void
  resolveInstanceName: (instanceId: string) => Promise<string>
  onLog?: (level: 'info' | 'warn' | 'error', message: string, error?: unknown) => void
}

export interface DesktopIpcBridge {
  readonly active: boolean
  notifyReady: (payload: {
    host: string
    port: number
    lanAccessEnabled: boolean
    dataRoot: string
    session: DesktopBootstrapSession
  }) => void
  notifyRuntimeActivity: (activities: RunningInstanceActivity[]) => Promise<void>
  notifyShutdownComplete: () => void
  notifyFatalError: (message: string) => void
  dispose: () => void
}

export async function issueDesktopAdminSession(adminUsername: string): Promise<DesktopBootstrapSession> {
  const user = await findUserByAccount(adminUsername)
  if (!user) {
    throw new Error(`找不到桌面端管理员账号: ${adminUsername}`)
  }
  const tokens = await createSessionTokens(user.id, {
    remember: true,
    ip: '127.0.0.1',
    userAgent: 'BubbleSharkPanel-Desktop',
  })
  return {
    account: user.account,
    token: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    avatar: user.avatar,
    email: user.email,
    mustChangePassword: false,
  }
}

export function applyRuntimeProxyEnv(
  payload: { httpProxy: string, httpsProxy: string, noProxy?: string },
  targetEnv: NodeJS.ProcessEnv = process.env,
): void {
  const httpProxy = payload.httpProxy.trim()
  const httpsProxy = payload.httpsProxy.trim() || httpProxy
  const noProxy = payload.noProxy?.trim() ?? ''

  const setOrDelete = (key: string, value: string) => {
    if (value) {
      targetEnv[key] = value
    }
    else {
      delete targetEnv[key]
    }
  }

  setOrDelete('BSP_STEAM_HTTP_PROXY', httpProxy)
  setOrDelete('BSP_STEAM_HTTPS_PROXY', httpsProxy)
  setOrDelete('BSP_STEAMCMD_HTTP_PROXY', httpProxy)
  setOrDelete('BSP_STEAMCMD_HTTPS_PROXY', httpsProxy)
  setOrDelete('HTTP_PROXY', httpProxy)
  setOrDelete('http_proxy', httpProxy)
  setOrDelete('HTTPS_PROXY', httpsProxy)
  setOrDelete('https_proxy', httpsProxy)

  if (payload.noProxy !== undefined) {
    setOrDelete('BSP_STEAM_NO_PROXY', noProxy)
    setOrDelete('BSP_STEAMCMD_NO_PROXY', noProxy)
    setOrDelete('NO_PROXY', noProxy)
    setOrDelete('no_proxy', noProxy)
  }
}

export function applyRuntimeInstancesRootEnv(
  instancesRoot: string,
  targetEnv: NodeJS.ProcessEnv = process.env,
): string {
  const resolved = path.resolve(instancesRoot.trim())
  targetEnv.BSP_INSTANCES_ROOT = resolved
  try {
    fs.mkdirSync(resolved, { recursive: true })
  }
  catch {
    // 目录创建失败不阻塞 IPC 热更新，实际使用时再由权限自检/启动流程报错
  }
  return resolved
}

function getProcessParentPort(): DesktopParentPort | null {
  const candidate = (process as unknown as { parentPort?: DesktopParentPort }).parentPort
  if (!candidate || typeof candidate.postMessage !== 'function' || typeof candidate.on !== 'function') {
    return null
  }
  return candidate
}

function unwrapIncomingMessage(raw: unknown): DesktopMainToBackendMessage | null {
  const data = typeof raw === 'object' && raw !== null && 'data' in raw
    ? (raw as { data?: unknown }).data
    : raw
  if (typeof data !== 'object' || data === null || !('type' in data)) {
    return null
  }
  const msg = data as {
    type?: unknown
    timeoutMs?: unknown
    instanceId?: unknown
    httpProxy?: unknown
    httpsProxy?: unknown
    noProxy?: unknown
    instancesRoot?: unknown
  }
  if (msg.type === 'shutdown') {
    return {
      type: 'shutdown',
      ...(typeof msg.timeoutMs === 'number' && Number.isFinite(msg.timeoutMs) ? { timeoutMs: msg.timeoutMs } : {}),
    }
  }
  if (msg.type === 'stop-instance' && typeof msg.instanceId === 'string' && msg.instanceId.trim()) {
    return { type: 'stop-instance', instanceId: msg.instanceId.trim() }
  }
  if (msg.type === 'update-proxy') {
    return {
      type: 'update-proxy',
      httpProxy: typeof msg.httpProxy === 'string' ? msg.httpProxy : '',
      httpsProxy: typeof msg.httpsProxy === 'string' ? msg.httpsProxy : '',
      ...(typeof msg.noProxy === 'string' ? { noProxy: msg.noProxy } : {}),
    }
  }
  if (msg.type === 'update-instances-root' && typeof msg.instancesRoot === 'string' && msg.instancesRoot.trim()) {
    return {
      type: 'update-instances-root',
      instancesRoot: msg.instancesRoot.trim(),
    }
  }
  return null
}

export function createDesktopIpcBridge(options: DesktopIpcBridgeOptions): DesktopIpcBridge {
  const port = options.parentPort === undefined ? getProcessParentPort() : options.parentPort
  const active = options.runtimeMode === 'desktop' && port !== null
  if (!active || !port) {
    return {
      active: false,
      notifyReady: () => {},
      notifyRuntimeActivity: async () => {},
      notifyShutdownComplete: () => {},
      notifyFatalError: () => {},
      dispose: () => {},
    }
  }

  const handleMessage = (raw: unknown) => {
    const msg = unwrapIncomingMessage(raw)
    if (!msg) {
      return
    }
    if (msg.type === 'shutdown') {
      Promise.resolve(options.onShutdown(msg.timeoutMs)).catch((error) => {
        options.onLog?.('error', '桌面 IPC 关闭后端失败', error)
      })
      return
    }
    if (msg.type === 'stop-instance') {
      Promise.resolve(options.onStopInstance(msg.instanceId)).catch((error) => {
        options.onLog?.('error', `桌面托盘停服实例 ${msg.instanceId} 失败`, error)
      })
      return
    }
    if (msg.type === 'update-proxy') {
      applyRuntimeProxyEnv({
        httpProxy: msg.httpProxy,
        httpsProxy: msg.httpsProxy,
        noProxy: msg.noProxy,
      })
      options.onLog?.('info', '已通过桌面 IPC 热更新系统代理环境变量')
      return
    }
    if (msg.type === 'update-instances-root') {
      const updated = applyRuntimeInstancesRootEnv(msg.instancesRoot)
      options.onLog?.('info', `已通过桌面 IPC 热更新默认世界安装根目录: ${updated}`)
    }
  }

  port.on('message', handleMessage)

  const post = (message: DesktopBackendToMainMessage) => {
    try {
      port.postMessage(message)
    }
    catch (error) {
      options.onLog?.('warn', `发送桌面 IPC 消息失败: ${message.type}`, error)
    }
  }

  return {
    active: true,
    notifyReady: (payload) => {
      post({ type: 'ready', ...payload })
    },
    notifyRuntimeActivity: async (activities) => {
      const runningInstances: DesktopRunningInstanceInfo[] = await Promise.all(
        activities.map(async (item) => {
          let instanceName = item.instanceId
          try {
            instanceName = await options.resolveInstanceName(item.instanceId)
          }
          catch {
            // 实例名查询失败时回退 ID，不影响运行状态同步
          }
          return {
            instanceId: item.instanceId,
            instanceName,
            shards: item.shards,
            runningShardCount: item.runningShardCount,
          }
        }),
      )
      post({
        type: 'runtime-activity',
        runningInstanceCount: runningInstances.length,
        runningInstances,
      })
    },
    notifyShutdownComplete: () => {
      post({ type: 'shutdown-complete' })
    },
    notifyFatalError: (message) => {
      post({ type: 'fatal-error', message })
    },
    dispose: () => {
      if (typeof port.off === 'function') {
        port.off('message', handleMessage)
      }
      else if (typeof port.removeListener === 'function') {
        port.removeListener('message', handleMessage)
      }
    },
  }
}
