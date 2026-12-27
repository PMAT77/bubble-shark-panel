import type { RouteRecordMainRaw } from '@fantastic-admin/types'
import type { RouteRecordRaw } from 'vue-router'
import pinia from '@/store'
import { STARTUP_RECOVERY_ROUTE_NAME } from './startup-recovery'
import { DESKTOP_PATHS, DESKTOP_ROUTE_NAMES } from '@/views/desktop/desktop-routes'
import { FRONTEND_ROUTE_PATHS } from '../../shared/constants/frontend-routes'

/** 旧路径重定向（书签/外链兼容） */
const legacyRouteRedirects: RouteRecordRaw[] = [
  { path: '/cluster', redirect: '/games/dst/rooms' },
  { path: '/cluster/list', redirect: '/games/dst/rooms' },
  {
    path: '/cluster/settings/:instanceId',
    redirect: to => ({
      path: `/games/dst/rooms/${String(to.params.instanceId)}/settings`,
    }),
  },
  { path: '/cluster/shard-list', redirect: '/games/dst/worlds' },
  {
    path: '/cluster/shard-settings/:instanceId',
    redirect: to => ({
      path: `/games/dst/worlds/${String(to.params.instanceId)}/settings`,
    }),
  },
  /**
   * 菜单重排后的旧地址（书签、CHANGELOG 与历史文档里的链接都指向它们）：
   * 通知渠道是设置页的页内 tab，「插件」与「商业支持与 Pro」升级为一级菜单。
   * `?tab=notify` 只在设置页挂载时被读取一次，随后由页面自己把地址栏抹干净。
   */
  {
    path: '/system/notify',
    redirect: to => ({
      path: FRONTEND_ROUTE_PATHS.systemSettings,
      query: { ...to.query, tab: 'notify' },
    }),
  },
  { path: '/system/plugins', redirect: FRONTEND_ROUTE_PATHS.plugins },
  { path: '/system/commercial', redirect: FRONTEND_ROUTE_PATHS.commercial },
]

