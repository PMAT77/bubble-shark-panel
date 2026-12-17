import assert from 'node:assert/strict'
import { it } from 'node:test'
import { classifyKleiLoginFailure } from './container-log-probe'

it('Klei 登录日志里的网络错误优先判定，保留证据版本且隐藏凭据', () => {
  const failure = classifyKleiLoginFailure([
    'CURL ERROR: SSL connect error to https://alice:secret@example.test/login?token=abc123 (pds-supersecret)',
    'Your Server Will Not Start: E_INVALID_TOKEN (Account Failed (6))',
  ].join('\n'))
  assert.equal(failure?.code, 'KLEI_LOGIN_NETWORK_FAILURE')
  assert.equal(failure?.evidenceVersion, 1)
  assert.match(failure?.message ?? '', /CURL ERROR/)
  assert.doesNotMatch(failure?.message ?? '', /secret|abc123|pds-supersecret|alice/)
})

it('只有明确拒绝令牌或账号无所有权才使用各自的提示', () => {
  assert.equal(classifyKleiLoginFailure('E_INVALID_TOKEN')?.code, 'DST_CLUSTER_TOKEN_INVALID')
  assert.equal(classifyKleiLoginFailure('Invalid cluster token provided')?.code, 'DST_CLUSTER_TOKEN_INVALID')
  assert.equal(classifyKleiLoginFailure('Klei error: ACCOUNT_NOT_OWNED')?.code, 'KLEI_ACCOUNT_NOT_OWNED')
  for (const [sample, code] of [
    ['E_INVALID_TOKEN', 'DST_CLUSTER_TOKEN_INVALID'],
    ['ACCOUNT_NOT_OWNED', 'KLEI_ACCOUNT_NOT_OWNED'],
    ['Account Failed (6)', 'KLEI_LOGIN_FAILED'],
  ] as const) {
    const failure = classifyKleiLoginFailure(sample)
    assert.equal(failure?.code, code)
    assert.equal(failure?.evidenceVersion, 1)
  }
})

it('通用登录失败和普通网络日志不归咎于令牌', () => {
  const generic = classifyKleiLoginFailure('Your Server Will Not Start: Account Failed (6)')
  assert.equal(generic?.code, 'KLEI_LOGIN_FAILED')
  assert.doesNotMatch(generic?.message ?? '', /令牌/)
  assert.equal(classifyKleiLoginFailure('SteamNetworkingSockets IPC function call IsP2PPacketAvailable'), null)
  assert.equal(classifyKleiLoginFailure('LUA ERROR stack traceback: scripts/example.lua:42'), null)
})
