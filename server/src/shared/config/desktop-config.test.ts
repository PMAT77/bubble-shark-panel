import assert from 'node:assert/strict'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  describeGuestLoginRejection,
  isDirectProcessRuntimeMode,
  isPanelManagedProcessRuntimeMode,
  loadServerConfig,
  resolveDefaultDesktopDataRoot,
  resolveGuestLoginEnabled,
} from './index'

const SAVED_ENV = { ...process.env }

function resetEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in SAVED_ENV)) {
      delete process.env[key]
    }
  }
  Object.assign(process.env, SAVED_ENV)
}

function clearDesktopOverrideEnv() {
  for (const key of [
    'SERVER_HOST',
    'SERVER_PORT',
    'BSP_DATA_ROOT',
    'BSP_DESKTOP_SHELL',
    'BSP_DESKTOP_LAN_ACCESS',
    'DB_PATH',
    'SERVER_LOG_DIR',
    'BSP_INSTANCES_ROOT',
    'BSP_BACKUPS_ROOT',
    'BSP_STEAMCMD_ROOT',
    'BSP_NATIVE_RUNTIME_DIR',
    'BSP_NATIVE_STEAMCMD_PATH',
    'FORCE_PASSWORD_CHANGE',
    'BSP_GUEST_LOGIN_ENABLED',
  ]) {
    delete process.env[key]
  }
}

