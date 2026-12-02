import assert from 'node:assert/strict'
import { it } from 'node:test'
import { buildPortalCommand, parsePortalResponse } from './world-portals'

const token = '00000000-0000-4000-8000-000000000000'
const endpoint = {
  worldId: 'master', id: '1', session: 'session-a', automatic: true,
  destination: 'caves', receives: '7',
}

it('clears only the expected portal route and treats an already-cleared endpoint as a retry', () => {
  const command = buildPortalCommand(token, { kind: 'unpair', local: endpoint })
  assert.match(command, /session=="session-a" and tostring\(m\.id\)=="1"/)
  assert.match(command, /m\.auto==true and str\(m\.linkedWorld\)=="caves" and str\(m\.receivedPortal\)=="7"/)
  assert.match(command, /local alreadyCleared=m\.auto==false and m\.linkedWorld==nil and m\.receivedPortal==nil/)
  assert.match(command, /m:SetDestinationWorld\(nil,true\) m:SetReceivedPortal\(nil,nil\)/)
  assert.doesNotMatch(command, /Shard_UpdatePortalState/)
})

it('keeps explicit pairing as a permanent link update', () => {
  const command = buildPortalCommand(token, { kind: 'pair', local: { ...endpoint, destination: null, receives: null }, gameId: 'caves', remotePortal: '7' })
  assert.match(command, /m:SetDestinationWorld\("caves",true\)/)
  assert.match(command, /m:SetReceivedPortal\("caves",tonumber\("7"\) or "7"\)/)
  assert.match(command, /Shard_UpdatePortalState\(p\)/)
})

it('collects optional world coordinates and stays backward compatible with coordinate-less responses', () => {
  const command = buildPortalCommand(token)
  assert.match(command, /p\.Transform:GetWorldPosition\(\)/)
  assert.match(command, /x=px,z=pz/)

  const withCoords = parsePortalResponse(
    `[00:01:02]: BSPPORTALS:${token}|{"gameId":"1","session":"s1","portals":[{"id":"1","prefab":"cave_entrance_open","destination":"2","receives":"1","automatic":false,"available":true,"active":true,"x":-180,"z":245}]}`,
    token,
  )
  assert.equal(withCoords?.portals[0]?.x, -180)
  assert.equal(withCoords?.portals[0]?.z, 245)

  const legacy = parsePortalResponse(
    `[00:01:02]: BSPPORTALS:${token}|{"gameId":"1","session":"s1","portals":[{"id":"1","prefab":"cave_entrance","destination":null,"receives":null,"automatic":false,"available":false,"active":false}]}`,
    token,
  )
  assert.equal(legacy?.portals[0]?.x, undefined)
  assert.equal(legacy?.portals[0]?.z, undefined)
})
