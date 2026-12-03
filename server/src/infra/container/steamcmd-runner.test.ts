import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'
import { Readable } from 'node:stream'
import DockerClient from 'dockerode'
import { buildSteamcmdAppUpdateArgs, buildSteamcmdWorkshopDownloadArgs } from './steamcmd-args.ts'
import { withSteamcmdAppUpdateLock } from './steamcmd-app-update-queue.ts'
import { resolveSteamcmdContainerUser } from './steamcmd-container-user.ts'
import { runSteamcmdAppInfoInContainer } from './steamcmd-runner.ts'



describe('buildSteamcmdAppUpdateArgs', () => {

  it('places force_install_dir before login and updates target app only', () => {

    const args = buildSteamcmdAppUpdateArgs('/game', '343050', ['+login', 'anonymous'])

    const forceIdx = args.indexOf('+force_install_dir')

    const loginIdx = args.indexOf('+login')

    const appUpdateIdx = args.indexOf('+app_update')

    assert.ok(forceIdx >= 0)

    assert.ok(loginIdx >= 0)

    assert.ok(appUpdateIdx >= 0)

    assert.ok(forceIdx < loginIdx, `expected force_install_dir before login, got: ${args.join(' ')}`)

    assert.ok(loginIdx < appUpdateIdx, `expected login before app_update, got: ${args.join(' ')}`)

    assert.equal(args[forceIdx + 1], '/game')

    assert.equal(args[appUpdateIdx + 1], '343050')

    assert.equal(args.filter(item => item === '+app_update').length, 1)

    assert.ok(args.includes('linux'))

  })

  it('ignores legacy region options for both game and workshop commands', () => {
    const args = buildSteamcmdAppUpdateArgs('/game', '343050', ['+login', 'anonymous'], {
      downloadRegion: 'cn',
    })
    assert.deepEqual(args, buildSteamcmdAppUpdateArgs('/game', '343050', ['+login', 'anonymous']))
    const workshop = buildSteamcmdWorkshopDownloadArgs('/game', '322330', ['123'], ['+login', 'anonymous'], { downloadRegion: 'cn' })
    assert.deepEqual(workshop, buildSteamcmdWorkshopDownloadArgs('/game', '322330', ['123'], ['+login', 'anonymous']))
    assert.ok(workshop.indexOf('+force_install_dir') < workshop.indexOf('+login'))
    assert.ok(workshop.includes('validate'))
  })

})

describe('runSteamcmdAppInfoInContainer', () => {
  const prevMode = process.env.BSP_RUNTIME_MODE
  const prevCooldown = process.env.BSP_STEAMCMD_INTER_JOB_COOLDOWN_MS
  const prevCacheVolume = process.env.BSP_STEAMCMD_CACHE_VOLUME

  afterEach(() => {
    mock.restoreAll()
    if (prevMode === undefined) delete process.env.BSP_RUNTIME_MODE
    else process.env.BSP_RUNTIME_MODE = prevMode
    if (prevCooldown === undefined) delete process.env.BSP_STEAMCMD_INTER_JOB_COOLDOWN_MS
    else process.env.BSP_STEAMCMD_INTER_JOB_COOLDOWN_MS = prevCooldown
    if (prevCacheVolume === undefined) delete process.env.BSP_STEAMCMD_CACHE_VOLUME
    else process.env.BSP_STEAMCMD_CACHE_VOLUME = prevCacheVolume
  })

  it('serializes behind the global lock with container user and normalized job name', async () => {
    process.env.BSP_RUNTIME_MODE = 'docker'
    process.env.BSP_STEAMCMD_INTER_JOB_COOLDOWN_MS = '0'
    process.env.BSP_STEAMCMD_CACHE_VOLUME = 'off'
    const created: DockerClient.ContainerCreateOptions[] = []
    let releaseLock!: () => void
    const active = withSteamcmdAppUpdateLock('active-update', () => new Promise<void>(resolve => { releaseLock = resolve }))

    const container = {
      start: async () => {},
      wait: async () => ({ StatusCode: 0 }),
      logs: async () => {
        const text = Buffer.from('"343050" { "branches" { "public" { "buildid" "1" } } }\n')
        const header = Buffer.alloc(8)
        header[0] = 1
        header.writeUInt32BE(text.length, 4)
        return Readable.from([Buffer.concat([header, text])])
      },
      inspect: async () => ({ State: { Running: false, OOMKilled: false } }),
      kill: async () => {},
      remove: async () => {},
    }
    mock.method(DockerClient.prototype, 'listContainers', async () => [])
    mock.method(DockerClient.prototype, 'getContainer', () => container)
    mock.method(DockerClient.prototype, 'createContainer', async (opts: DockerClient.ContainerCreateOptions) => {
      created.push(opts)
      return container
    })

    const queryPromise = runSteamcmdAppInfoInContainer('343050')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(created.length, 0)

    releaseLock()
    await active
    const result = await queryPromise
    assert.equal(result.ok, true)
    assert.equal(created.length, 1)
    assert.equal(created[0]?.User, resolveSteamcmdContainerUser())
    assert.match(created[0]?.name ?? '', /^bsp-steamcmd-app-info-343050-/)
  })
})


