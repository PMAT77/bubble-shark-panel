import type { LocationQueryRaw, RouteLocationNormalized, RouteLocationRaw, RouteRecordNameGeneric } from 'vue-router'

export const DESKTOP_ROUTE_NAMES = {
  entry: 'desktopEntry',
  workbench: 'desktopWorkbench',
  worldRoot: 'desktopWorldRoot',
  worldOverview: 'desktopWorldOverview',
  worldSettings: 'desktopWorldSettings',
  worldRoom: 'desktopWorldRoom',
  worldMods: 'desktopWorldMods',
  worldModDetail: 'desktopWorldModDetail',
  worldPlayers: 'desktopWorldPlayers',
  worldConsole: 'desktopWorldConsole',
  worldBackups: 'desktopWorldBackups',
  gallery: 'desktopGallery',
  lobby: 'desktopLobby',
  tunnel: 'desktopTunnel',
  settings: 'desktopSettings',
  setup: 'desktopSetup',
} as const

export const DESKTOP_PATHS = {
  entry: '/desktop',
  gallery: '/desktop/gallery',
  lobby: '/desktop/lobby',
  tunnel: '/desktop/tunnel',
  settings: '/desktop/settings',
  setup: '/desktop/setup',
} as const

export type DesktopWorldTabKey =
  | 'overview'
  | 'worlds'
  | 'room'
  | 'mods'
  | 'players'
  | 'console'
  | 'backups'

export const DESKTOP_WORLD_TAB_ROUTE_MAP: Record<DesktopWorldTabKey, string> = {
  overview: DESKTOP_ROUTE_NAMES.worldOverview,
  worlds: DESKTOP_ROUTE_NAMES.worldSettings,
  room: DESKTOP_ROUTE_NAMES.worldRoom,
  mods: DESKTOP_ROUTE_NAMES.worldMods,
  players: DESKTOP_ROUTE_NAMES.worldPlayers,
  console: DESKTOP_ROUTE_NAMES.worldConsole,
  backups: DESKTOP_ROUTE_NAMES.worldBackups,
}

const DESKTOP_ROUTE_NAME_SET = new Set<string>(Object.values(DESKTOP_ROUTE_NAMES))

const DESKTOP_WORLD_ROUTE_NAME_SET = new Set<string>([
  DESKTOP_ROUTE_NAMES.worldRoot,
  DESKTOP_ROUTE_NAMES.worldOverview,
  DESKTOP_ROUTE_NAMES.worldSettings,
  DESKTOP_ROUTE_NAMES.worldRoom,
  DESKTOP_ROUTE_NAMES.worldMods,
  DESKTOP_ROUTE_NAMES.worldModDetail,
  DESKTOP_ROUTE_NAMES.worldPlayers,
  DESKTOP_ROUTE_NAMES.worldConsole,
  DESKTOP_ROUTE_NAMES.worldBackups,
])

export function isDesktopRouteName(name: RouteRecordNameGeneric): boolean {
  return typeof name === 'string' && DESKTOP_ROUTE_NAME_SET.has(name)
}

export function isDesktopWorldRouteName(name: RouteRecordNameGeneric): boolean {
  return typeof name === 'string' && DESKTOP_WORLD_ROUTE_NAME_SET.has(name)
}

export function isInstanceDetailRouteName(name: RouteRecordNameGeneric): boolean {
  return name === 'nodeInstanceDetail' || name === DESKTOP_ROUTE_NAMES.worldOverview
}

export function isWorldSettingsRouteName(name: RouteRecordNameGeneric): boolean {
  return name === 'dstWorldSettings' || name === DESKTOP_ROUTE_NAMES.worldSettings
}

export function isConsoleRouteName(name: RouteRecordNameGeneric): boolean {
  return name === 'nodeInstanceConsole' || name === DESKTOP_ROUTE_NAMES.worldConsole
}

export function resolveDesktopWorldTabFromRouteName(name: RouteRecordNameGeneric): DesktopWorldTabKey {
  switch (name) {
    case DESKTOP_ROUTE_NAMES.worldSettings:
      return 'worlds'
    case DESKTOP_ROUTE_NAMES.worldRoom:
      return 'room'
    case DESKTOP_ROUTE_NAMES.worldMods:
    case DESKTOP_ROUTE_NAMES.worldModDetail:
      return 'mods'
    case DESKTOP_ROUTE_NAMES.worldPlayers:
      return 'players'
    case DESKTOP_ROUTE_NAMES.worldConsole:
      return 'console'
    case DESKTOP_ROUTE_NAMES.worldBackups:
      return 'backups'
    case DESKTOP_ROUTE_NAMES.worldOverview:
    default:
      return 'overview'
  }
}

export function desktopWorldLocation(
  instanceId: string,
  tab: DesktopWorldTabKey = 'overview',
  query?: LocationQueryRaw,
): RouteLocationRaw {
  return {
    name: DESKTOP_WORLD_TAB_ROUTE_MAP[tab],
    params: { instanceId },
    ...(query && Object.keys(query).length > 0 ? { query } : {}),
  }
}

export function desktopModDetailLocation(instanceId: string, workshopId: string): RouteLocationRaw {
  return {
    name: DESKTOP_ROUTE_NAMES.worldModDetail,
    params: { instanceId, workshopId },
  }
}

function readQueryString(value: unknown): string {
  if (typeof value === 'string') {
    return value.trim()
  }
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0].trim()
  }
  return ''
}

