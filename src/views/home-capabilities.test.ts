import assert from 'node:assert/strict'
import { it } from 'node:test'
import { isKnownPermission } from '../../shared/constants/permissions.ts'
import { menuRouteList } from '../../server/src/shared/menu-routes.ts'
import { ROUTE_NAMES } from '@/navigation/game-routes'
import { HOME_CAPABILITIES } from './home-capabilities.ts'

it('首页卡片连接已登记的路由并沿用菜单权限', () => {
  const knownRoutes = new Set<string>(Object.values(ROUTE_NAMES))
  for (const card of HOME_CAPABILITIES) {
    const route = card.route
    const name = typeof route === 'object' && route !== null && 'name' in route ? String(route.name) : ''
    assert.ok(knownRoutes.has(name), `${card.name} 的跳转路由未登记：${name}`)

    const entry = menuRouteList.find(module => module.meta.title === card.name)?.children?.[0]
    assert.ok(entry, `${card.name} 在菜单中没有入口`)
    assert.ok(isKnownPermission(card.permission), `${card.name} 使用了未知权限点`)
    assert.equal(card.permission, entry.meta.auth, `${card.name} 的卡片权限与菜单不同`)
  }
})