// 固定路由（默认路由）
const constantRoutes: RouteRecordRaw[] = [
  ...legacyRouteRedirects,
  {
    path: '/login',
    name: 'login',
    component: () => import('@/views/login.vue'),
    meta: {
      title: '登录',
    },
  },
  {
    path: '/force-change-password',
    name: 'forceChangePassword',
    component: () => import('@/views/force-change-password.vue'),
    meta: {
      title: '修改初始密码',
    },
  },
  {
    path: '/startup-recovery',
    name: STARTUP_RECOVERY_ROUTE_NAME,
    component: () => import('@/views/startup-recovery.vue'),
    meta: {
      title: '暂时无法加载',
    },
  },
  {
    path: DESKTOP_PATHS.entry,
    name: DESKTOP_ROUTE_NAMES.entry,
    component: () => import('@/views/desktop/DesktopEntryRedirect.vue'),
    meta: {
      title: '桌面工作台',
    },
  },
  {
    path: DESKTOP_PATHS.setup,
    name: DESKTOP_ROUTE_NAMES.setup,
    component: () => import('@/views/desktop/SetupWizard.vue'),
    meta: {
      title: '初始化向导',
    },
  },
  {
    path: DESKTOP_PATHS.entry,
    name: DESKTOP_ROUTE_NAMES.workbench,
    redirect: DESKTOP_PATHS.entry,
    component: () => import('@/views/desktop/DesktopWorkbenchLayout.vue'),
    meta: {
      title: '桌面工作台',
    },
    children: [
      {
        path: 'gallery',
        name: DESKTOP_ROUTE_NAMES.gallery,
        component: () => import('@/views/desktop/WorldGallery.vue'),
        meta: {
          title: '全部世界总览',
        },
      },
      {
        path: 'lobby',
        name: DESKTOP_ROUTE_NAMES.lobby,
        component: () => import('@/views/games/dst/lobby/index.vue'),
        meta: {
          title: 'Klei 联机大厅',
        },
      },
      {
        path: 'tunnel',
        name: DESKTOP_ROUTE_NAMES.tunnel,
        component: () => import('@/views/desktop/DesktopTunnelPage.vue'),
        meta: {
          title: '联机开黑',
        },
      },
      {
        path: 'settings',
        name: DESKTOP_ROUTE_NAMES.settings,
        component: () => import('@/views/desktop/DesktopSettings.vue'),
        meta: {
          title: '桌面设置',
        },
      },
      {
        path: 'world/:instanceId',
        name: DESKTOP_ROUTE_NAMES.worldRoot,
        redirect: to => ({
          name: DESKTOP_ROUTE_NAMES.worldOverview,
          params: { instanceId: String(to.params.instanceId ?? '') },
        }),
        meta: {
          title: '世界工作台',
        },
      },
      {
        path: 'world/:instanceId/overview',
        name: DESKTOP_ROUTE_NAMES.worldOverview,
        component: () => import('@/views/node/instance/detail.vue'),
        meta: {
          title: '世界概览',
        },
      },
      {
        path: 'world/:instanceId/worlds',
        name: DESKTOP_ROUTE_NAMES.worldSettings,
        component: () => import('@/views/games/dst/shard/settings.vue'),
        meta: {
          title: '世界与地形',
        },
      },
      {
        path: 'world/:instanceId/room',
        name: DESKTOP_ROUTE_NAMES.worldRoom,
        component: () => import('@/views/games/dst/cluster/settings.vue'),
        meta: {
          title: '房间设置',
        },
      },
      {
        path: 'world/:instanceId/mods',
        name: DESKTOP_ROUTE_NAMES.worldMods,
        component: () => import('@/views/games/dst/mod/index.vue'),
        meta: {
          title: '模组管理',
        },
      },
      {
        path: 'world/:instanceId/mods/:workshopId',
        name: DESKTOP_ROUTE_NAMES.worldModDetail,
        component: () => import('@/views/games/dst/mod/detail.vue'),
        meta: {
          title: 'Mod 详情',
        },
      },
      {
        path: 'world/:instanceId/players',
        name: DESKTOP_ROUTE_NAMES.worldPlayers,
        component: () => import('@/views/games/dst/player/manage.vue'),
        meta: {
          title: '玩家管理',
        },
      },
      {
        path: 'world/:instanceId/console',
        name: DESKTOP_ROUTE_NAMES.worldConsole,
        component: () => import('@/views/node/instance/console.vue'),
        meta: {
          title: '实时控制台',
        },
      },
      {
        path: 'world/:instanceId/backups',
        name: DESKTOP_ROUTE_NAMES.worldBackups,
        component: () => import('@/views/desktop/DesktopBackupsTab.vue'),
        meta: {
          title: '备份与定时',
        },
      },
    ],
  },
  {
    path: '/:all(.*)*',
    name: 'notFound',
    component: () => import('@/views/[...all].vue'),
    meta: {
      title: '找不到页面',
    },
  },
]

// 系统路由
const systemRoutes: RouteRecordRaw[] = [
  {
    path: '/',
    component: () => import('@/layouts/index.vue'),
    meta: {
      breadcrumb: false,
    },
    children: [
      {
        path: '',
        name: 'home',
        component: () => import('@/views/index.vue'),
        meta: {
          title: useAppSettingsStore(pinia).settings.app.home.title,
          icon: 'i-ant-design:home-twotone',
          breadcrumb: false,
        },
      },
      {
        path: 'reload',
        name: 'reload',
        component: () => import('@/views/reload.vue'),
        meta: {
          title: '重新加载中...',
          breadcrumb: false,
        },
      },
    ],
  },
]

// 动态路由（异步路由、导航菜单路由）
const asyncRoutes: RouteRecordMainRaw[] = []

export {
  asyncRoutes,
  constantRoutes,
  systemRoutes,
}
