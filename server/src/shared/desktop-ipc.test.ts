import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { closeDatabase, findUserByToken, initDatabase } from './db/index'
import {
  applyRuntimeProxyEnv,
  createDesktopIpcBridge,
  issueDesktopAdminSession,
  type DesktopParentPort,
} from './desktop-ipc'

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-desktop-ipc-'))
const dbFilePath = path.join(workDir, 'panel.sqlite')
const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../drizzle')

class MockParentPort implements DesktopParentPort {
  readonly sent: unknown[] = []
  private readonly listeners = new Set<(event: unknown) => void>()

  postMessage(message: unknown): void {
    this.sent.push(message)
  }

  on(_event: 'message', listener: (event: unknown) => void): void {
    this.listeners.add(listener)
  }

  off(_event: 'message', listener: (event: unknown) => void): void {
    this.listeners.delete(listener)
  }

  emitIncoming(data: unknown): void {
    for (const listener of this.listeners) {
      listener({ data })
    }
  }
}

before(async () => {
  await initDatabase(dbFilePath, migrationsFolder, {
    adminUsername: 'superadmin',
    adminPassword: '123456',
    seedDevelopmentUsers: false,
  })
})

after(async () => {
  await closeDatabase()
  fs.rmSync(workDir, { recursive: true, force: true })
})

describe('desktop-ipc', () => {
  it('stays inactive when runtimeMode is not desktop or parentPort is missing', () => {
    const port = new MockParentPort()
    const nonDesktop = createDesktopIpcBridge({
      runtimeMode: 'docker',
      parentPort: port,
      onShutdown: () => {},
      onStopInstance: () => {},
      resolveInstanceName: async id => id,
    })
    assert.equal(nonDesktop.active, false)

    const noPort = createDesktopIpcBridge({
      runtimeMode: 'desktop',
      parentPort: null,
      onShutdown: () => {},
      onStopInstance: () => {},
      resolveInstanceName: async id => id,
    })
    assert.equal(noPort.active, false)
  })

  it('issues real auth_sessions tokens and dispatches ready/runtime-activity/shutdown/proxy/stop messages', async () => {
    const port = new MockParentPort()
    const events: string[] = []
    const bridge = createDesktopIpcBridge({
      runtimeMode: 'desktop',
      parentPort: port,
      onShutdown: async (timeoutMs) => {
        events.push(`shutdown:${timeoutMs ?? 'default'}`)
      },
      onStopInstance: async (instanceId) => {
        events.push(`stop:${instanceId}`)
      },
      resolveInstanceName: async id => `世界-${id}`,
    })
    assert.equal(bridge.active, true)

    const session = await issueDesktopAdminSession('superadmin')
    assert.equal(session.account, 'superadmin')
    assert.equal(session.mustChangePassword, false)
    assert.ok(session.token.startsWith('atk_'))
    assert.ok(session.refreshToken.startsWith('rtk_'))

    const authedUser = await findUserByToken(session.token)
    assert.equal(authedUser?.account, 'superadmin')

    bridge.notifyReady({
      host: '127.0.0.1',
      port: 49200,
      lanAccessEnabled: false,
      dataRoot: 'D:\\BubbleSharkData',
      session,
    })
    await bridge.notifyRuntimeActivity([
      { instanceId: 'inst-1', shards: ['master', 'caves'], runningShardCount: 2 },
    ])

    const env: NodeJS.ProcessEnv = {}
    applyRuntimeProxyEnv({ httpProxy: 'http://127.0.0.1:7890', httpsProxy: 'http://127.0.0.1:7890', noProxy: 'localhost' }, env)
    assert.equal(env.BSP_STEAM_HTTPS_PROXY, 'http://127.0.0.1:7890')
    assert.equal(env.BSP_STEAMCMD_HTTP_PROXY, 'http://127.0.0.1:7890')
    assert.equal(env.NO_PROXY, 'localhost')

    port.emitIncoming({ type: 'stop-instance', instanceId: 'inst-1' })
    port.emitIncoming({ type: 'shutdown', timeoutMs: 20_000 })
    const customInstancesRoot = path.join(workDir, 'custom-worlds')
    const prevInstancesEnv = process.env.BSP_INSTANCES_ROOT
    try {
      port.emitIncoming({ type: 'update-instances-root', instancesRoot: customInstancesRoot })
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(process.env.BSP_INSTANCES_ROOT, path.resolve(customInstancesRoot))
      assert.equal(fs.existsSync(customInstancesRoot), true)
    }
    finally {
      if (prevInstancesEnv === undefined) delete process.env.BSP_INSTANCES_ROOT
      else process.env.BSP_INSTANCES_ROOT = prevInstancesEnv
    }

    assert.deepEqual(events, ['stop:inst-1', 'shutdown:20000'])
    bridge.notifyShutdownComplete()
    bridge.notifyFatalError('boom')
    bridge.dispose()

    assert.equal((port.sent[0] as { type: string }).type, 'ready')
    assert.deepEqual(port.sent[1], {
      type: 'runtime-activity',
      runningInstanceCount: 1,
      runningInstances: [{
        instanceId: 'inst-1',
        instanceName: '世界-inst-1',
        shards: ['master', 'caves'],
        runningShardCount: 2,
      }],
    })
    assert.deepEqual(port.sent[2], { type: 'shutdown-complete' })
    assert.deepEqual(port.sent[3], { type: 'fatal-error', message: 'boom' })
  })
})
