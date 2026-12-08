import assert from 'node:assert/strict'
import { it } from 'node:test'
import { resolveRouterViewKey } from './view-key'

it('工作台页签保留页面，实例详情按实例隔离，其余页面保留原有缓存规则', () => {
  const detail = (id: string, tab: string) => ({ name: 'nodeInstanceDetail', params: { instanceId: id }, fullPath: `/node/instance/${id}?tab=${tab}` })
  assert.equal(resolveRouterViewKey(detail('A', 'files')), resolveRouterViewKey(detail('A', 'commands')))
  assert.notEqual(resolveRouterViewKey(detail('A', 'files')), resolveRouterViewKey(detail('B', 'files')))
  assert.equal(resolveRouterViewKey({ name: 'dstModList', params: {}, fullPath: '/games/dst/mod?instanceId=A&tab=market' }),
    resolveRouterViewKey({ name: 'dstModList', params: {}, fullPath: '/games/dst/mod?instanceId=B&tab=subscribed' }))
  assert.equal(resolveRouterViewKey({ name: 'nodeInstanceConsole', params: { instanceId: 'A' }, fullPath: '/console/A' }), 'nodeInstanceConsole')
  assert.equal(resolveRouterViewKey({ name: 'other', params: {}, fullPath: '/other?q=1' }), '/other?q=1')

  // 桌面端工作台：同世界同页 query 变化不重建，切世界或切 Mod 详情强制隔离
  assert.equal(
    resolveRouterViewKey({ name: 'desktopWorldOverview', params: { instanceId: 'A' }, fullPath: '/desktop/world/A/overview?tab=overview' }),
    resolveRouterViewKey({ name: 'desktopWorldOverview', params: { instanceId: 'A' }, fullPath: '/desktop/world/A/overview?tab=files' }),
  )
  assert.notEqual(
    resolveRouterViewKey({ name: 'desktopWorldSettings', params: { instanceId: 'A' }, fullPath: '/desktop/world/A/worlds' }),
    resolveRouterViewKey({ name: 'desktopWorldSettings', params: { instanceId: 'B' }, fullPath: '/desktop/world/B/worlds' }),
  )
  assert.notEqual(
    resolveRouterViewKey({ name: 'desktopWorldModDetail', params: { instanceId: 'A', workshopId: '111' }, fullPath: '/desktop/world/A/mods/111' }),
    resolveRouterViewKey({ name: 'desktopWorldModDetail', params: { instanceId: 'A', workshopId: '222' }, fullPath: '/desktop/world/A/mods/222' }),
  )
})
