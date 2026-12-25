import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { redactAiText } from './redactor'

describe('AI 脱敏管线', () => {
  it('强制隐藏集群令牌、密码、API Key、URL 凭据、联机密钥/邀请码与 ANSI 控制符', () => {
    const raw = [
      '\u001B[31mcluster_token = pds-g^KU_secret12345^tokenABCDEF\u001B[0m',
      'cluster_password = mySuperSecretPassword',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      'api_key=sk-1234567890abcdefghijklmnop',
      'geminiKey=AIzaSyDummyKeyValue1234567890abcdef',
      'https://alice:hunter2@proxy.example.com:7890/path',
      'easytier-core --network-secret myEtSecret999',
      'network_secret = "tomlSecretValue888"',
      'auth.token = "frpTokenValue777"',
      'invite BSP1-eJwzMjQyNjE0NA-AB',
      'uri easytier://room.example.com/secretPath',
    ].join('\n')

    const { text, stats } = redactAiText(raw)
    assert.ok(!text.includes('pds-g^KU_secret12345'))
    assert.ok(!text.includes('mySuperSecretPassword'))
    assert.ok(!text.includes('eyJhbGciOiJIUzI1NiJ9'))
    assert.ok(!text.includes('sk-1234567890abcdefghijklmnop'))
    assert.ok(!text.includes('AIzaSyDummyKeyValue1234567890abcdef'))
    assert.ok(!text.includes('alice:hunter2'))
    assert.ok(!text.includes('myEtSecret999'))
    assert.ok(!text.includes('tomlSecretValue888'))
    assert.ok(!text.includes('frpTokenValue777'))
    assert.ok(!text.includes('BSP1-eJwzMjQyNjE0NA-AB'))
    assert.ok(!text.includes('easytier://room.example.com'))
    assert.ok(!text.includes('\u001B['))
    assert.ok(stats.secrets >= 10)
  })

  it('默认隐藏 KU_ 玩家 ID、宿主机路径与公网 IP，且豁免回环与 100.64.0.0/10 虚拟网段', () => {
    const raw = 'Player KU_abc12345 connected from 203.0.113.42, local 127.0.0.1, cgnat 100.64.12.34, dir /var/lib/bubblesharkpanel/instances/inst-1/Cluster_1'
    const redacted = redactAiText(raw, {
      installPath: '/var/lib/bubblesharkpanel/instances/inst-1',
    })
    assert.ok(!redacted.text.includes('KU_abc12345'))
    assert.ok(!redacted.text.includes('203.0.113.42'))
    assert.ok(redacted.text.includes('127.0.0.1'), '回环地址不应误判为公网 IP')
    assert.ok(redacted.text.includes('100.64.12.34'), '100.64.0.0/10 CGNAT/组网网段不应误判为公网 IP')
    assert.ok(redacted.text.includes('<installPath>'))
    assert.equal(redacted.stats.playerIds, 1)
    assert.equal(redacted.stats.ips, 1)
    assert.ok(redacted.stats.paths >= 1)

    const unredacted = redactAiText(raw, {
      redactPlayerIds: false,
      redactPaths: false,
      redactPublicIps: false,
    })
    assert.ok(unredacted.text.includes('KU_abc12345'))
    assert.ok(unredacted.text.includes('203.0.113.42'))
    assert.ok(unredacted.text.includes('/var/lib/bubblesharkpanel/instances/inst-1'))
  })
})
