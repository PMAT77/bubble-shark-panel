import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { afterEach, describe, it } from 'node:test'
import { resolveMigrationsFolder } from '../system/db-restore-service'
import { closeDatabase, createGameInstance, getGameInstanceById, initDatabase, updateGameInstanceRuntime } from '../../shared/db'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { reconcileEmbeddedInstancesOnBoot, scheduleEmbeddedAutoStart } from './embedded-boot'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-embedded-boot-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await closeDatabase()
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('embedded-boot reconcile & autoStart', () => {
  it('silently resets stale running/installing instances without emitting critical exit events', async () => {
    const dir = makeTempDir()
    const dbPath = path.join(dir, 'test.sqlite')
    await initDatabase(dbPath, resolveMigrationsFolder(), { seedDevelopmentUsers: false })

    const runningInst = await createGameInstance({
      nodeId: 'local-node',
      name: 'running-before-reboot',
      gameCode: '343050',
      status: 'running',
      containerId: 'embedded:bsp-1-master',
      runtimePid: 12345,
      autoStart: true,
    })
    const installingInst = await createGameInstance({
      nodeId: 'local-node',
      name: 'installing-before-reboot',
      gameCode: '343050',
      status: 'installing',
    })
    await updateGameInstanceRuntime(runningInst.id, { runtimeStartedAt: new Date().toISOString() })

    const app = Fastify()
    const count = await reconcileEmbeddedInstancesOnBoot(app)
    assert.equal(count, 2)

    const afterRunning = await getGameInstanceById(runningInst.id)
    assert.equal(afterRunning?.status, 'stopped')
    assert.equal(afterRunning?.containerId, null)
    assert.equal(afterRunning?.runtimePid, null)
    assert.equal(afterRunning?.autoStart, true)

    const afterInstalling = await getGameInstanceById(installingInst.id)
    assert.equal(afterInstalling?.status, 'error')
    assert.equal(afterInstalling?.installLogStatus, 'failed')

    const logs = instanceConsoleLogStore.listLogs(runningInst.id)
    assert.ok(logs.some(line => line.text.includes('容器已重启，运行状态已重置')))
    await app.close()
  })

  it('staggers autoStart instances in order and skips memory_protection or disabled ones', async () => {
    const dir = makeTempDir()
    const dbPath = path.join(dir, 'test.sqlite')
    await initDatabase(dbPath, resolveMigrationsFolder(), { seedDevelopmentUsers: false })

    const first = await createGameInstance({
      nodeId: 'local-node',
      name: 'first',
      gameCode: '343050',
      status: 'stopped',
      installPath: path.join(dir, 'first'),
      autoStart: true,
    })
    await createGameInstance({
      nodeId: 'local-node',
      name: 'disabled',
      gameCode: '343050',
      status: 'stopped',
      installPath: path.join(dir, 'disabled'),
      autoStart: false,
    })
    const protectedInst = await createGameInstance({
      nodeId: 'local-node',
      name: 'protected',
      gameCode: '343050',
      status: 'stopped',
      installPath: path.join(dir, 'protected'),
      autoStart: true,
    })
    await updateGameInstanceRuntime(protectedInst.id, { runtimeFailureKind: 'memory_protection' })
    const second = await createGameInstance({
      nodeId: 'local-node',
      name: 'second',
      gameCode: '343050',
      status: 'stopped',
      installPath: path.join(dir, 'second'),
      autoStart: true,
    })

    const app = Fastify()
    const startedOrder: string[] = []
    await scheduleEmbeddedAutoStart(app, {
      isReadyToStart: () => true,
      staggerMs: 10,
      startOne: async (inst) => {
        startedOrder.push(inst.id)
        return { ok: true, taskId: `task-${inst.id}` }
      },
      waitForTask: async () => ({ status: 'success' }),
    })

    assert.deepEqual(startedOrder, [first.id, second.id])
    await app.close()
  })
})
