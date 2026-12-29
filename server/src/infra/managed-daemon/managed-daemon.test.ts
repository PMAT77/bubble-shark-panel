import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { gzipSync } from 'node:zlib'
import tar from 'tar-stream'
import {
  computeFrpcConnectionFingerprint,
  getCurrentPlatformArchKey,
  isValidEasyTierPeerUri,
  MANAGED_DAEMON_PROFILES,
  renderEasyTierToml,
  renderFrpcToml,
} from './profiles'
import {
  extractVerifiedTarGzArchive,
  extractVerifiedZipArchive,
  resolveManagedAssetPaths,
  verifyInstalledAsset,
} from './asset-manager'
import { resolveDockerDaemonHostBinds } from './supervisor'
import { pluginKvGet, pluginKvSet } from '../../plugins/config-store'
import { loadPluginDirectory } from '../../plugins/manifest'
import { verifyOfficialBundledPluginIntegrity } from '../../plugins/bundled-plugins'
import { startCapabilityServer } from '../../plugins/capability-server'
import { redactSensitiveText } from '../../shared/security/redactor'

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

  it('capability-server 禁止跨插件越权操控对方受控守护进程', async () => {
    const granted = new Map([
      ['official-easytier', new Set(['daemon:managed-binary'] as const)],
      ['official-frp', new Set(['daemon:managed-binary'] as const)],
    ])
    const server = await startCapabilityServer({
      grantedCapabilities: granted as never,
      isOfficialTrusted: () => true,
    })
    try {
      const etToken = server.issuePluginToken('official-easytier')
      const res1 = await fetch(`${server.baseUrl}/capabilities/daemon/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-bsp-plugin-token': etToken },
        body: JSON.stringify({ profileId: 'frpc' }),
      })
      assert.equal(res1.status, 403)

      const frpToken = server.issuePluginToken('official-frp')
      const res2 = await fetch(`${server.baseUrl}/capabilities/daemon/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-bsp-plugin-token': frpToken },
        body: JSON.stringify({ profileId: 'easytier' }),
      })
      assert.equal(res2.status, 403)
    }
    finally {
      await server.close()
    }
  })
})

async function buildTarGzFixture(entries: Array<{ name: string, type?: 'file' | 'symlink' | 'directory', content?: Buffer, linkname?: string }>): Promise<Buffer> {
  const pack = tar.pack()
  const chunks: Buffer[] = []
  const collected = new Promise<Buffer>((resolve, reject) => {
    pack.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    pack.once('end', () => resolve(Buffer.concat(chunks)))
    pack.once('error', reject)
  })
  for (const item of entries) {
    if (item.type === 'symlink') {
      pack.entry({ name: item.name, type: 'symlink', linkname: item.linkname ?? '/etc/passwd' })
    }
    else if (item.type === 'directory') {
      pack.entry({ name: item.name, type: 'directory' })
    }
    else {
      const buf = item.content ?? Buffer.alloc(0)
      pack.entry({ name: item.name, type: 'file', size: buf.length }, buf)
    }
  }
  pack.finalize()
  return gzipSync(await collected)
}

