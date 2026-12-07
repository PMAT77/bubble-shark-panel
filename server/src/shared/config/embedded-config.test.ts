import assert from 'node:assert/strict'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  describeGuestLoginRejection,
  isDirectProcessRuntimeMode,
  loadServerConfig,
  resolveGuestLoginEnabled,
} from './index'
import { resolveSteamcmdInstallMaxAttempts } from './steamcmd'

const SAVED_ENV = { ...process.env }

function resetEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in SAVED_ENV)) {
      delete process.env[key]
    }
  }
  Object.assign(process.env, SAVED_ENV)
}

describe('embedded server config & BSP_DATA_ROOT', () => {
  afterEach(() => {
    resetEnv()
  })

  it('derives all embedded paths from BSP_DATA_ROOT while keeping explicit overrides higher priority', () => {
    process.env.BSP_RUNTIME_MODE = 'embedded'
    process.env.BSP_DATA_ROOT = '/tmp/bsp-nas-data'
    delete process.env.DB_PATH
    delete process.env.SERVER_LOG_DIR
    delete process.env.BSP_INSTANCES_ROOT
    delete process.env.BSP_BACKUPS_ROOT
    delete process.env.BSP_STEAMCMD_ROOT
    delete process.env.BSP_NATIVE_RUNTIME_DIR
    delete process.env.BSP_NATIVE_STEAMCMD_PATH
    delete process.env.SERVER_HOST

    const config = loadServerConfig()
    assert.equal(config.runtimeMode, 'embedded')
    assert.equal(config.host, '::')
    assert.equal(config.dataRoot, path.resolve('/tmp/bsp-nas-data'))
    assert.equal(config.dbPath, path.resolve('/tmp/bsp-nas-data/panel/bubblesharkpanel.sqlite'))
    assert.equal(config.logDir, path.resolve('/tmp/bsp-nas-data/logs'))
    assert.equal(config.instancesRoot, path.resolve('/tmp/bsp-nas-data/instances'))
    assert.equal(config.backupsRoot, path.resolve('/tmp/bsp-nas-data/backups'))
    assert.equal(config.steamcmdRoot, path.resolve('/tmp/bsp-nas-data/steamcmd'))
    assert.equal(config.nativeRuntimeDir, path.resolve('/tmp/bsp-nas-data/panel/runtime'))
    assert.equal(config.nativeSteamcmdPath, path.resolve('/tmp/bsp-nas-data/steamcmd/runtime/steamcmd.sh'))

    process.env.DB_PATH = '/tmp/override/custom.sqlite'
    process.env.SERVER_HOST = '0.0.0.0'
    const overridden = loadServerConfig()
    assert.equal(overridden.dbPath, path.resolve('/tmp/override/custom.sqlite'))
    assert.equal(overridden.host, '0.0.0.0')
  })

  it('defaults embedded BSP_DATA_ROOT to /data when omitted', () => {
    process.env.BSP_RUNTIME_MODE = 'embedded'
    delete process.env.BSP_DATA_ROOT
    delete process.env.DB_PATH
    const config = loadServerConfig()
    assert.equal(config.dataRoot, path.resolve('/data'))
    assert.equal(config.dbPath, path.resolve('/data/panel/bubblesharkpanel.sqlite'))
  })

  it('identifies direct-process runtime modes and respects guest login gates', () => {
    assert.equal(isDirectProcessRuntimeMode('docker'), false)
    assert.equal(isDirectProcessRuntimeMode('native'), true)
    assert.equal(isDirectProcessRuntimeMode('embedded'), true)

    assert.equal(resolveGuestLoginEnabled({
      requested: true,
      runtimeMode: 'embedded',
      mode: 'production',
      account: 'guest',
      adminUsername: 'superadmin',
    }), true)
    assert.equal(resolveGuestLoginEnabled({
      requested: true,
      runtimeMode: 'docker',
      mode: 'production',
      account: 'guest',
      adminUsername: 'superadmin',
    }), false)
    assert.match(describeGuestLoginRejection({
      requested: true,
      runtimeMode: 'docker',
      mode: 'production',
      account: 'guest',
      adminUsername: 'superadmin',
    }), /Native 或 Embedded/)
  })

  it('bumps default steamcmd install attempts to 8 when BSP_NETWORK_PROFILE=cn', () => {
    delete process.env.BSP_STEAMCMD_INSTALL_MAX_ATTEMPTS
    process.env.BSP_NETWORK_PROFILE = 'cn'
    assert.equal(resolveSteamcmdInstallMaxAttempts(), 8)
    process.env.BSP_STEAMCMD_INSTALL_MAX_ATTEMPTS = '3'
    assert.equal(resolveSteamcmdInstallMaxAttempts(), 3)
  })
})
