import assert from 'node:assert/strict'
import { it } from 'node:test'
import { buildPortalCommand } from './world-portals'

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
