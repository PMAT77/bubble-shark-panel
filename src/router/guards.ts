import type { PermissionKey } from '../../shared/constants/permissions'
import type { Router } from 'vue-router'
import { useNProgress } from '@vueuse/integrations/useNProgress'
import { warnKeepAliveComponentNameMissing } from 'virtual:fantastic-admin/turbo-console'
import { ensureDynamicRoutes } from './ensure-dynamic-routes'
import { resolveStartupRedirect, STARTUP_RECOVERY_ROUTE_NAME, startupRecoveryLocation } from './startup-recovery'
import { isDesktopShell } from '@/utils/desktop-bridge'
import { DESKTOP_PATHS, mapWebLocationToDesktop } from '@/views/desktop/desktop-routes'
import '@/assets/styles/nprogress.css'

function setupRoutes(router: Router) {
  router.beforeEach(async (to) => {
    const appSettingsStore = useAppSettingsStore()
    const appAccountStore = useAppAccountStore()
    const appRouteStore = useAppRouteStore()
    const appMenuStore = useAppMenuStore()
    if (to.name === STARTUP_RECOVERY_ROUTE_NAME) {
      if (!appAccountStore.isLogin) {
        return {
          name: 'login',
          query: { redirect: resolveStartupRedirect(to.query.redirect) },
        }
      }
      if (appAccountStore.mustChangePassword) {
        return { name: 'forceChangePassword', replace: true }
      }
      if (appRouteStore.isGenerate) {
        return {
          path: resolveStartupRedirect(to.query.redirect) ?? appSettingsStore.settings.app.home.fullPath,
          replace: true,
        }
      }
      return true
    }
    // 是否已登录
    if (appAccountStore.isLogin) {
      if (appAccountStore.mustChangePassword && to.name !== 'forceChangePassword') {
        faToast.warning('为了账号安全，请先修改初始密码后再使用面板')
        return {
          name: 'forceChangePassword',
          replace: true,
        }
      }
      // 改密页是固定路由，不依赖菜单；待改密账号的菜单请求可能被拒绝。
      if (appAccountStore.mustChangePassword && to.name === 'forceChangePassword') {
        return true
      }
      if (to.name === 'forceChangePassword' && !appAccountStore.mustChangePassword) {
        return {
          path: appSettingsStore.settings.app.home.fullPath,
          replace: true,
        }
      }
      // 是否已根据权限动态生成并注册路由
      if (appRouteStore.isGenerate) {
        if (!isDesktopShell() && (to.path === DESKTOP_PATHS.entry || to.path.startsWith('/desktop/'))) {
          return {
            path: appSettingsStore.settings.app.home.fullPath,
            replace: true,
          }
        }
        if (isDesktopShell()) {
          if (to.name === 'login' || to.name === 'home' || to.path === '/') {
            return {
              path: DESKTOP_PATHS.entry,
              replace: true,
            }
          }
          const mapped = mapWebLocationToDesktop(to)
          if (mapped) {
            return typeof mapped === 'string'
              ? { path: mapped, replace: true }
              : { ...mapped, replace: true }
          }
        }
        // 导航菜单如果不是 single 模式，则需要根据 path 定位主导航菜单的选中状态
        appSettingsStore.settings.menu.mode !== 'single' && appMenuStore.setActived(appMenuStore.resolveActivedPathFromRoute(to))
        // 如果已登录状态下，进入登录页会强制跳转到主页（强制改密流程除外）
        if (to.name === 'login') {
          return {
            path: appAccountStore.mustChangePassword
              ? '/force-change-password'
              : appSettingsStore.settings.app.home.fullPath,
            replace: true,
          }
        }
        // 如果未开启主页，但进入的是主页，则会进入侧边栏导航第一个模块
        else if (!appSettingsStore.settings.app.home.enable && to.fullPath === appSettingsStore.settings.app.home.fullPath && appMenuStore.sidebarMenus.length > 0) {
          // 用「第一个可访问模块」而不是写死实例管理：没有 instance:read 的账号
          // 根本没注册这条路由，跳过去只会落在 404
          return {
            path: appMenuStore.sidebarMenusFirstDeepestPath,
            replace: true,
          }
        }
      }
      else {
        try {
          await ensureDynamicRoutes(router)
        }
        catch (error) {
          if (import.meta.env.DEV) {
            console.error('[router] ensureDynamicRoutes failed:', error)
          }
          /**
           * 待改密时不要跳登录页：用户是登录着的，而 api 层已经在往
           * /force-change-password 跳。两边各跳各的会让每次导航都重新尝试拉菜单。
           */
          if (appAccountStore.mustChangePassword) {
            return { path: '/force-change-password', replace: true }
          }
          // 网络或菜单初始化失败不代表登录失效。仍有会话时进入可重试页，
          // 不再让路由初始化一直失败并把整个启动遮罩永久留住。
          if (appAccountStore.isLogin) {
            return {
              ...startupRecoveryLocation(to.fullPath),
              replace: true,
            }
          }
          return {
            name: 'login',
            query: {
              redirect: to.fullPath !== appSettingsStore.settings.app.home.fullPath ? to.fullPath : undefined,
            },
          }
        }
        // 动态路由生成并注册后，重新进入当前路由
        return {
          path: to.path,
          query: to.query,
          replace: true,
        }
      }
    }
    else {
      if (isDesktopShell()) {
        const authed = await appAccountStore.tryDesktopAutoLogin()
        if (authed) {
          return {
            path: to.path,
            query: to.query,
            replace: true,
          }
        }
      }
      if (to.name !== 'login') {
        return {
          name: 'login',
          query: {
            redirect: to.fullPath !== appSettingsStore.settings.app.home.fullPath ? to.fullPath : undefined,
          },
        }
      }
    }
  })
}

