import assert from 'node:assert/strict'
import test from 'node:test'
import {
  extractConnectEndpoint,
  getAvailableConnectModes,
  getNextConnectMode,
  resolveActiveConnectMode,
  resolveConnectCommand,
} from './connectCommand'

const sampleInfo = {
  command: 'c_connect("203.0.113.10", 10999)',
  localCommand: 'c_connect("127.0.0.1", 10999)',
  lanCommand: 'c_connect("192.168.1.8", 10999)',
  preferredMode: 'local' as const,
}

test('按 preferredMode 解析默认直连档位，并尊重用户手动切换', () => {
  assert.equal(resolveActiveConnectMode(sampleInfo), 'local')
  assert.equal(resolveConnectCommand(sampleInfo, 'local'), 'c_connect("127.0.0.1", 10999)')
  assert.equal(resolveActiveConnectMode(sampleInfo, 'lan'), 'lan')
  assert.equal(resolveConnectCommand(sampleInfo, 'lan'), 'c_connect("192.168.1.8", 10999)')
  assert.equal(resolveActiveConnectMode(sampleInfo, 'public'), 'public')
  assert.equal(resolveConnectCommand(sampleInfo, 'public'), 'c_connect("203.0.113.10", 10999)')
})

test('用户已选档位不可用时自动回退到 preferredMode 或首个可用档位', () => {
  const noLan = { ...sampleInfo, lanCommand: null }
  assert.equal(resolveActiveConnectMode(noLan, 'lan'), 'local')

  const publicPreferred = { ...sampleInfo, preferredMode: 'public' as const }
  assert.equal(resolveActiveConnectMode(publicPreferred), 'public')

  // 无 localCommand 且无 gamePort 时自动回退到 public
  const onlyPublic = { command: 'c_connect("203.0.113.10", 10999)' }
  assert.equal(resolveActiveConnectMode(onlyPublic, null, { allowLocalPortFallback: false }), 'public')
})

test('支持异地组网档位和循环切换顺序', () => {
  assert.deepEqual(getAvailableConnectModes(), ['local', 'lan', 'public'])
  assert.deepEqual(getAvailableConnectModes('c_connect("10.144.42.1", 10999)'), ['local', 'lan', 'public', 'tunnel'])

  assert.equal(getNextConnectMode('local'), 'lan')
  assert.equal(getNextConnectMode('lan'), 'public')
  assert.equal(getNextConnectMode('public'), 'local')
  assert.equal(getNextConnectMode('public', 'c_connect("10.144.42.1", 10999)'), 'tunnel')
  assert.equal(getNextConnectMode('tunnel', 'c_connect("10.144.42.1", 10999)'), 'local')
})

test('未拉取 connectInfo 时按 gamePort 兜底生成本机直连并提取地址预览', () => {
  assert.equal(resolveConnectCommand(null, 'local', { gamePort: 10999 }), 'c_connect("127.0.0.1", 10999)')
  assert.equal(resolveConnectCommand(null, 'public', { gamePort: 10999 }), '')
  assert.equal(extractConnectEndpoint('c_connect("192.168.1.8", 10999, "secret")'), '192.168.1.8:10999')
  assert.equal(extractConnectEndpoint(''), '')
})
