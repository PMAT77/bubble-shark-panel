import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isPackaged: false },
  utilityProcess: {},
}))

import { buildBackendChildEnv } from './backend-host'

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