// 当父级路由未配置重定向时，自动重定向到有访问权限的子路由
function setupRedirectAuthChildrenRoute(router: Router) {
  router.beforeEach((to) => {
    const { auth } = useAppAuth()
    const currentRoute = router.getRoutes().find(route => route.path === (to.matched.at(-1)?.path ?? ''))
    if (!currentRoute?.redirect) {
      const findAuthRoute = currentRoute?.children?.find(route => route.meta?.menu !== false && auth((route.meta?.auth ?? '') as PermissionKey | PermissionKey[] | ''))
      if (findAuthRoute) {
        return findAuthRoute
      }
    }
  })
}

// 进度条
function setupProgress(router: Router) {
  const { isLoading } = useNProgress()
  router.beforeEach(() => {
    const appSettingsStore = useAppSettingsStore()
    if (appSettingsStore.settings.page.progress) {
      isLoading.value = true
    }
  })
  router.afterEach(() => {
    const appSettingsStore = useAppSettingsStore()
    if (appSettingsStore.settings.page.progress) {
      isLoading.value = false
    }
  })
  router.onError(() => {
    isLoading.value = false
  })
}
// 标题
function setupTitle(router: Router) {
  router.afterEach((to) => {
    const appSettingsStore = useAppSettingsStore()
    appSettingsStore.setTitle(to.matched?.at(-1)?.meta?.title ?? to.meta.title)
  })
}

// 页面保活
function setupKeepAlive(router: Router) {
  router.afterEach(async (to, from) => {
    const appKeepAliveStore = useAppKeepAliveStore()
    if (to.meta.keepAlive) {
      const componentName = to.matched.at(-1)?.components?.default.name
      if (componentName) {
        // 保活当前页面前，先判断是否需要清除保活，判断依据：
        // 1. 如果 to.meta.keepAlive 为 boolean 类型，并且不为 true，则需要清除保活
        // 2. 如果 to.meta.keepAlive 为 string 类型，并且与 from.name 不一致，则需要清除保活
        // 3. 如果 to.meta.keepAlive 为 array 类型，并且不包含 from.name，则需要清除保活
        // 4. 如果 to.meta.noKeepAlive 为 string 类型，并且与 from.name 一致，则需要清除保活
        // 5. 如果 to.meta.noKeepAlive 为 array 类型，并且包含 from.name，则需要清除保活
        // 6. 如果是刷新页面，则需要清除保活
        let shouldClear = false
        if (typeof to.meta.keepAlive === 'boolean') {
          shouldClear = !to.meta.keepAlive
        }
        else if (typeof to.meta.keepAlive === 'string') {
          shouldClear = to.meta.keepAlive !== from.name
        }
        else if (Array.isArray(to.meta.keepAlive)) {
          shouldClear = !to.meta.keepAlive.includes(from.name as string)
        }
        if (to.meta.noKeepAlive) {
          if (typeof to.meta.noKeepAlive === 'string') {
            shouldClear = to.meta.noKeepAlive === from.name
          }
          else if (Array.isArray(to.meta.noKeepAlive)) {
            shouldClear = to.meta.noKeepAlive.includes(from.name as string)
          }
        }
        if (from.name === 'reload') {
          shouldClear = true
        }
        if (shouldClear) {
          appKeepAliveStore.remove(componentName)
          await nextTick()
        }
        appKeepAliveStore.add(componentName)
      }
      else if (import.meta.env.DEV) {
        const matchedComponent = to.matched.at(-1)?.components?.default as { __file?: string } | undefined
        if (matchedComponent?.__file) {
          warnKeepAliveComponentNameMissing(matchedComponent.__file)
        }
      }
    }
  })
}

// 其他
function setupOther(router: Router) {
  router.afterEach(() => {
    // 页面本体并不滚动（滚动发生在 layout 的主内容区 `.main-container`），这句只是兜底：
    // 主内容区的滚动归零在 `layouts/index.vue` 里随路由变化执行，别只依赖这一句。
    document.documentElement.scrollTop = 0
  })
}

export default function setupGuards(router: Router) {
  setupRoutes(router)
  setupRedirectAuthChildrenRoute(router)
  setupProgress(router)
  setupTitle(router)
  setupKeepAlive(router)
  setupOther(router)
}
