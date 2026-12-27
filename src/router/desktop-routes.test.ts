import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DESKTOP_PATHS,
  DESKTOP_ROUTE_NAMES,
  isConsoleRouteName,
  isDesktopRouteName,
  isDesktopWorldRouteName,
  isInstanceDetailRouteName,
  isWorldSettingsRouteName,
  mapWebLocationToDesktop,
  resolveDesktopWorldTabFromRouteName,
} from '../views/desktop/desktop-routes'

describe('desktop-routes helpers', () => {
  it('recognizes both web and desktop route names for shared pages', () => {
    assert.equal(isInstanceDetailRouteName('nodeInstanceDetail'), true)
    assert.equal(isInstanceDetailRouteName(DESKTOP_ROUTE_NAMES.worldOverview), true)
    assert.equal(isInstanceDetailRouteName('dstRoomSettings'), false)

    assert.equal(isWorldSettingsRouteName('dstWorldSettings'), true)
    assert.equal(isWorldSettingsRouteName(DESKTOP_ROUTE_NAMES.worldSettings), true)
    assert.equal(isWorldSettingsRouteName('nodeInstanceDetail'), false)

    assert.equal(isConsoleRouteName('nodeInstanceConsole'), true)
    assert.equal(isConsoleRouteName(DESKTOP_ROUTE_NAMES.worldConsole), true)
    assert.equal(isConsoleRouteName('nodeInstanceDetail'), false)

    assert.equal(isDesktopRouteName(DESKTOP_ROUTE_NAMES.gallery), true)
    assert.equal(isDesktopRouteName(DESKTOP_ROUTE_NAMES.lobby), true)
    assert.equal(isDesktopWorldRouteName(DESKTOP_ROUTE_NAMES.gallery), false)
    assert.equal(isDesktopWorldRouteName(DESKTOP_ROUTE_NAMES.lobby), false)
    assert.equal(isDesktopWorldRouteName(DESKTOP_ROUTE_NAMES.worldModDetail), true)
    assert.equal(resolveDesktopWorldTabFromRouteName(DESKTOP_ROUTE_NAMES.worldModDetail), 'mods')
  })

  it('maps escaped legacy web paths back into single-layer desktop workbench', () => {
    assert.deepEqual(
      mapWebLocationToDesktop({
        path: '/node/instance/detail/inst-1',
        name: 'nodeInstanceDetail',
        params: { instanceId: 'inst-1' },
        query: { tab: 'migration' },
      }),
      {
        name: DESKTOP_ROUTE_NAMES.worldOverview,
        params: { instanceId: 'inst-1' },
        query: { tab: 'migration' },
      },
    )

    assert.deepEqual(
      mapWebLocationToDesktop({
        path: '/games/dst/worlds/inst-1/settings',
        name: 'dstWorldSettings',
        params: { instanceId: 'inst-1' },
        query: { tab: 'network' },
      }),
      {
        name: DESKTOP_ROUTE_NAMES.worldSettings,
        params: { instanceId: 'inst-1' },
        query: { tab: 'network' },
      },
    )

    assert.deepEqual(
      mapWebLocationToDesktop({
        path: '/games/dst/mods/378160973/detail',
        name: 'dstModDetail',
        params: { workshopId: '378160973' },
        query: { instanceId: 'inst-1' },
      }),
      {
        name: DESKTOP_ROUTE_NAMES.worldModDetail,
        params: { instanceId: 'inst-1', workshopId: '378160973' },
      },
    )

    assert.deepEqual(
      mapWebLocationToDesktop({
        path: '/ops-schedule/schedules',
        name: 'opsSchedules',
        params: {},
        query: { instanceId: 'inst-1', taskId: 'task-9' },
      }),
      {
        name: DESKTOP_ROUTE_NAMES.worldBackups,
        params: { instanceId: 'inst-1' },
        query: { sub: 'schedules', taskId: 'task-9' },
      },
    )

    assert.deepEqual(
      mapWebLocationToDesktop({
        path: '/system/settings',
        name: 'systemSettings',
        params: {},
        query: {},
      }),
      { path: DESKTOP_PATHS.settings },
    )

    assert.deepEqual(
      mapWebLocationToDesktop({
        path: '/games/dst/lobby',
        name: 'dstLobby',
        params: {},
        query: {},
      }),
      { path: DESKTOP_PATHS.lobby },
    )

    assert.deepEqual(
      mapWebLocationToDesktop({
        path: '/games/dst/rooms',
        name: 'dstRoomList',
        params: {},
        query: {},
      }),
      { path: DESKTOP_PATHS.gallery },
    )

    assert.equal(
      mapWebLocationToDesktop({
        path: '/desktop/world/inst-1/overview',
        name: DESKTOP_ROUTE_NAMES.worldOverview,
        params: { instanceId: 'inst-1' },
        query: {},
      }),
      null,
    )
  })
})