/**
 * 桌面工作台防逃逸映射：将旧版 Web 路由或误跳路径映射回单层桌面工作台。
 * 返回 null 表示保持原导航（例如 `/desktop/*`、`/force-change-password`、`/reload`）。
 */
export function mapWebLocationToDesktop(
  to: Pick<RouteLocationNormalized, 'path' | 'name' | 'params' | 'query'>,
): RouteLocationRaw | null {
  if (to.path === DESKTOP_PATHS.entry || to.path.startsWith('/desktop/')) {
    return null
  }
  if (to.name === 'forceChangePassword' || to.name === 'reload') {
    return null
  }
  if (to.name === 'login' || to.name === 'home' || to.path === '/') {
    return { path: DESKTOP_PATHS.entry }
  }

  const paramInstanceId = typeof to.params.instanceId === 'string' ? to.params.instanceId.trim() : ''
  const queryInstanceId = readQueryString(to.query.instanceId)

  const detailMatch = to.path.match(/^\/node\/instance\/detail\/([^/]+)$/)
  if (to.name === 'nodeInstanceDetail' || detailMatch) {
    const id = paramInstanceId || detailMatch?.[1] || ''
    if (id) {
      const tab = readQueryString(to.query.tab)
      if (tab === 'commands') {
        return desktopWorldLocation(id, 'console')
      }
      return desktopWorldLocation(id, 'overview', tab ? { tab } : undefined)
    }
  }

  const consoleMatch = to.path.match(/^\/node\/instance\/console\/([^/]+)$/)
  if (to.name === 'nodeInstanceConsole' || consoleMatch) {
    const id = paramInstanceId || consoleMatch?.[1] || ''
    if (id) {
      return desktopWorldLocation(id, 'console')
    }
  }

  const roomMatch = to.path.match(/^\/games\/dst\/rooms\/([^/]+)\/settings$/)
  if (to.name === 'dstRoomSettings' || roomMatch) {
    const id = paramInstanceId || roomMatch?.[1] || ''
    if (id) {
      return desktopWorldLocation(id, 'room')
    }
  }

  const worldMatch = to.path.match(/^\/games\/dst\/worlds\/([^/]+)\/settings$/)
  if (to.name === 'dstWorldSettings' || worldMatch) {
    const id = paramInstanceId || worldMatch?.[1] || ''
    if (id) {
      const tab = readQueryString(to.query.tab)
      return desktopWorldLocation(id, 'worlds', tab ? { tab } : undefined)
    }
  }

  const playerMatch = to.path.match(/^\/games\/dst\/players\/([^/]+)\/manage$/)
  if (to.name === 'dstPlayerManage' || playerMatch) {
    const id = paramInstanceId || playerMatch?.[1] || ''
    if (id) {
      return desktopWorldLocation(id, 'players')
    }
  }

  const modDetailMatch = to.path.match(/^\/games\/dst\/mods\/([^/]+)\/detail$/)
  if (to.name === 'dstModDetail' || modDetailMatch) {
    const workshopId = (typeof to.params.workshopId === 'string' ? to.params.workshopId.trim() : '') || modDetailMatch?.[1] || ''
    if (workshopId && queryInstanceId) {
      return desktopModDetailLocation(queryInstanceId, workshopId)
    }
    return { path: DESKTOP_PATHS.entry }
  }

  if (to.name === 'dstModList' || to.path === '/games/dst/mods') {
    if (queryInstanceId) {
      const tab = readQueryString(to.query.tab)
      return desktopWorldLocation(queryInstanceId, 'mods', tab ? { tab } : undefined)
    }
    return { path: DESKTOP_PATHS.entry }
  }

  if (to.name === 'opsBackups' || to.path === '/ops/backups') {
    if (queryInstanceId && queryInstanceId !== 'panel-db') {
      const rawSub = readQueryString(to.query.sub)
      const sub = rawSub === 'snapshots' ? 'snapshots' : 'backups'
      return desktopWorldLocation(queryInstanceId, 'backups', { sub })
    }
    return { path: DESKTOP_PATHS.entry }
  }

  if (to.name === 'opsSchedules' || to.path === '/ops-schedule/schedules') {
    const taskId = readQueryString(to.query.taskId)
    if (queryInstanceId && queryInstanceId !== 'panel-db') {
      return desktopWorldLocation(queryInstanceId, 'backups', {
        sub: 'schedules',
        ...(taskId ? { taskId } : {}),
      })
    }
    return { path: DESKTOP_PATHS.entry }
  }

  if (to.name === 'dstLobby' || to.path === '/games/dst/lobby') {
    return { path: DESKTOP_PATHS.lobby }
  }

  if (
    to.name === 'consoleMonitor'
    || to.name === 'nodeInstance'
    || to.name === 'dstRoomList'
    || to.name === 'dstWorldList'
    || to.name === 'dstPlayerList'
    || to.path === '/console/monitor'
    || to.path === '/node/instance'
    || to.path === '/games/dst/rooms'
    || to.path === '/games/dst/worlds'
    || to.path === '/games/dst/players'
  ) {
    return { path: DESKTOP_PATHS.gallery }
  }

  if (
    to.name === 'systemSettings'
    || to.name === 'membersList'
    || to.name === 'roles'
    || to.name === 'systemCommercial'
    || to.name === 'systemPlugins'
    || to.path.startsWith('/system/')
  ) {
    return { path: DESKTOP_PATHS.settings }
  }

  return null
}
