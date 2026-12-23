import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { redactAiText } from './redactor'

describe('AI 脱敏管线', () => {
  it('强制隐藏集群令牌、密码、API Key、URL 凭据与 ANSI 控制符', () => {
    const raw = [
      '\u001B[31mcluster_token = pds-g^KU_secret12345^tokenABCDEF\u001B[0m',
      'cluster_password = mySuperSecretPassword',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      'api_key=sk-1234567890abcdefghijklmnop',
      'geminiKey=AIzaSyDummyKeyValue1234567890abcdef',
      'https://alice:hunter2@proxy.example.com:7890/path',
    ].join('\n')

    const { text, stats } = redactAiText(raw)
    assert.ok(!text.includes('pds-g^KU_secret12345'))
    assert.ok(!text.includes('mySuperSecretPassword'))
    assert.ok(!text.includes('eyJhbGciOiJIUzI1NiJ9'))
    assert.ok(!text.includes('sk-1234567890abcdefghijklmnop'))
    assert.ok(!text.includes('AIzaSyDummyKeyValue1234567890abcdef'))
    assert.ok(!text.includes('alice:hunter2'))
    assert.ok(!text.includes('\u001B['))
    assert.ok(stats.secrets >= 5)
  })

  it('默认隐藏 KU_ 玩家 ID、宿主机路径与公网 IP，且允许按选项关闭', () => {
    const raw = 'Player KU_abc12345 connected from 203.0.113.42, local 127.0.0.1, dir /var/lib/bubblesharkpanel/instances/inst-1/Cluster_1'
    const redacted = redactAiText(raw, {
      installPath: '/var/lib/bubblesharkpanel/instances/inst-1',
    })
    assert.ok(!redacted.text.includes('KU_abc12345'))
    assert.ok(!redacted.text.includes('203.0.113.42'))
    assert.ok(redacted.text.includes('127.0.0.1'), '回环地址不应误判为公网 IP')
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