describe('desktop server config & capability predicates', () => {
  afterEach(() => {
    resetEnv()
  })

  it('distinguishes direct-process and panel-managed runtime modes', () => {
    assert.equal(isDirectProcessRuntimeMode('docker'), false)
    assert.equal(isDirectProcessRuntimeMode('native'), true)
    assert.equal(isDirectProcessRuntimeMode('embedded'), true)
    assert.equal(isDirectProcessRuntimeMode('desktop'), true)

    assert.equal(isPanelManagedProcessRuntimeMode('docker'), false)
    assert.equal(isPanelManagedProcessRuntimeMode('native'), false)
    assert.equal(isPanelManagedProcessRuntimeMode('embedded'), true)
    assert.equal(isPanelManagedProcessRuntimeMode('desktop'), true)
  })

  it('resolves default desktop data root from largest non-C Windows drive with C fallback and non-win32 data dir', () => {
    const winPicked = resolveDefaultDesktopDataRoot({
      platform: 'win32',
      statfsSync: ((target: string) => {
        if (target === 'D:\\') {
          return { bavail: 50, bsize: 1024 * 1024 * 1024 } as ReturnType<typeof import('node:fs').statfsSync>
        }
        if (target === 'E:\\') {
          return { bavail: 200, bsize: 1024 * 1024 * 1024 } as ReturnType<typeof import('node:fs').statfsSync>
        }
        throw new Error('drive unavailable')
      }) as typeof import('node:fs').statfsSync,
    })
    assert.equal(winPicked, 'E:\\BubbleSharkData')

    const winFallback = resolveDefaultDesktopDataRoot({
      platform: 'win32',
      statfsSync: (() => {
        throw new Error('no secondary drives')
      }) as unknown as typeof import('node:fs').statfsSync,
    })
    assert.equal(winFallback, 'C:\\BubbleSharkData')

    const nonCSystemDrive = resolveDefaultDesktopDataRoot({
      platform: 'win32',
      systemDrive: 'D:',
      statfsSync: ((target: string) => {
        if (target === 'C:\\') {
          return { bavail: 180, bsize: 1024 * 1024 * 1024 } as ReturnType<typeof import('node:fs').statfsSync>
        }
        if (target === 'D:\\') {
          return { bavail: 500, bsize: 1024 * 1024 * 1024 } as ReturnType<typeof import('node:fs').statfsSync>
        }
        throw new Error('drive unavailable')
      }) as typeof import('node:fs').statfsSync,
    })
    assert.equal(nonCSystemDrive, 'C:\\BubbleSharkData')

    const linuxResolved = resolveDefaultDesktopDataRoot({
      platform: 'linux',
      serverRootDir: '/tmp/bsp-app',
    })
    assert.equal(linuxResolved, path.resolve('/tmp/bsp-app', 'data'))
    assert.notEqual(linuxResolved, '/data')
  })

  it('applies desktop defaults for host, port, forcePasswordChange, and dataRoot paths', () => {
    clearDesktopOverrideEnv()
    process.env.BSP_RUNTIME_MODE = 'desktop'
    process.env.FORCE_PASSWORD_CHANGE = 'true'

    const config = loadServerConfig()
    assert.equal(config.runtimeMode, 'desktop')
    assert.equal(config.host, '127.0.0.1')
    assert.equal(config.port, 8888)
    assert.equal(config.desktopShell, false)
    assert.equal(config.desktopLanAccess, false)
    assert.equal(config.forcePasswordChange, false)
    assert.ok(config.dataRoot.length > 0)
    assert.notEqual(config.dataRoot, path.resolve('/data'))
    assert.equal(config.dbPath, path.join(config.dataRoot, 'panel', 'bubblesharkpanel.sqlite'))
    assert.equal(config.logDir, path.join(config.dataRoot, 'logs'))
    assert.equal(config.instancesRoot, path.join(config.dataRoot, 'instances'))
    assert.equal(config.backupsRoot, path.join(config.dataRoot, 'backups'))
    assert.equal(config.steamcmdRoot, path.join(config.dataRoot, 'steamcmd'))
    assert.equal(config.nativeRuntimeDir, path.join(config.dataRoot, 'panel', 'runtime'))
    const expectedSteamcmdBin = process.platform === 'win32' ? 'steamcmd.exe' : 'steamcmd.sh'
    assert.equal(config.nativeSteamcmdPath, path.join(config.dataRoot, 'steamcmd', 'runtime', expectedSteamcmdBin))
  })

  it('supports BSP_DESKTOP_SHELL=1 with dynamic port 0 and BSP_DESKTOP_LAN_ACCESS=1 host/password rules', () => {
    clearDesktopOverrideEnv()
    process.env.BSP_RUNTIME_MODE = 'desktop'
    process.env.BSP_DESKTOP_SHELL = '1'

    const shellDefault = loadServerConfig()
    assert.equal(shellDefault.desktopShell, true)
    assert.equal(shellDefault.port, 0)

    process.env.SERVER_PORT = ''
    const shellEmptyPort = loadServerConfig()
    assert.equal(shellEmptyPort.port, 0)

    process.env.BSP_DESKTOP_LAN_ACCESS = '1'
    process.env.FORCE_PASSWORD_CHANGE = 'true'
    const lanConfig = loadServerConfig()
    assert.equal(lanConfig.desktopLanAccess, true)
    assert.equal(lanConfig.host, '0.0.0.0')
    assert.equal(lanConfig.forcePasswordChange, true)
  })

  it('allows SERVER_PORT=0 only in desktop mode and avoids coercing empty string to 0', () => {
    clearDesktopOverrideEnv()
    process.env.BSP_RUNTIME_MODE = 'desktop'
    process.env.SERVER_PORT = '0'
    assert.equal(loadServerConfig().port, 0)

    for (const mode of ['docker', 'native', 'embedded'] as const) {
      process.env.BSP_RUNTIME_MODE = mode
      process.env.SERVER_PORT = '0'
      assert.throws(() => loadServerConfig(), /SERVER_PORT=0/)
    }

    process.env.BSP_RUNTIME_MODE = 'docker'
    process.env.SERVER_PORT = ''
    assert.equal(loadServerConfig().port, 8888)
  })

  it('rejects guest login in desktop mode even when enabled in production', () => {
    assert.equal(resolveGuestLoginEnabled({
      requested: true,
      runtimeMode: 'desktop',
      mode: 'production',
      account: 'guest',
      adminUsername: 'superadmin',
    }), false)

    const reason = describeGuestLoginRejection({
      requested: true,
      runtimeMode: 'desktop',
      mode: 'production',
      account: 'guest',
      adminUsername: 'superadmin',
    })
    assert.match(reason, /桌面单机（Desktop）模式/)

    clearDesktopOverrideEnv()
    process.env.NODE_ENV = 'production'
    process.env.BSP_RUNTIME_MODE = 'desktop'
    process.env.BSP_GUEST_LOGIN_ENABLED = '1'
    const config = loadServerConfig()
    assert.equal(config.guestLoginRequested, true)
    assert.equal(config.guestLoginEnabled, false)
  })
})
