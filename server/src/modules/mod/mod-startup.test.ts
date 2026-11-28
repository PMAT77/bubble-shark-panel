import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import Fastify from 'fastify'
import { DST_APP_ID } from '../../infra/game-adapter/dst/constants'
import { closeDatabase, createGameInstance, getInstanceModByWorkshopId, initDatabase, upsertInstanceMod } from '../../shared/db/index'
import { markInstanceContentCleanupPending } from '../../shared/instance-content/operation'
import { registerModModule } from './index'
import { reconcileInstanceModReadiness } from './mod-readiness-service'

it('starts the panel and calibrates other instances when install cleanup is pending', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-mod-startup-'))
  const app = Fastify()
  const blockedId = 'cleanup-pending'
  const healthyId = 'healthy'
  t.after(async () => {
    await app.close()
    markInstanceContentCleanupPending(blockedId, false)
    closeDatabase()
    fs.rmSync(root, { recursive: true, force: true })
  })

  await initDatabase(path.join(root, 'db.sqlite'), path.resolve('server/drizzle'), { seedDevelopmentUsers: false })
  for (const id of [blockedId, healthyId]) {
    const installPath = path.join(root, id)
    fs.mkdirSync(installPath)
    await createGameInstance({ id, nodeId: 'local-node', name: id, gameCode: DST_APP_ID, installPath })
    await upsertInstanceMod({ instanceId: id, workshopId: '123', name: 'Fixture mod', enabled: true, loadOrder: 0 })
  }
  markInstanceContentCleanupPending(blockedId, true)
  registerModModule(app)

  await app.ready()

  assert.equal((await getInstanceModByWorkshopId(blockedId, '123'))?.installStatus, 'ready')
  assert.equal((await getInstanceModByWorkshopId(healthyId, '123'))?.installStatus, 'pending')
  await assert.rejects(
    reconcileInstanceModReadiness({ instanceId: blockedId, installPath: path.join(root, blockedId) }),
    /安装任务清理未完成/,
  )
})
