import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildBeginnerInviteText,
  buildHostHostnameTag,
  decodeCompactInviteCode,
  decodeRoomCode,
  encodeCompactInviteCode,
  encodeRoomCode,
  extractJoinCode,
  formatRoomCode,
  parseHostHostnameTag,
} from '../../../../shared/tunnel/room-code'
import { deriveEasyTierIdentityFromSeed, generateRoomSeedBytes } from './room-crypto'

describe('room-code protocol', () => {
  it('12 位 Crockford Base32 短码编码与解码往返一致', () => {
    const seed = new Uint8Array([0x12, 0x34, 0xAB, 0xCD, 0xEF, 0x01])
    const code = encodeRoomCode(seed, 1)
    assert.equal(code.length, 12)
    const formatted = formatRoomCode(code)
    assert.match(formatted, /^[0-9A-Z]{4} [0-9A-Z]{4} [0-9A-Z]{4}$/)

    const decoded = decodeRoomCode(formatted.toLowerCase())
    assert.ok(decoded)
    assert.equal(decoded.kind, 'room-code')
    assert.equal(decoded.version, 1)
    assert.equal(decoded.poolIdx, 1)
    assert.equal(decoded.seedHex, '1234abcdef01')
  })

  it('CRC-8 拦截单字符翻转与伪造输入', () => {
    const seed = new Uint8Array([0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF])
    const code = encodeRoomCode(seed, 0)
    const flipped = code.slice(0, 11) + (code[11] === '0' ? '1' : '0')
    assert.equal(decodeRoomCode(flipped), null)
    assert.equal(decodeRoomCode('not-a-code'), null)
  })

  it('解析容错 I/L→1、O→0、空格与短横线', () => {
    const seed = new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x00, 0x01])
    const code = encodeRoomCode(seed, 0)
    const mutated = code.replace(/0/g, 'o').replace(/1/g, 'l')
    const withHyphen = `${mutated.slice(0, 4)}-${mutated.slice(4, 8)}-${mutated.slice(8, 12)}`
    const decoded = decodeRoomCode(withHyphen)
    assert.ok(decoded)
    assert.equal(decoded.code, code)
  })

  it('BSP1- 紧凑邀请码编码/解码并拒绝篡改', () => {
    const invite = encodeCompactInviteCode({
      v: 1,
      s: '0123456789ab',
      p: ['tcp://bgp.example.com:11010'],
      m: 'no-tun',
      r: true,
      c: 88,
      g: 'dst',
      pt: 10999,
    })
    assert.match(invite, /^BSP1-[A-Za-z0-9_-]+-[0-9a-f]{2}$/)
    const decoded = decodeCompactInviteCode(invite)
    assert.ok(decoded)
    assert.deepEqual(decoded.payload.p, ['tcp://bgp.example.com:11010'])
    assert.equal(decoded.payload.r, true)
    assert.equal(decoded.payload.c, 88)
    assert.equal(decoded.payload.pt, 10999)

    const tampered = `${invite.slice(0, -1)}${invite.endsWith('0') ? '1' : '0'}`
    assert.equal(decodeCompactInviteCode(tampered), null)
  })

  it('从新手中文邀请文案中自动提取短码与 BSP1 邀请码', () => {
    const seed = generateRoomSeedBytes()
    const code = encodeRoomCode(seed, 0)
    const formatted = formatRoomCode(code)
    const text = buildBeginnerInviteText({ roomName: '周末饥荒开黑', formattedCode: formatted, isCustomNodes: false })
    const extracted = extractJoinCode(text)
    assert.ok(extracted)
    assert.equal(extracted.kind, 'room-code')
    assert.equal(extracted.code, code)

    const invite = encodeCompactInviteCode({ v: 1, s: 'abcdef012345', p: ['wss://relay.example.com:11012/ws'] })
    const inviteText = buildBeginnerInviteText({ roomName: 'BGP 专线', formattedCode: invite, isCustomNodes: true })
    const extractedInvite = extractJoinCode(inviteText)
    assert.ok(extractedInvite)
    assert.equal(extractedInvite.kind, 'invite-code')
    assert.equal(extractedInvite.code, invite)
  })

  it('hostname 标签编解码与长度限制', () => {
    const tag = buildHostHostnameTag({ mode: 'no-tun', gameTag: 'dst', primaryPort: 10999, extraPortCount: 2 })
    assert.equal(tag, 'bsph1-n-dst-10999-2')
    assert.ok(tag.length <= 63)
    const parsed = parseHostHostnameTag(tag)
    assert.deepEqual(parsed, { mode: 'no-tun', gameTag: 'dst', primaryPort: 10999, extraPortCount: 2 })
    assert.equal(parseHostHostnameTag('friend-pc'), null)
  })

  it('HKDF-SHA256 派生具有确定性与独立性', () => {
    const seed = new Uint8Array([0x55, 0x66, 0x77, 0x88, 0x99, 0xAA])
    const a = deriveEasyTierIdentityFromSeed(seed)
    const b = deriveEasyTierIdentityFromSeed(seed)
    const c = deriveEasyTierIdentityFromSeed(new Uint8Array([0x55, 0x66, 0x77, 0x88, 0x99, 0xAB]))
    assert.deepEqual(a, b)
    assert.notEqual(a.networkName, c.networkName)
    assert.notEqual(a.networkSecret, c.networkSecret)
    assert.match(a.hostVirtualIp, /^10\.144\.\d+\.1$/)
    assert.equal(deriveEasyTierIdentityFromSeed(seed, 77).hostVirtualIp, '10.144.77.1')
  })
})
