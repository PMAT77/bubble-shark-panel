import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import type Docker from 'dockerode'
import {
  isInstallPathUnderInstancesRoot,
  isPosixAbsolutePath,
  isRunningInContainer,
  PANEL_VOLUME_BIND_RESOLUTION_ERROR,
  resolveHostInstanceDirFromMountSource,
  resolveInstanceContainerBind,
  resolveRelativeInstanceDir,
  resolveSteamcmdInstallBind,
  shouldRejectDirectBindFallback,
  shouldUseDirectHostBind,
} from './steamcmd-install-bind.ts'

describe('isRunningInContainer', () => {
  it('returns true when /.dockerenv exists', () => {
    assert.equal(isRunningInContainer({
      existsSync: target => target === '/.dockerenv',
      readFileSync: () => '',
    }), true)
  })

  it('returns true when /run/.containerenv exists', () => {
    assert.equal(isRunningInContainer({
      existsSync: target => target === '/run/.containerenv',
      readFileSync: () => '',
    }), true)
  })

  it('returns true when /proc/1/cgroup contains container markers', () => {
    assert.equal(isRunningInContainer({
      existsSync: () => false,
      readFileSync: () => '0::/docker/abcdef123456\n',
    }), true)
  })

  it('returns false on host machines without container markers', () => {
    assert.equal(isRunningInContainer({
      existsSync: () => false,
      readFileSync: () => '0::/init.scope\n',
    }), false)
  })

  it('returns false when reading /proc/1/cgroup throws', () => {
    assert.equal(isRunningInContainer({
      existsSync: () => false,
      readFileSync: () => {
        throw new Error('ENOENT')
      },
    }), false)
  })
})

describe('isInstallPathUnderInstancesRoot', () => {
  it('matches instance directory under instances root', () => {
    const root = '/var/lib/bubblesharkpanel/instances'
    const install = '/var/lib/bubblesharkpanel/instances/f9ab99f7-2dea-4693-acd7-787bb265d07b'
    assert.equal(isInstallPathUnderInstancesRoot(install, root), true)
  })

  it('rejects unrelated paths', () => {
    assert.equal(
      isInstallPathUnderInstancesRoot('/opt/games/dst', '/var/lib/bubblesharkpanel/instances'),
      false,
    )
  })
})

describe('shouldUseDirectHostBind', () => {
  it('uses direct bind for Windows install paths even under instances root', () => {
    const root = 'D:\\WorkStation\\bubblesharkpanel\\server\\data\\instances'
    const install = `${root}\\instance-id`
    assert.equal(shouldUseDirectHostBind(install, root, true), true)
  })

  it('uses direct bind for paths outside instances root', () => {
    assert.equal(
      shouldUseDirectHostBind('/opt/games/dst', '/var/lib/bubblesharkpanel/instances', true),
      true,
    )
  })

  it('uses direct bind for Linux host paths under instances root when not in container', () => {
    const root = '/home/dev/code/bubble-shark-panel/data/dev-docker/instances'
    const install = `${root}/instance-id`
    assert.equal(shouldUseDirectHostBind(install, root, false), true)
  })

  it('does not force direct bind for POSIX paths under instances root inside container', () => {
    const root = '/var/lib/bubblesharkpanel/instances'
    const install = `${root}/instance-id`
    assert.equal(shouldUseDirectHostBind(install, root, true), false)
  })
})

describe('shouldRejectDirectBindFallback', () => {
  it('rejects silent fallback for POSIX paths under instances root inside container', () => {
    const root = '/var/lib/bubblesharkpanel/instances'
    const install = `${root}/instance-id`
    assert.equal(shouldRejectDirectBindFallback(install, root, true), true)
  })

  it('allows direct bind for POSIX paths under instances root on Linux host', () => {
    const root = '/home/dev/code/bubble-shark-panel/data/dev-docker/instances'
    const install = `${root}/instance-id`
    assert.equal(shouldRejectDirectBindFallback(install, root, false), false)
  })

  it('allows fallback for Windows paths', () => {
    const root = 'D:\\data\\instances'
    const install = `${root}\\instance-id`
    assert.equal(shouldRejectDirectBindFallback(install, root, true), false)
  })
})

describe('isPosixAbsolutePath', () => {
  it('detects POSIX absolute paths', () => {
    assert.equal(isPosixAbsolutePath('/var/lib/bubblesharkpanel/instances/x'), true)
    assert.equal(isPosixAbsolutePath('D:\\data\\instances\\x'), false)
  })
})