describe('frpc TOML renderer, tar.gz extractor & Docker binds', () => {
  it('renderFrpcToml 强制 localIP=127.0.0.1 并拦截非托管端口、面板端口与非法协议', () => {
    const allowed = new Set(['udp:10999', 'udp:11000', 'tcp:16262'])
    const toml = renderFrpcToml(
      {
        serverAddr: 'frp.example.com',
        serverPort: 7000,
        authToken: 'tok"en\\123',
        protocol: 'tcp',
        tlsEnable: true,
        user: 'home-nas',
        metadatas: { node: 'main' },
        proxies: [
          { name: 'dst-master', type: 'udp', localPort: 10999, remotePort: 10999 },
          { name: 'pz-stream', type: 'tcp', localPort: 16262, remotePort: 16262 },
        ],
      },
      { port: 17400, user: 'bsp-u', password: 'bsp-p' },
      { allowedPorts: allowed, blockedPorts: new Set([22, 9527]) },
    )
    assert.match(toml, /serverAddr = "frp\.example\.com"/)
    assert.match(toml, /token = "tok\\"en\\\\123"/)
    assert.match(toml, /localIP = "127\.0\.0\.1"/)
    assert.match(toml, /\[webServer\]/)
    assert.match(toml, /addr = "127\.0\.0\.1"/)
    assert.match(toml, /loginFailExit = false/)

    // 拦截非托管端口
    assert.throws(() => renderFrpcToml(
      {
        serverAddr: 'frp.example.com',
        serverPort: 7000,
        authToken: 'x',
        protocol: 'tcp',
        tlsEnable: true,
        user: '',
        metadatas: {},
        proxies: [{ name: 'evil', type: 'tcp', localPort: 8888, remotePort: 8888 }],
      },
      { port: 17400, user: 'u', password: 'p' },
      { allowedPorts: allowed, blockedPorts: new Set([22, 9527]) },
    ), /不属于面板托管/)

    // 拦截黑名单面板端口
    assert.throws(() => renderFrpcToml(
      {
        serverAddr: 'frp.example.com',
        serverPort: 7000,
        authToken: 'x',
        protocol: 'tcp',
        tlsEnable: true,
        user: '',
        metadatas: {},
        proxies: [{ name: 'panel', type: 'tcp', localPort: 9527, remotePort: 9527 }],
      },
      { port: 17400, user: 'u', password: 'p' },
      { allowedPorts: new Set(['tcp:9527']), blockedPorts: new Set([22, 9527]) },
    ), /禁止穿透/)

    // 指纹只随公共连接字段变化，不随 proxies 变化
    const fp1 = computeFrpcConnectionFingerprint({
      serverAddr: 'frp.example.com', serverPort: 7000, authToken: 'a', protocol: 'tcp', tlsEnable: true, user: '', metadatas: {},
    })
    const fp2 = computeFrpcConnectionFingerprint({
      serverAddr: 'frp.example.com', serverPort: 7000, authToken: 'b', protocol: 'tcp', tlsEnable: true, user: '', metadatas: {},
    })
    assert.notEqual(fp1, fp2)
  })

  it('extractVerifiedTarGzArchive 仅提取白名单文件并拒绝符号链接/路径穿越/篡改哈希', async () => {
    const dir = makeTempDir('bsp-targz-')
    const binContent = Buffer.from('#!/bin/sh\necho frpc\n')
    const binSha = createHash('sha256').update(binContent).digest('hex')

    const goodTarGz = await buildTarGzFixture([
      { name: 'frp_0.72.1_linux_amd64/', type: 'directory' },
      { name: 'frp_0.72.1_linux_amd64/frpc', type: 'file', content: binContent },
      { name: 'frp_0.72.1_linux_amd64/frps', type: 'file', content: Buffer.from('ignored') },
    ])
    const goodPath = path.join(dir, 'good.tar.gz')
    fs.writeFileSync(goodPath, goodTarGz)
    const goodSha = createHash('sha256').update(goodTarGz).digest('hex')
    const targetDir = path.join(dir, 'out')

    const okRes = await extractVerifiedTarGzArchive(goodPath, targetDir, {
      archiveFileName: 'good.tar.gz',
      archiveFormat: 'tar.gz',
      archiveSha256: goodSha,
      downloadUrls: [],
      allowedFiles: { frpc: binSha },
      coreBinary: 'frpc',
      cliBinary: 'frpc',
    })
    assert.equal(okRes.ok, true)
    assert.equal(fs.existsSync(path.join(targetDir, 'frpc')), true)
    assert.equal(fs.existsSync(path.join(targetDir, 'frps')), false)

    // 符号链接被拒
    const symlinkTarGz = await buildTarGzFixture([
      { name: 'frp/evil', type: 'symlink', linkname: '/etc/shadow' },
    ])
    const symlinkPath = path.join(dir, 'sym.tar.gz')
    fs.writeFileSync(symlinkPath, symlinkTarGz)
    const symRes = await extractVerifiedTarGzArchive(symlinkPath, path.join(dir, 'out-sym'), {
      archiveFileName: 'sym.tar.gz',
      archiveFormat: 'tar.gz',
      archiveSha256: createHash('sha256').update(symlinkTarGz).digest('hex'),
      downloadUrls: [],
      allowedFiles: { frpc: binSha },
      coreBinary: 'frpc',
      cliBinary: 'frpc',
    })
    assert.equal(symRes.ok, false)
    if (!symRes.ok) assert.match(symRes.message, /符号链接/)

    // 路径穿越被拒
    const slipTarGz = await buildTarGzFixture([
      { name: '../escape/frpc', type: 'file', content: binContent },
    ])
    const slipPath = path.join(dir, 'slip.tar.gz')
    fs.writeFileSync(slipPath, slipTarGz)
    const slipRes = await extractVerifiedTarGzArchive(slipPath, path.join(dir, 'out-slip'), {
      archiveFileName: 'slip.tar.gz',
      archiveFormat: 'tar.gz',
      archiveSha256: createHash('sha256').update(slipTarGz).digest('hex'),
      downloadUrls: [],
      allowedFiles: { frpc: binSha },
      coreBinary: 'frpc',
      cliBinary: 'frpc',
    })
    assert.equal(slipRes.ok, false)
    if (!slipRes.ok) assert.match(slipRes.message, /非法路径/)

    // 整包 SHA-256 正确但包内单文件内容被篡改（与 allowedFiles.frpc 哈希不符）
    const tamperedBin = Buffer.from('#!/bin/sh\necho tampered\n')
    const tamperedTarGz = await buildTarGzFixture([
      { name: 'frp_0.72.1_linux_amd64/frpc', type: 'file', content: tamperedBin },
    ])
    const tamperedPath = path.join(dir, 'tampered.tar.gz')
    const tamperedOutDir = path.join(dir, 'out-tampered')
    fs.writeFileSync(tamperedPath, tamperedTarGz)
    const tamperedRes = await extractVerifiedTarGzArchive(tamperedPath, tamperedOutDir, {
      archiveFileName: 'tampered.tar.gz',
      archiveFormat: 'tar.gz',
      archiveSha256: createHash('sha256').update(tamperedTarGz).digest('hex'),
      downloadUrls: [],
      allowedFiles: { frpc: binSha },
      coreBinary: 'frpc',
      cliBinary: 'frpc',
    })
    assert.equal(tamperedRes.ok, false)
    if (!tamperedRes.ok) assert.match(tamperedRes.message, /SHA-256/)
    assert.equal(fs.existsSync(path.join(tamperedOutDir, 'frpc')), false)
  })

  it('verifyInstalledAsset 在安装元数据存在但核心程序缺失时提示拦截引导', async () => {
    const dir = makeTempDir('bsp-missing-bin-')
    const prevDataRoot = process.env.BSP_DATA_ROOT
    process.env.BSP_DATA_ROOT = dir
    try {
      const resolved = resolveManagedAssetPaths('frpc', getCurrentPlatformArchKey())
      assert.ok(resolved)
      fs.mkdirSync(resolved.assetDir, { recursive: true })
      fs.writeFileSync(path.join(resolved.assetDir, '.installed-meta.json'), JSON.stringify({
        archiveFileName: resolved.platformAsset.archiveFileName,
        coreBinary: resolved.platformAsset.coreBinary,
        installedAt: new Date().toISOString(),
      }), 'utf8')
      const verified = await verifyInstalledAsset('frpc', getCurrentPlatformArchKey())
      assert.equal(verified.ready, false)
      assert.equal(verified.sha256Verified, false)
      if (process.platform === 'win32') {
        assert.match(verified.error ?? '', /Windows Defender/)
        assert.equal((verified.error ?? '').includes(resolved.assetDir), true)
      }
    }
    finally {
      if (prevDataRoot === undefined) delete process.env.BSP_DATA_ROOT
      else process.env.BSP_DATA_ROOT = prevDataRoot
    }
  })

  it('resolveDockerDaemonHostBinds 正确解析 bind 与 volume 子目录挂载且不暴露 /app/data 根目录', async () => {
    const bindDocker = {
      getContainer: () => ({
        inspect: async () => ({
          Mounts: [{ Type: 'bind', Source: '/opt/bsp/data', Destination: '/app/data' }],
        }),
      }),
    }
    const binds = await resolveDockerDaemonHostBinds(
      bindDocker as never,
      'frpc',
      '/app/data/runtime/network-tools/frpc/v0.72.1/linux-x64',
      '/app/data/runtime/network-tools/cfg/frpc',
      { inContainer: true, dataMountDest: '/app/data', containerRef: 'bsp-panel' },
    )
    assert.deepEqual(binds, [
      '/opt/bsp/data/runtime/network-tools/frpc/v0.72.1/linux-x64:/opt/bsp-frpc:ro',
      '/opt/bsp/data/runtime/network-tools/cfg/frpc:/run/bsp-frpc:ro',
    ])

    const volumeDocker = {
      getContainer: () => ({
        inspect: async () => ({
          Mounts: [{ Type: 'volume', Name: 'bsp-data', Destination: '/app/data' }],
        }),
      }),
      getVolume: () => ({
        inspect: async () => ({ Mountpoint: '/var/lib/docker/volumes/bsp-data/_data' }),
      }),
    }
    const volBinds = await resolveDockerDaemonHostBinds(
      volumeDocker as never,
      'easytier',
      '/app/data/runtime/network-tools/easytier/v2.7.2/linux-x64',
      '/app/data/runtime/network-tools/cfg/easytier',
      { inContainer: true, dataMountDest: '/app/data', containerRef: 'bsp-panel' },
    )
    assert.deepEqual(volBinds, [
      '/var/lib/docker/volumes/bsp-data/_data/runtime/network-tools/easytier/v2.7.2/linux-x64:/opt/bsp-easytier:ro',
      '/var/lib/docker/volumes/bsp-data/_data/runtime/network-tools/cfg/easytier:/run/bsp-easytier:ro',
    ])
  })

  it('pluginKvSet/Get 支持 AES-256-GCM 透明加密且 redactor 脱敏带引号 token/password', () => {
    const dir = makeTempDir('bsp-enc-kv-')
    const prevDataRoot = process.env.BSP_DATA_ROOT
    const prevPluginData = process.env.BSP_PLUGIN_DATA_ROOT
    process.env.BSP_DATA_ROOT = dir
    process.env.BSP_PLUGIN_DATA_ROOT = path.join(dir, 'plugin-data')
    try {
      const saved = pluginKvSet('official-frp', 'secret.authToken', 'my-super-frp-token', { encrypt: true })
      assert.equal(saved.ok, true)
      const rawDisk = fs.readFileSync(path.join(dir, 'plugin-data', 'official-frp', 'kv.json'), 'utf8')
      assert.equal(rawDisk.includes('my-super-frp-token'), false)
      assert.match(rawDisk, /enc:v1:/)
      const read = pluginKvGet('official-frp', 'secret.authToken')
      assert.equal(read.ok, true)
      if (read.ok) assert.equal(read.value, 'my-super-frp-token')
    }
    finally {
      if (prevDataRoot === undefined) delete process.env.BSP_DATA_ROOT
      else process.env.BSP_DATA_ROOT = prevDataRoot
      if (prevPluginData === undefined) delete process.env.BSP_PLUGIN_DATA_ROOT
      else process.env.BSP_PLUGIN_DATA_ROOT = prevPluginData
    }

    const redacted = redactSensitiveText('token = "super-secret-xyz"\npassword = "admin-pass-999"\nwebServer.password = "ws-pass"').text
    assert.equal(redacted.includes('super-secret-xyz'), false)
    assert.equal(redacted.includes('admin-pass-999'), false)
    assert.equal(redacted.includes('ws-pass'), false)
  })
})
