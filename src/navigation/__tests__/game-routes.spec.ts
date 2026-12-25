import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ROUTE_NAMES,
  routeToConsoleMonitor,
  routeToDstModDetail,
  routeToDstModList,
  routeToDstPlayerList,
  routeToDstPlayerManage,
  routeToDstRoomList,
  routeToDstRoomSettings,
  routeToDstWorldList,
  routeToDstWorldSettings,
  routeToInstanceConsole,
  routeToInstanceDetail,
  routeToNodeInstance,
  routeToOpsBackups,
  routeToOpsSchedules,
} from '../game-routes'
import { DESKTOP_PATHS, DESKTOP_ROUTE_NAMES } from '@/views/desktop/desktop-routes'

describe('game-routes', () => {
  beforeEach(() => {
    delete window.bspDesktop
  })

  afterEach(() => {
    delete window.bspDesktop
  })

  it('returns standard Web routes when outside desktop shell', () => {
    expect(routeToConsoleMonitor()).toEqual({ name: ROUTE_NAMES.consoleMonitor })
    expect(routeToNodeInstance()).toEqual({ name: ROUTE_NAMES.nodeInstance })
    expect(routeToInstanceDetail('inst-1', 'files')).toEqual({
      name: ROUTE_NAMES.nodeInstanceDetail,
      params: { instanceId: 'inst-1' },
      query: { tab: 'files' },
    })
    expect(routeToInstanceConsole('inst-1')).toEqual({
      name: ROUTE_NAMES.nodeInstanceConsole,
      params: { instanceId: 'inst-1' },
    })
    expect(routeToDstRoomList()).toEqual({ name: ROUTE_NAMES.dstRoomList })
    expect(routeToDstRoomSettings('inst-1')).toEqual({
      name: ROUTE_NAMES.dstRoomSettings,
      params: { instanceId: 'inst-1' },
    })
    expect(routeToDstWorldList()).toEqual({ name: ROUTE_NAMES.dstWorldList })
    expect(routeToDstWorldSettings('inst-1', { tab: 'network' })).toEqual({
      name: ROUTE_NAMES.dstWorldSettings,
      params: { instanceId: 'inst-1' },
      query: { tab: 'network' },
    })
    expect(routeToDstPlayerList()).toEqual({ name: ROUTE_NAMES.dstPlayerList })
    expect(routeToDstPlayerManage('inst-1')).toEqual({
      name: ROUTE_NAMES.dstPlayerManage,
      params: { instanceId: 'inst-1' },
    })
    expect(routeToDstModList('inst-1', 'market')).toEqual({
      name: ROUTE_NAMES.dstModList,
      query: { instanceId: 'inst-1', tab: 'market' },
    })
    expect(routeToDstModDetail('378160973', 'inst-1')).toEqual({
      name: ROUTE_NAMES.dstModDetail,
      params: { workshopId: '378160973' },
      query: { instanceId: 'inst-1' },
    })
    expect(routeToOpsBackups('inst-1')).toEqual({
      name: ROUTE_NAMES.opsBackups,
      query: { instanceId: 'inst-1' },
    })
    expect(routeToOpsSchedules('inst-1', { taskId: 't-1' })).toEqual({
      name: ROUTE_NAMES.opsSchedules,
      query: { taskId: 't-1' },
    })
  })

  it('converges all game routes into single-layer desktop workbench when inside desktop shell', () => {
    window.bspDesktop = {
      version: '1.1.0',
      isPortable: false,
      consumeBootstrapSession: vi.fn(),
      pickAsciiDirectory: vi.fn(),
      pickOfflinePackage: vi.fn(),
      suggestDefaultDataRoot: vi.fn(),
      scanLocalKleiSaves: vi.fn(),
      openPathInExplorer: vi.fn(),
      openExternalUrl: vi.fn(),
      getSystemProxyStatus: vi.fn(),
      setFollowSystemProxy: vi.fn(),
      checkFirewallStatus: vi.fn(),
      configureFirewallWithUac: vi.fn(),
      restartBackend: vi.fn(),
      getUpdateStatus: vi.fn(),
      checkAppUpdate: vi.fn(),
      downloadAppUpdate: vi.fn(),
      cancelAppUpdateDownload: vi.fn(),
      quitAndInstallUpdate: vi.fn(),
      downloadAndInstallUpdate: vi.fn(),
      onUpdateStatusChange: vi.fn(() => () => {}),
      getDesktopPreferences: vi.fn(),
      updateDesktopPreferences: vi.fn(),
      inspectDataRoot: vi.fn(),
      discoverExistingDataRoots: vi.fn(),
      changeDataRoot: vi.fn(),
      getReleaseNotes: vi.fn(),
      markReleaseNotesSeen: vi.fn(),
      onOpenReleaseNotes: vi.fn(() => () => {}),
    }

    expect(routeToConsoleMonitor()).toEqual({ path: DESKTOP_PATHS.gallery })
    expect(routeToNodeInstance()).toEqual({ path: DESKTOP_PATHS.gallery })
    expect(routeToDstRoomList()).toEqual({ path: DESKTOP_PATHS.gallery })
    expect(routeToDstWorldList()).toEqual({ path: DESKTOP_PATHS.gallery })
    expect(routeToDstPlayerList()).toEqual({ path: DESKTOP_PATHS.gallery })

    expect(routeToInstanceDetail('inst-1', 'migration')).toEqual({
      name: DESKTOP_ROUTE_NAMES.worldOverview,
      params: { instanceId: 'inst-1' },
      query: { tab: 'migration' },
    })
    expect(routeToInstanceConsole('inst-1')).toEqual({
      name: DESKTOP_ROUTE_NAMES.worldConsole,
      params: { instanceId: 'inst-1' },
    })
    expect(routeToDstRoomSettings('inst-1')).toEqual({
      name: DESKTOP_ROUTE_NAMES.worldRoom,
      params: { instanceId: 'inst-1' },
    })
    expect(routeToDstWorldSettings('inst-1', { tab: 'network' })).toEqual({
      name: DESKTOP_ROUTE_NAMES.worldSettings,
      params: { instanceId: 'inst-1' },
      query: { tab: 'network' },
    })
    expect(routeToDstPlayerManage('inst-1')).toEqual({
      name: DESKTOP_ROUTE_NAMES.worldPlayers,
      params: { instanceId: 'inst-1' },
    })
    expect(routeToDstModList('inst-1', 'subscribed')).toEqual({
      name: DESKTOP_ROUTE_NAMES.worldMods,
      params: { instanceId: 'inst-1' },
      query: { tab: 'subscribed' },
    })
    expect(routeToDstModDetail('378160973', 'inst-1')).toEqual({
      name: DESKTOP_ROUTE_NAMES.worldModDetail,
      params: { instanceId: 'inst-1', workshopId: '378160973' },
    })
    expect(routeToOpsBackups('inst-1')).toEqual({
      name: DESKTOP_ROUTE_NAMES.worldBackups,
      params: { instanceId: 'inst-1' },
      query: { sub: 'backups' },
    })
    expect(routeToOpsSchedules('inst-1', { taskId: 't-1' })).toEqual({
      name: DESKTOP_ROUTE_NAMES.worldBackups,
      params: { instanceId: 'inst-1' },
      query: { taskId: 't-1', sub: 'schedules' },
    })
    expect(routeToOpsSchedules('panel-db', { taskId: 't-2' })).toEqual({
      path: DESKTOP_PATHS.entry,
    })
  })
})