describe('resolveRelativeInstanceDir', () => {
  it('returns instance id segment under instances root', () => {
    const root = '/var/lib/bubblesharkpanel/instances'
    const install = `${root}/ea0d5fdf-ac51-4ad4-a684-ba861b019d08`
    assert.equal(resolveRelativeInstanceDir(install, root), 'ea0d5fdf-ac51-4ad4-a684-ba861b019d08')
  })

  it('rejects paths outside instances root', () => {
    assert.equal(resolveRelativeInstanceDir('/opt/dst', '/var/lib/bubblesharkpanel/instances'), null)
  })
})

describe('resolveHostInstanceDirFromMountSource', () => {
  it('joins volume mountpoint with relative instance dir', () => {
    assert.equal(
      resolveHostInstanceDirFromMountSource('/var/lib/docker/volumes/bsp-instances/_data', 'instance-a'),
      path.join('/var/lib/docker/volumes/bsp-instances/_data', 'instance-a'),
    )
  })
})

describe('resolveSteamcmdInstallBind & resolveInstanceContainerBind', () => {
  const root = '/home/dev/code/bubble-shark-panel/data/dev-docker/instances'
  const install = `${root}/instance-1`

  it('uses direct bind without inspecting panel container when running on Linux host', async () => {
    let inspected = false
    const docker = {
      getContainer: () => {
        inspected = true
        return { inspect: async () => ({}) }
      },
    } as unknown as Docker

    const steamcmdPlan = await resolveSteamcmdInstallBind(docker, install, root, { inContainer: false })
    assert.equal(inspected, false)
    assert.deepEqual(steamcmdPlan, {
      hostBinds: [`${install}:/game`],
      containerInstallPath: '/game',
      mode: 'direct',
      error: undefined,
    })

    const instancePlan = await resolveInstanceContainerBind(docker, install, root, { inContainer: false })
    assert.equal(inspected, false)
    assert.deepEqual(instancePlan, {
      hostBinds: [`${install}:/game`],
      containerGameRoot: '/game',
      mode: 'direct',
      error: undefined,
    })
  })

  it('rejects direct bind fallback when running in container and panel inspect fails', async () => {
    const prevPanelName = process.env.BSP_PANEL_CONTAINER_NAME
    process.env.BSP_PANEL_CONTAINER_NAME = 'bubblesharkpanel-panel'
    try {
      const docker = {
        getContainer: () => ({
          inspect: async () => {
            throw new Error('No such container')
          },
        }),
      } as unknown as Docker

      const steamcmdPlan = await resolveSteamcmdInstallBind(docker, install, root, { inContainer: true })
      assert.equal(steamcmdPlan.error, PANEL_VOLUME_BIND_RESOLUTION_ERROR)
      assert.deepEqual(steamcmdPlan.hostBinds, [])

      const instancePlan = await resolveInstanceContainerBind(docker, install, root, { inContainer: true })
      assert.equal(instancePlan.error, PANEL_VOLUME_BIND_RESOLUTION_ERROR)
      assert.deepEqual(instancePlan.hostBinds, [])
    }
    finally {
      if (prevPanelName === undefined) delete process.env.BSP_PANEL_CONTAINER_NAME
      else process.env.BSP_PANEL_CONTAINER_NAME = prevPanelName
    }
  })

  it('resolves instances-bind host path when running in container with matching bind mount', async () => {
    const prevPanelName = process.env.BSP_PANEL_CONTAINER_NAME
    process.env.BSP_PANEL_CONTAINER_NAME = 'bubblesharkpanel-panel'
    try {
      const containerRoot = '/var/lib/bubblesharkpanel/instances'
      const containerInstall = `${containerRoot}/instance-1`
      const hostRoot = '/srv/bsp/instances'
      const docker = {
        getContainer: () => ({
          inspect: async () => ({
            Mounts: [
              { Type: 'bind', Source: hostRoot, Destination: containerRoot },
            ],
          }),
        }),
      } as unknown as Docker

      const steamcmdPlan = await resolveSteamcmdInstallBind(docker, containerInstall, containerRoot, { inContainer: true })
      assert.deepEqual(steamcmdPlan, {
        hostBinds: [`${path.join(hostRoot, 'instance-1')}:/game`],
        containerInstallPath: '/game',
        mode: 'instances-bind',
      })

      const instancePlan = await resolveInstanceContainerBind(docker, containerInstall, containerRoot, { inContainer: true })
      assert.deepEqual(instancePlan, {
        hostBinds: [`${hostRoot}:${containerRoot}`],
        containerGameRoot: containerInstall,
        mode: 'instances-bind',
        error: undefined,
      })
    }
    finally {
      if (prevPanelName === undefined) delete process.env.BSP_PANEL_CONTAINER_NAME
      else process.env.BSP_PANEL_CONTAINER_NAME = prevPanelName
    }
  })
})
