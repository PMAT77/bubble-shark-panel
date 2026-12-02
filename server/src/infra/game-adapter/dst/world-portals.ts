import { randomUUID } from 'node:crypto'
import { portalEndpointSchema, portalSnapshotSchema, type PortalEndpoint, type PortalSnapshot } from '../../../../../shared/contracts/world-management'
import { getDstContainerCommandPort } from '../../../shared/instance/dst-container-command-port'

export type PortalMutation =
  | { kind: 'pair', local: PortalEndpoint, gameId: string, remotePortal: string }
  | { kind: 'unpair', local: PortalEndpoint }

export function buildPortalCommand(token: string, mutation?: PortalMutation) {
  if (!/^[a-f0-9-]{36}$/.test(token)) throw new Error('入口查询标记无效')
  let update = ''
  if (mutation?.kind === 'pair') {
    const local = portalEndpointSchema.parse(mutation.local)
    if (![mutation.gameId, mutation.remotePortal].every(id => /^[a-zA-Z0-9_.-]{1,80}$/.test(id))) throw new Error('游戏入口标识无效')
    // All quoted values are validated identifiers. Compare again inside the game tick that applies the update.
    const q = (value: string | null) => value === null ? 'nil' : JSON.stringify(value)
    update = `if session==${q(local.session)} and tostring(m.id)==${q(local.id)} and m.auto==${local.automatic}
      and str(m.linkedWorld)==${q(local.destination)} and str(m.receivedPortal)==${q(local.receives)}
      and Shard_IsWorldAvailable(${q(mutation.gameId)}) then
        m:SetDestinationWorld(${q(mutation.gameId)},true)
        m:SetReceivedPortal(${q(mutation.gameId)},tonumber(${q(mutation.remotePortal)}) or ${q(mutation.remotePortal)})
        Shard_UpdatePortalState(p)
        if m.disabledsources:HasModifier(p,"MISSINGSHARD") then m:ClearDisabledWithReason("MISSINGSHARD") m:ValidateAndPushEvents() end
      end`
  } else if (mutation?.kind === 'unpair') {
    const local = portalEndpointSchema.parse(mutation.local)
    const q = (value: string | null) => value === null ? 'nil' : JSON.stringify(value)
    update = `if session==${q(local.session)} and tostring(m.id)==${q(local.id)} then
      local matches=m.auto==${local.automatic} and str(m.linkedWorld)==${q(local.destination)} and str(m.receivedPortal)==${q(local.receives)}
      local alreadyCleared=m.auto==false and m.linkedWorld==nil and m.receivedPortal==nil
      if matches then m:SetDestinationWorld(nil,true) m:SetReceivedPortal(nil,nil)
      elseif not alreadyCleared then error("入口路线已改变") end
      end`
  }
  return `local function str(v) if v~=nil then return tostring(v) end end
    local session=str(TheWorld.meta.session_identifier) local portals={}
    for _,p in ipairs(ShardPortals or {}) do local m=p.components.worldmigrator
      if m and m.id and (p.prefab=="cave_entrance" or p.prefab=="cave_entrance_open" or p.prefab=="cave_exit") then
        ${update}
        local px,pz if p.Transform then local tx,_,tz=p.Transform:GetWorldPosition() px=math.floor(tx+0.5) pz=math.floor(tz+0.5) end
        table.insert(portals,{id=str(m.id),prefab=p.prefab,destination=str(m.linkedWorld),receives=str(m.receivedPortal),
          automatic=m.auto==true,available=m.linkedWorld~=nil and Shard_IsWorldAvailable(m.linkedWorld) or false,active=m:IsActive() or false,x=px,z=pz})
      end
    end
    print("BSPPORTALS:${token}|"..json.encode({gameId=str(TheShard:GetShardId()),session=session,portals=portals}))`.replace(/\s+/g, ' ').trim()
}

export function parsePortalResponse(line: string, token: string): PortalSnapshot | null {
  const marker = 'BSPPORTALS:' + token + '|'
  const start = line.indexOf(marker)
  if (start < 0) return null
  try {
    const payload = JSON.parse(line.slice(start + marker.length).trim())
    // DST's Lua JSON encodes an empty table as an empty object.
    if (payload.portals && !Array.isArray(payload.portals) && !Object.keys(payload.portals).length) payload.portals = []
    if (!Array.isArray(payload.portals)) return null
    for (const portal of payload.portals) { portal.destination ??= null; portal.receives ??= null }
    const result = portalSnapshotSchema.safeParse(payload)
    if (!result.success || new Set(result.data.portals.map(p => p.id)).size !== result.data.portals.length) return null
    return result.data
  } catch { return null }
}

export async function queryGamePortals(instanceId: string, worldId: string, mutation?: PortalMutation) {
  const port = getDstContainerCommandPort()
  const token = randomUUID()
  const sent = await port.sendInstanceContainerCommand(instanceId, buildPortalCommand(token, mutation), worldId, { silent: true })
  if (!sent.ok) throw new Error(sent.message || '未能联系目标世界')
  for (let attempt = 0; attempt < 16; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 250))
    const lines = await port.readRecentInstanceContainerLogLines(instanceId, 100, worldId)
    for (const line of lines.reverse()) {
      const response = parsePortalResponse(line, token)
      if (response) return response
    }
  }
  throw new Error('游戏未返回入口列表，请稍后刷新')
}
