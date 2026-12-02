import type { PortalEndpoint, WorldPortalList } from '../../../../../shared/contracts/world-management'
import { worldNameLabel } from './worldNameLabel'

const byNumber = new Intl.Collator('zh-CN', { numeric: true })

export function portalPrefabLabel(prefab: string): string {
  if (prefab === 'cave_entrance_open') return '洞穴入口（已开启）'
  if (prefab === 'cave_entrance') return '洞穴入口'
  if (prefab === 'cave_exit') return '洞穴楼梯'
  return prefab
}

export function describeWorldPortals(list: WorldPortalList) {
  const byGameId = new Map(list.worlds.flatMap(world => world.snapshot ? [[world.snapshot.gameId, world] as const] : []))
  const grouped = list.worlds.map((world) => {
    const snapshot = world.snapshot
    const displayName = worldNameLabel(world)
    const entries = (snapshot?.portals ?? []).slice().sort((a, b) => byNumber.compare(a.id, b.id)).map((portal) => {
      const peer = portal.destination ? byGameId.get(portal.destination) : undefined
      const back = peer?.snapshot?.portals.find(p => p.id === portal.receives)
      const reciprocal = !!(peer?.snapshot && back
        && back.destination === snapshot?.gameId && back.receives === portal.id)
      const route = portal.destination ? `${peer ? worldNameLabel(peer) : portal.destination} #${portal.receives ?? '?'}` : null
      let state = '待配对'
      if (reciprocal) {
        if (!world.live) state = '世界离线'
        else if (!peer?.live || !portal.available || !back?.available) state = '目标离线'
        else state = portal.automatic === back?.automatic ? (portal.automatic ? '自动配对' : '双向已配对') : '单端自动配对'
      }
      else if (!world.live) state = '上次记录'
      else if (route && !portal.available) state = '目标离线'
      else if (route) state = '回程待确认'
      return {
        value: `${world.worldId}/${portal.id}`,
        label: `${displayName} #${portal.id}`,
        worldId: world.worldId,
        prefab: portal.prefab,
        prefabLabel: portalPrefabLabel(portal.prefab),
        x: portal.x,
        z: portal.z,
        live: world.live,
        route,
        state,
        reciprocal,
        peerWorldId: peer?.worldId ?? null,
        peerPortalId: portal.receives ?? null,
        reverseKey: reciprocal && peer && back ? `${peer.worldId}/${back.id}` : null,
        endpoint: {
          worldId: world.worldId,
          session: snapshot!.session,
          id: portal.id,
          automatic: portal.automatic,
          destination: portal.destination,
          receives: portal.receives,
        } satisfies PortalEndpoint,
        peerLive: !!peer?.live,
        peerEndpoint: reciprocal && peer?.snapshot && back
          ? {
              worldId: peer.worldId,
              session: peer.snapshot.session,
              id: back.id,
              automatic: back.automatic,
              destination: back.destination,
              receives: back.receives,
            } satisfies PortalEndpoint
          : null,
      }
    })
    return {
      ...world,
      displayName,
      entries,
      pairedCount: entries.filter(item => item.reciprocal).length,
      unpairedCount: entries.filter(item => !item.route).length,
      totalCount: entries.length,
    }
  })
  const entries = grouped.flatMap(world => world.entries)
  const seen = new Set<string>()
  const routes = entries.filter((entry) => {
    if (!entry.reciprocal || !entry.route || seen.has(entry.value)) return false
    if (entry.reverseKey) seen.add(entry.reverseKey)
    return true
  }).map(entry => ({ ...entry, bothLive: entry.live && entry.peerLive }))
  const oneWayRoutes = entries.filter(entry => !entry.reciprocal && Boolean(entry.route))
  const unpairedCount = entries.filter(entry => !entry.route).length
  return { worlds: grouped, entries, routes, oneWayRoutes, unpairedCount }
}
