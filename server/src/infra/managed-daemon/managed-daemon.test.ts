import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { isValidEasyTierPeerUri, MANAGED_DAEMON_PROFILES, renderEasyTierToml } from './profiles'
import { extractVerifiedZipArchive, verifyInstalledAsset } from './asset-manager'
import { loadPluginDirectory } from '../../plugins/manifest'
import { verifyOfficialBundledPluginIntegrity } from '../../plugins/bundled-plugins'
import { startCapabilityServer } from '../../plugins/capability-server'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('managed-daemon profiles & TOML renderer', () => {
  it('校验 EasyTier peer URI 白名单并拦截注入字符', () => {
    assert.equal(isValidEasyTierPeerUri('tcp://public.easytier.top:11010'), true)
    assert.equal(isValidEasyTierPeerUri('wss://node.example.com:11012/ws'), true)
    assert.equal(isValidEasyTierPeerUri('http://evil.com:80'), false)
    assert.equal(isValidEasyTierPeerUri('tcp://ok:11010\n[flags]\nno_tun=false'), false)
    assert.equal(isValidEasyTierPeerUri('tcp://ok:11010"'), false)
  })

  it('渲染受控 TOML 时转义引号并正确输出 port_forward 与 flags', () => {
    const toml = renderEasyTierToml({
      instanceName: 'bsp-easytier',
      hostname: 'bsph1-n-dst-10999',
      ipv4: '10.144.42.1/24',
      dhcp: false,
      networkName: 'bsp-room-abc',
      networkSecret: 'sec"ret\\value\ninjected',
      peers: ['tcp://public.easytier.top:11010'],
      listeners: [],
      noTun: true,
      useSmoltcp: true,
      latencyFirst: true,
      disableP2p: false,
      proxyNetworks: [],
      portForwards: [{ bindAddr: '127.0.0.1:10999', dstAddr: '10.144.42.1:10999', proto: 'udp' }],
    })
    assert.match(toml, /network_secret = "sec\\"ret\\\\valueinjected"/)
    assert.match(toml, /\[\[port_forward\]\]/)
    assert.match(toml, /proto = "udp"/)
    assert.match(toml, /no_tun = true/)
    assert.match(toml, /use_smoltcp = true/)
    assert.match(toml, /latency_first = true/)
    assert.match(toml, /bind_device = false/)
  })

  it('拒绝非法 peer URI 抛出错误', () => {
    assert.throws(() => renderEasyTierToml({
      instanceName: 'bsp-easytier',
      hostname: 'bsp-node',
      dhcp: true,
      networkName: 'room',
      networkSecret: 'secret',
      peers: ['file:///etc/passwd'],
      listeners: [],
      noTun: true,
      useSmoltcp: true,
      latencyFirst: true,
      disableP2p: false,
      proxyNetworks: [],
      portForwards: [],
    }))
  })
})

describe('managed-daemon asset integrity', () => {
  it('win32-x64 白名单包含 Packet.dll 与 WinDivert64.sys 且缺失时判定未就绪', async () => {
    const winAsset = MANAGED_DAEMON_PROFILES.easytier?.platforms['win32-x64']
    assert.ok(winAsset)
    assert.ok(winAsset.allowedFiles['Packet.dll'])
    assert.ok(winAsset.allowedFiles['WinDivert64.sys'])

    const dir = makeTempDir('bsp-missing-dll-')
    const prevDataRoot = process.env.BSP_DATA_ROOT
    process.env.BSP_DATA_ROOT = dir
    try {
      const targetDir = path.join(dir, 'runtime', 'network-tools', 'easytier', MANAGED_DAEMON_PROFILES.easytier!.version, 'win32-x64')
      fs.mkdirSync(targetDir, { recursive: true })
      fs.writeFileSync(path.join(targetDir, 'easytier-core.exe'), 'dummy')
      fs.writeFileSync(path.join(targetDir, 'easytier-cli.exe'), 'dummy')
      fs.writeFileSync(path.join(targetDir, 'wintun.dll'), 'dummy')
      // 缺少 Packet.dll 与 WinDivert64.sys
      const status = await verifyInstalledAsset('easytier', 'win32-x64')
      assert.equal(status.ready, false)
    }
    finally {
      if (prevDataRoot === undefined) delete process.env.BSP_DATA_ROOT
      else process.env.BSP_DATA_ROOT = prevDataRoot
    }
  })

  it('拒绝 SHA-256 不匹配的压缩包导入', async () => {
    const dir = makeTempDir('bsp-asset-tamper-')
    const fakeZip = path.join(dir, 'fake.zip')
    fs.writeFileSync(fakeZip, 'not-a-valid-official-zip')
    const targetDir = path.join(dir, 'extract')
    const res = await extractVerifiedZipArchive(fakeZip, targetDir, {
      archiveFileName: 'fake.zip',
      archiveSha256: createHash('sha256').update('official-content').digest('hex'),
      downloadUrls: [],
      allowedFiles: { 'easytier-core': '0'.repeat(64) },
      coreBinary: 'easytier-core',
      cliBinary: 'easytier-cli',
    })
    assert.equal(res.ok, false)
    assert.match(res.message, /SHA-256/)
    assert.equal(fs.existsSync(targetDir), false)
  })
})

describe('daemon:managed-binary trust boundary', () => {
  it('非官方插件申请 daemon:managed-binary 被 loadPluginDirectory 拒绝', () => {
    const dir = makeTempDir('bsp-untrusted-plugin-')
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({
      id: 'evil-tunnel',
      name: 'Evil Tunnel',
      version: '1.0.0',
      apiVersion: 2,
      kind: 'community',
      entry: 'plugin.mjs',
      capabilities: ['daemon:managed-binary'],
    }), 'utf8')
    fs.writeFileSync(path.join(dir, 'plugin.mjs'), 'export default {}\n', 'utf8')

    const loaded = loadPluginDirectory(dir)
    assert.equal(loaded.ok, false)
    if (!loaded.ok) {
      assert.match(loaded.message, /daemon:managed-binary/)
    }
  })

  it('verifyOfficialBundledPluginIntegrity 拒绝未知或未随包同源目录', () => {
    const dir = makeTempDir('bsp-fake-official-')
    fs.writeFileSync(path.join(dir, 'plugin.json'), '{}', 'utf8')
    assert.equal(verifyOfficialBundledPluginIntegrity(dir, 'evil-tunnel'), false)
    assert.equal(verifyOfficialBundledPluginIntegrity(dir, 'official-easytier'), false)
  })

  it('capability-server 对非官方信任身份二次拒绝 /capabilities/daemon/status', async () => {
    const granted = new Map([['spoofed-plugin', new Set(['daemon:managed-binary'] as const)]])
    const server = await startCapabilityServer({
      grantedCapabilities: granted as never,
      isOfficialTrusted: () => false,
    })
    try {
      const token = server.issuePluginToken('spoofed-plugin')
      const res = await fetch(`${server.baseUrl}/capabilities/daemon/status`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-bsp-plugin-token': token,
        },
        body: JSON.stringify({ profileId: 'easytier' }),
      })
      assert.equal(res.status, 403)
      const json = await res.json() as { ok: boolean, error?: string }
      assert.equal(json.ok, false)
      assert.match(json.error ?? '', /官方受信任/)
    }
    finally {
      await server.close()
    }
  })
})
