import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { probeLocalTcpListening, probeLocalUdpListening } from '../../infra/network/port-probe'
import { renderDirectCommand, resolveInstanceConnectTemplate, resolveInstanceEndpoints } from './instance-ports'

describe('通用游戏端口组与 UDP/TCP 监听探测', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-ports-'))

  after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('正确解析 DST 主世界、洞穴与分片内部端口（去重并标记 exposure）', () => {
    const clusterDir = path.join(tempRoot, 'klei-storage', 'DoNotStarveTogether', 'Cluster_1')
    fs.mkdirSync(path.join(clusterDir, 'Master'), { recursive: true })
    fs.mkdirSync(path.join(clusterDir, 'Caves'), { recursive: true })
    fs.writeFileSync(path.join(clusterDir, 'cluster.ini'), '[SHARD]\nshard_enabled = true\nmaster_port = 10888\n[NETWORK]\ncluster_password = secret\n', 'utf8')
    fs.writeFileSync(path.join(clusterDir, 'Master', 'server.ini'), '[NETWORK]\nserver_port = 10999\n[STEAM]\nauthentication_port = 8766\nmaster_server_port = 12346\n', 'utf8')
    fs.writeFileSync(path.join(clusterDir, 'Caves', 'server.ini'), '[NETWORK]\nserver_port = 11000\n[STEAM]\nauthentication_port = 8768\nmaster_server_port = 12348\n', 'utf8')

    const instance = { id: 'dst-1', gameCode: '343050', installPath: tempRoot, gamePort: 10999 }
    const endpoints = resolveInstanceEndpoints(instance)
    assert.equal(endpoints.filter(p => p.exposure === 'primary').length, 1)
    assert.equal(endpoints.find(p => p.exposure === 'primary')?.port, 10999)
    assert.equal(endpoints.find(p => p.exposure === 'internal')?.port, 10888)
    assert.ok(endpoints.some(p => p.port === 11000 && p.protocol === 'udp' && p.exposure === 'secondary'))

    const tpl = resolveInstanceConnectTemplate(instance, endpoints)
    assert.equal(tpl.gameTag, 'dst')
    assert.equal(tpl.hasPassword, true)
    const cmd = renderDirectCommand(tpl, '10.144.88.1', tpl.primaryPort)
    assert.equal(cmd, 'c_connect("10.144.88.1", 10999, "<密码>")')
    assert.ok(!cmd?.includes('secret'), '直连模板绝不泄露明文密码')
  })

  it('非 DST 游戏回退通用端口适配器并包含 TCP RCON', () => {
    const instance = { id: 'pz-1', gameCode: '380870', gamePort: 16261, queryPort: 16262, rconPort: 27015 }
    const endpoints = resolveInstanceEndpoints(instance)
    assert.deepEqual(
      endpoints.map(item => ({ protocol: item.protocol, port: item.port, exposure: item.exposure })),
      [
        { protocol: 'udp', port: 16261, exposure: 'primary' },
        { protocol: 'udp', port: 16262, exposure: 'secondary' },
        { protocol: 'tcp', port: 27015, exposure: 'internal' },
      ],
    )
    const tpl = resolveInstanceConnectTemplate(instance, endpoints)
    assert.equal(tpl.gameTag, 'gen')
    assert.equal(renderDirectCommand(tpl, '10.144.88.1', tpl.primaryPort), '10.144.88.1:16261')
  })

  it('准确探测本机真实 UDP 与 TCP 端口监听状态', async () => {
    const udpSrv = dgram.createSocket('udp4')
    const tcpSrv = net.createServer()
    await new Promise<void>(resolve => udpSrv.bind(0, '0.0.0.0', resolve))
    await new Promise<void>(resolve => tcpSrv.listen(0, '0.0.0.0', resolve))
    const udpPort = (udpSrv.address() as net.AddressInfo).port
    const tcpPort = (tcpSrv.address() as net.AddressInfo).port
    try {
      assert.equal(await probeLocalUdpListening(udpPort), true)
      assert.equal(await probeLocalTcpListening(tcpPort), true)
    }
    finally {
      await new Promise<void>(resolve => udpSrv.close(() => resolve()))
      await new Promise<void>(resolve => tcpSrv.close(() => resolve()))
    }
    assert.equal(await probeLocalUdpListening(udpPort), false)
    assert.equal(await probeLocalTcpListening(tcpPort), false)
  })
})
