import type { LocationQueryRaw, RouteLocationRaw } from 'vue-router'
import { isDesktopShell } from '@/utils/desktop-bridge'
import { DESKTOP_PATHS, desktopModDetailLocation, desktopWorldLocation } from '@/views/desktop/desktop-routes'
import { FRONTEND_ROUTE_PATHS } from '../../shared/constants/frontend-routes'

/** 与后端 menu-routes、auth 动态路由 name 保持一致 */
export const ROUTE_NAMES = {
  consoleMonitor: 'consoleMonitor',
  nodeInstance: 'nodeInstance',
  nodeInstanceDetail: 'nodeInstanceDetail',
  nodeInstanceConsole: 'nodeInstanceConsole',
  dstRoomList: 'dstRoomList',
  dstRoomSettings: 'dstRoomSettings',
  dstLobby: 'dstLobby',
  dstPlayerList: 'dstPlayerList',
  dstPlayerManage: 'dstPlayerManage',
  dstWorldList: 'dstWorldList',
  dstWorldSettings: 'dstWorldSettings',
  dstModList: 'dstModList',
  dstModDetail: 'dstModDetail',
  opsBackups: 'opsBackups',
  opsSchedules: 'opsSchedules',
  // 系统设置：通知渠道是设置页的页内 tab，`systemNotify` 只用于旧地址 `/system/notify` 的重定向
  systemSettings: 'systemSettings',
  systemCommercial: 'systemCommercial',
  systemPlugins: 'systemPlugins',
  systemNotify: 'systemNotify',
} as const

export { FRONTEND_ROUTE_PATHS }

export function routeToConsoleMonitor(): RouteLocationRaw {
  if (isDesktopShell()) {
    return { path: DESKTOP_PATHS.gallery }
  }
  return { name: ROUTE_NAMES.consoleMonitor }
}

export function routeToNodeInstance(): RouteLocationRaw {
  if (isDesktopShell()) {
    return { path: DESKTOP_PATHS.gallery }
  }
  return { name: ROUTE_NAMES.nodeInstance }
}

export type InstanceDetailTab = 'overview' | 'files' | 'migration'

export function routeToInstanceDetail(instanceId: string, tab?: InstanceDetailTab): RouteLocationRaw {
  if (isDesktopShell()) {
    return desktopWorldLocation(instanceId, 'overview', tab ? { tab } : undefined)
  }
  return { name: ROUTE_NAMES.nodeInstanceDetail, params: { instanceId }, ...(tab ? { query: { tab } } : {}) }
}

export function routeToInstanceConsole(instanceId: string): RouteLocationRaw {
  if (isDesktopShell()) {
    return desktopWorldLocation(instanceId, 'console')
  }
  return { name: ROUTE_NAMES.nodeInstanceConsole, params: { instanceId } }
}

export function routeToDstRoomList(): RouteLocationRaw {
  if (isDesktopShell()) {
    return { path: DESKTOP_PATHS.gallery }
  }
  return { name: ROUTE_NAMES.dstRoomList }
}

export function routeToDstRoomSettings(instanceId: string): RouteLocationRaw {
  if (isDesktopShell()) {
    return desktopWorldLocation(instanceId, 'room')
  }
  return { name: ROUTE_NAMES.dstRoomSettings, params: { instanceId } }
}

export function routeToDstLobby(): RouteLocationRaw {
  if (isDesktopShell()) {
    return { path: DESKTOP_PATHS.lobby }
  }
  return { name: ROUTE_NAMES.dstLobby }
}

export function routeToDstPlayerList(): RouteLocationRaw {
  if (isDesktopShell()) {
    return { path: DESKTOP_PATHS.gallery }
  }
  return { name: ROUTE_NAMES.dstPlayerList }
}

export function routeToDstPlayerManage(instanceId: string): RouteLocationRaw {
  if (isDesktopShell()) {
    return desktopWorldLocation(instanceId, 'players')
  }
  return { name: ROUTE_NAMES.dstPlayerManage, params: { instanceId } }
}

export function routeToDstWorldList(): RouteLocationRaw {
  if (isDesktopShell()) {
    return { path: DESKTOP_PATHS.gallery }
  }
  return { name: ROUTE_NAMES.dstWorldList }
}

export function routeToDstWorldSettings(
  instanceId: string,
  query?: Record<string, string>,
): RouteLocationRaw {
  if (isDesktopShell()) {
    return desktopWorldLocation(instanceId, 'worlds', query)
  }
  return { name: ROUTE_NAMES.dstWorldSettings, params: { instanceId }, query }
}

export function routeToDstModList(instanceId?: string, tab?: 'market' | 'subscribed'): RouteLocationRaw {
  if (isDesktopShell()) {
    if (instanceId) {
      return desktopWorldLocation(instanceId, 'mods', tab ? { tab } : undefined)
    }
    return { path: DESKTOP_PATHS.entry }
  }
  return { name: ROUTE_NAMES.dstModList, query: { ...(instanceId ? { instanceId } : {}), ...(tab ? { tab } : {}) } }
}

export function routeToDstModDetail(workshopId: string, instanceId: string): RouteLocationRaw {
  if (isDesktopShell()) {
    return desktopModDetailLocation(instanceId, workshopId)
  }
  return {
    name: ROUTE_NAMES.dstModDetail,
    params: { workshopId },
    query: { instanceId },
  }
}

/** 传 instanceId 时备份页会预选该实例（实例详情 →「查看本实例的备份」），传 sub='snapshots' 直达存档点与回档 */
export function routeToOpsBackups(instanceId?: string, sub?: 'backups' | 'snapshots'): RouteLocationRaw {
  if (isDesktopShell()) {
    if (instanceId && instanceId !== 'panel-db') {
      return desktopWorldLocation(instanceId, 'backups', { sub: sub ?? 'backups' })
    }
    return { path: DESKTOP_PATHS.entry }
  }
  const query: LocationQueryRaw = {}
  if (instanceId) query.instanceId = instanceId
  if (sub && sub !== 'backups') query.sub = sub
  return Object.keys(query).length > 0
    ? { name: ROUTE_NAMES.opsBackups, query }
    : { name: ROUTE_NAMES.opsBackups }
}

export function routeToOpsSchedules(instanceId?: string, query?: LocationQueryRaw): RouteLocationRaw {
  if (isDesktopShell()) {
    if (instanceId && instanceId !== 'panel-db') {
      return desktopWorldLocation(instanceId, 'backups', { ...query, sub: 'schedules' })
    }
    return { path: DESKTOP_PATHS.entry }
  }
  return {
    name: ROUTE_NAMES.opsSchedules,
    ...(query && Object.keys(query).length > 0 ? { query } : {}),
  }
}
