import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electronMocks = vi.hoisted(() => {
  const { EventEmitter: EE } = require('node:events') as typeof import('node:events')

  class MockUtilityProcess extends EE {
    stdout = new EE()
    stderr = new EE()
    postMessage = vi.fn()
    kill = vi.fn(() => true)
  }

  const spawned: MockUtilityProcess[] = []
  const fork = vi.fn(() => {
    const child = new MockUtilityProcess()
    spawned.push(child)
    return child
  })

  return {
    app: { isPackaged: false },
    utilityProcess: { fork },
    spawned,
  }
})

vi.mock('electron', () => ({
  app: electronMocks.app,
  utilityProcess: electronMocks.utilityProcess,
}))

import { BackendHost, buildBackendChildEnv } from './backend-host'

describe('buildBackendChildEnv', () => {
  it('injects exact server config env keys and strips ELECTRON_RUN_AS_NODE', () => {
    const env = buildBackendChildEnv({
      dataRoot: 'D:\\BubbleSharkData',
      host: '127.0.0.1',
      port: 0,
      lanAccessEnabled: false,
      proxy: {
        enabled: true,
        httpProxy: 'http://127.0.0.1:7890',
        httpsProxy: 'http://127.0.0.1:7890',
        noProxy: '127.0.0.1,localhost',
        detectedProxy: 'http://127.0.0.1:7890',
      },
      baseEnv: {
        PATH: 'C:\\Windows\\System32',
        ELECTRON_RUN_AS_NODE: '1',
      },
    })

    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(env.NODE_ENV).toBe('production')
    expect(env.BSP_RUNTIME_MODE).toBe('desktop')
    expect(env.BSP_DESKTOP_SHELL).toBe('1')
    expect(env.BSP_DESKTOP_LAN_ACCESS).toBe('0')
    expect(env.SERVER_HOST).toBe('127.0.0.1')
    expect(env.SERVER_PORT).toBe('0')
    expect(env.BSP_INSTALL_PATH_POLICY).toBe('any')
    expect(env.BSP_STEAMCMD_ROOT).toBe(path.join(path.resolve('D:\\BubbleSharkData'), 'steamcmd'))
    expect(env.SERVER_LOG_DIR).toBe(path.join(path.resolve('D:\\BubbleSharkData'), 'logs'))
    expect(env.BSP_STEAM_HTTPS_PROXY).toBe('http://127.0.0.1:7890')
  })

  it('preserves explicit BSP_INSTALL_PATH_POLICY from baseEnv', () => {
    const env = buildBackendChildEnv({
      dataRoot: 'D:\\BubbleSharkData',
      host: '127.0.0.1',
      port: 0,
      lanAccessEnabled: false,
      proxy: {
        enabled: false,
        httpProxy: '',
        httpsProxy: '',
        noProxy: '127.0.0.1,localhost',
        detectedProxy: null,
      },
      baseEnv: {
        BSP_INSTALL_PATH_POLICY: 'instances-root',
      },
    })

    expect(env.BSP_INSTALL_PATH_POLICY).toBe('instances-root')
    expect(env.BSP_INSTANCES_ROOT).toBe(path.join(path.resolve('D:\\BubbleSharkData'), 'instances'))
  })

  it('uses explicit instancesRoot when provided instead of dataRoot/instances', () => {
    const env = buildBackendChildEnv({
      dataRoot: 'D:\\BubbleSharkData',
      instancesRoot: 'E:\\CustomWorlds',
      host: '127.0.0.1',
      port: 0,
      lanAccessEnabled: false,
      proxy: {
        enabled: false,
        httpProxy: '',
        httpsProxy: '',
        noProxy: '127.0.0.1,localhost',
        detectedProxy: null,
      },
    })

    expect(env.BSP_DATA_ROOT).toBe(path.resolve('D:\\BubbleSharkData'))
    expect(env.BSP_INSTANCES_ROOT).toBe(path.resolve('E:\\CustomWorlds'))
  })
})

describe('BackendHost system shutdown handling', () => {
  const originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
  let tempRoot = ''

  beforeEach(() => {
    vi.useFakeTimers()
    electronMocks.spawned.length = 0
    electronMocks.utilityProcess.fork.mockClear()
    electronMocks.app.isPackaged = true
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-backend-host-test-'))
    const entryDir = path.join(tempRoot, 'resources', 'panel', 'dist-server')
    fs.mkdirSync(entryDir, { recursive: true })
    fs.writeFileSync(path.join(entryDir, 'main.js'), '// stub', 'utf8')
    Object.defineProperty(process, 'resourcesPath', {
      configurable: true,
      value: path.join(tempRoot, 'resources'),
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    electronMocks.app.isPackaged = false
    if (originalResourcesPath) {
      Object.defineProperty(process, 'resourcesPath', originalResourcesPath)
    }
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true })
      tempRoot = ''
    }
  })

  it('kills running utilityProcess immediately and suppresses crash auto-restart on terminateForSystemShutdown', async () => {
    const dataRoot = path.join(tempRoot, 'data')
    const onStateChange = vi.fn()
    const onRuntimeActivity = vi.fn()
    const host = new BackendHost(dataRoot, { onStateChange, onRuntimeActivity })
    const proxy = {
      enabled: false,
      httpProxy: '',
      httpsProxy: '',
      noProxy: '127.0.0.1,localhost,::1',
      detectedProxy: null,
    }

    const startPromise = host.start(proxy)
    const child = electronMocks.spawned[0]!
    child.emit('message', {
      type: 'ready',
      host: '127.0.0.1',
      port: 49210,
      lanAccessEnabled: false,
      dataRoot,
      session: {
        account: 'admin',
        token: 'tok',
        refreshToken: 'rtok',
        avatar: '',
        email: '',
        mustChangePassword: false,
      },
    })
    await startPromise

    expect(electronMocks.utilityProcess.fork).toHaveBeenCalledTimes(1)

    host.terminateForSystemShutdown()
    expect(child.kill).toHaveBeenCalledTimes(1)

    // 即使随后收到 exit 事件，也不应再触发 1200ms 自动重启
    child.emit('exit', 1)
    vi.advanceTimersByTime(5_000)
    expect(electronMocks.utilityProcess.fork).toHaveBeenCalledTimes(1)
  })

  it('cancels any pending crash-recovery restart timer when terminateForSystemShutdown is called', async () => {
    const dataRoot = path.join(tempRoot, 'data')
    const host = new BackendHost(dataRoot, {
      onStateChange: vi.fn(),
      onRuntimeActivity: vi.fn(),
    })
    const proxy = {
      enabled: false,
      httpProxy: '',
      httpsProxy: '',
      noProxy: '127.0.0.1,localhost,::1',
      detectedProxy: null,
    }

    const startPromise = host.start(proxy)
    const child = electronMocks.spawned[0]!
    child.emit('message', {
      type: 'ready',
      host: '127.0.0.1',
      port: 49211,
      lanAccessEnabled: false,
      dataRoot,
      session: {
        account: 'admin',
        token: 'tok',
        refreshToken: 'rtok',
        avatar: '',
        email: '',
        mustChangePassword: false,
      },
    })
    await startPromise

    // 模拟系统关机先杀掉后端子进程，触发 1200ms 延迟重启排期
    child.emit('exit', 1)
    // 在重启定时器到期前收到 session-end 并调用 terminateForSystemShutdown
    vi.advanceTimersByTime(500)
    host.terminateForSystemShutdown()

    vi.advanceTimersByTime(5_000)
    expect(electronMocks.utilityProcess.fork).toHaveBeenCalledTimes(1)
  })
})
