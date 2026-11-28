import assert from 'node:assert/strict'
import { it } from 'node:test'
import type { WorldPortal, WorldPortalList } from '../../../../../shared/contracts/world-management'
import { describeWorldPortals } from './worldPortalPresentation'

function portal(id: string, destination: string | null = null, receives: string | null = null): WorldPortal {
  return { id, destination, receives, automatic: false, available: !!destination, active: true, prefab: 'cave_exit' }
}
function world(id: string, portals: WorldPortal[], live = true): WorldPortalList['worlds'][number] {
  return { worldId: id, displayName: id, live, message: null, snapshot: { gameId: id, session: 'current', portals } }
}

it('shows a reciprocal route once and retains both selectable endpoints and numeric entrance order', () => {
  const view = describeWorldPortals({ worlds: [world('A', [portal('10'), portal('1', 'B', '7'), portal('2')]), world('B', [portal('7', 'A', '1')])] })
  assert.deepEqual(view.routes.map(route => [route.label, route.route, route.state]), [['A #1', 'B #7', '双向已配对']])
  assert.deepEqual(view.worlds[0]?.unpaired.map(entry => entry.endpoint.id), ['2', '10'])
  assert.equal(view.entries.length, 4)
})

it('keeps unconfirmed directions, cached endpoints and offline destinations distinguishable', () => {
  const view = describeWorldPortals({ worlds: [
    world('A', [portal('1', 'B', '7'), { ...portal('2', 'C', '3'), available: false }]),
    world('B', [portal('7', 'A', '1')], false),
  ] })
  assert.deepEqual(view.routes.map(route => route.state), ['回程待确认', '目标离线', '上次记录'])
  assert.ok(view.routes.every(route => !route.reciprocal))
  assert.equal(view.entries.filter(entry => entry.live).length, 2)
})

it('localizes default portal labels while retaining endpoint IDs and custom world names', () => {
  const view = describeWorldPortals({ worlds: [
    { ...world('master', [portal('1', 'caves', '2')]), displayName: 'Master' },
    { ...world('caves', [portal('2', 'master', '1')]), displayName: 'Caves' },
    { ...world('forest-two', []), displayName: 'Caves' },
  ] })
  assert.deepEqual(view.worlds.map(item => item.displayName), ['主世界', '洞穴', 'Caves'])
  assert.equal(view.routes[0]?.label, '主世界 #1')
  assert.equal(view.routes[0]?.route, '洞穴 #2')
  assert.deepEqual(view.entries.map(item => item.endpoint.worldId), ['master', 'caves'])
})
