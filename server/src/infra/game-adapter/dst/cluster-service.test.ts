import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import type { ClusterSavePayload } from '../../../../../shared/contracts/cluster'
import type { DbGameInstance } from '../../../shared/db/index'
import { getClusterConfig, resolveClusterPaths, resolveInstanceInstallPath, saveClusterConfig } from './cluster-service'
import { resolveCavesServerIniPath } from './shard-layout'

const tempDirs: string[] = []

function createTempInstallDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-cluster-'))
  tempDirs.push(dir)
  return dir
}

function buildInstance(installPath: string | null, id = 'test-instance'): DbGameInstance {
  return {
    id,
    nodeId: 'local-node',
    name: 'Test DST',
    gameCode: '343050',
    status: 'stopped',
    installPath,
    configPath: null,
    queryPort: null,
    gamePort: 10999,
    rconPort: null,
    containerId: null,
    runtimePid: null,
    runtimeStartedAt: null,
    lastCommand: null,
    lastError: null,
    lastErrorPhase: null,
    runtimeWarning: null,
    runtimeReadyAt: null,
    runtimeFailureKind: null,
    lastExitCode: null,
    unexpectedExitAt: null,
    installPercent: null,
    installLogStatus: null,
    installLogUpdatedAt: null,
    updateAvailable: false,
    localBuildId: null,
    remoteBuildId: null,
    updateCheckedAt: null,
    autoStart: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
}

function buildSavePayload(instanceId: string, overrides: Partial<ClusterSavePayload> = {}): ClusterSavePayload {
  return {
    instanceId,
    networkMode: 'offline',
    clusterName: 'Wizard Room',
    clusterDescription: '',
    clusterPassword: '',
    gameMode: 'survival',
    maxPlayers: 6,
    pvp: false,
    pauseWhenEmpty: true,
    voteEnabled: true,
    clusterIntention: 'cooperative',
    tickRate: 15,
    maxSnapshots: 6,
    shardEnabled: false,
    bindIp: '127.0.0.1',
    masterIp: '127.0.0.1',
    masterPort: 10888,
    clusterKey: 'supersecretkey',
    steamGroupOnly: false,
    steamGroupId: '0',
    steamGroupAdmins: false,
    ...overrides,
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('cluster-service', () => {
  it('resolves install path from db value', () => {
    const installPath = createTempInstallDir()
    assert.equal(resolveInstanceInstallPath(buildInstance(installPath)), installPath)
  })

  it('persists cluster.ini and reads it back after save', () => {
    const installPath = createTempInstallDir()
    const instance = buildInstance(installPath)
    saveClusterConfig(instance, {
      instanceId: instance.id,
      networkMode: 'offline',
      clusterName: 'My Saved Room',
      clusterDescription: 'desc',
      clusterPassword: 'pwd',
      gameMode: 'survival',
      maxPlayers: 10,
      pvp: true,
      pauseWhenEmpty: false,
      voteEnabled: true,
      clusterIntention: 'cooperative',
      tickRate: 20,
      maxSnapshots: 8,
      shardEnabled: true,
      bindIp: '127.0.0.1',
      masterIp: '127.0.0.1',
      masterPort: 10999,
      clusterKey: 'secret-key',
      steamGroupOnly: false,
      steamGroupId: '12345',
      steamGroupAdmins: false,
    })

    const loaded = getClusterConfig(instance)
    assert.equal(loaded.clusterName, 'My Saved Room')
    assert.equal(loaded.clusterLanguage, 'zh')
    assert.equal(loaded.clusterTokenMasked, null)
    assert.equal(loaded.maxPlayers, 10)
    assert.equal(loaded.pvp, true)
    assert.equal(loaded.shardEnabled, true)
    assert.equal(loaded.steamGroupId, '12345')
  })

  it('does not return plaintext cluster token on read', () => {
    const installPath = createTempInstallDir()
    const instance = buildInstance(installPath)
    const token = 'pds-g^KU_testtoken123='
    saveClusterConfig(instance, {
      instanceId: instance.id,
      networkMode: 'public',
      clusterName: 'Public Room',
      clusterDescription: '',
      clusterPassword: 'room-secret',
      gameMode: 'survival',
      maxPlayers: 6,
      pvp: false,
      pauseWhenEmpty: true,
      voteEnabled: true,
      clusterIntention: 'cooperative',
      tickRate: 15,
      maxSnapshots: 6,
      shardEnabled: false,
      bindIp: '127.0.0.1',
      masterIp: '127.0.0.1',
      masterPort: 10888,
      clusterKey: 'supersecretkey',
      steamGroupOnly: false,
      steamGroupId: '0',
      steamGroupAdmins: false,
      clusterToken: token,
    })

    const loaded = getClusterConfig(instance)
    assert.equal(loaded.clusterPassword, 'room-secret')
    assert.equal(loaded.clusterTokenConfigured, true)
    assert.match(loaded.clusterTokenMasked ?? '', /^pds-\*\*\*\*/)
    assert.ok(!('clusterToken' in loaded))
  })

  it('starts a new instance offline and persists the token when saved in public mode', () => {
    const installPath = createTempInstallDir()
    const instance = buildInstance(installPath)
    const paths = resolveClusterPaths(installPath)
    const initial = getClusterConfig(instance)

    assert.equal(initial.networkMode, 'offline')
    assert.equal(initial.clusterTokenConfigured, false)
    assert.equal(fs.existsSync(paths.clusterTokenPath), false)

    const token = 'pds-g^KU_wizardtoken123='
    saveClusterConfig(instance, buildSavePayload(instance.id, {
      networkMode: 'public',
      clusterToken: token,
    }))

    const loaded = getClusterConfig(instance)
    assert.equal(loaded.networkMode, 'public')
    assert.equal(loaded.clusterTokenConfigured, true)
    assert.match(loaded.clusterTokenMasked ?? '', /^pds-\*\*\*\*/)
    assert.ok(!('clusterToken' in loaded))
    assert.match(fs.readFileSync(paths.clusterIniPath, 'utf8'), /offline_cluster = false/)
    assert.match(fs.readFileSync(paths.clusterIniPath, 'utf8'), /lan_only_cluster = false/)
    assert.equal(fs.readFileSync(paths.clusterTokenPath, 'utf8').trim(), token)
  })

  it('rejects a new token in non-public modes without changing files', () => {
    const installPath = createTempInstallDir()
    const instance = buildInstance(installPath)
    const paths = resolveClusterPaths(installPath)
    getClusterConfig(instance)
    const iniBefore = fs.readFileSync(paths.clusterIniPath, 'utf8')

    for (const networkMode of ['offline', 'lan_only'] as const) {
      assert.throws(
        () => saveClusterConfig(instance, buildSavePayload(instance.id, {
          networkMode,
          clusterToken: 'pds-g^KU_rejectedtoken123=',
        })),
        /仅公网联机模式可以保存 Klei 集群令牌/,
      )
    }

    assert.equal(fs.existsSync(paths.clusterTokenPath), false)
    assert.equal(fs.readFileSync(paths.clusterIniPath, 'utf8'), iniBefore)
    assert.equal(getClusterConfig(instance).networkMode, 'offline')
  })

  it('keeps an existing token when switching back to offline without a new token', () => {
    const installPath = createTempInstallDir()
    const instance = buildInstance(installPath)
    const paths = resolveClusterPaths(installPath)
    const token = 'pds-g^KU_retainedtoken123='
    saveClusterConfig(instance, buildSavePayload(instance.id, {
      networkMode: 'public',
      clusterToken: token,
    }))

    saveClusterConfig(instance, buildSavePayload(instance.id, { networkMode: 'offline' }))

    const loaded = getClusterConfig(instance)
    assert.equal(loaded.networkMode, 'offline')
    assert.equal(loaded.clusterTokenConfigured, true)
    assert.equal(fs.readFileSync(paths.clusterTokenPath, 'utf8').trim(), token)
    assert.match(fs.readFileSync(paths.clusterIniPath, 'utf8'), /offline_cluster = true/)
  })

  it('auto-scaffolds caves config when enabling shard on room save', () => {
    const installPath = createTempInstallDir()
    const instance = buildInstance(installPath)
    saveClusterConfig(instance, {
      instanceId: instance.id,
      networkMode: 'offline',
      clusterName: 'Shard Room',
      clusterDescription: '',
      clusterPassword: '',
      gameMode: 'survival',
      maxPlayers: 6,
      pvp: false,
      pauseWhenEmpty: true,
      voteEnabled: true,
      clusterIntention: 'cooperative',
      tickRate: 15,
      maxSnapshots: 6,
      shardEnabled: true,
      bindIp: '127.0.0.1',
      masterIp: '127.0.0.1',
      masterPort: 10888,
      clusterKey: 'secret-key',
      steamGroupOnly: false,
      steamGroupId: '0',
      steamGroupAdmins: false,
    })
    const cavesIni = resolveCavesServerIniPath(installPath)
    assert.ok(fs.existsSync(cavesIni))
    const content = fs.readFileSync(cavesIni, 'utf8')
    assert.match(content, /is_master = false/)
    assert.match(content, /server_port = 11000/)
  })

  it('reports caves-not-ready as a warning instead of a hint', () => {
    const installPath = createTempInstallDir()
    const instance = buildInstance(installPath)
    saveClusterConfig(instance, {
      instanceId: instance.id,
      networkMode: 'offline',
      clusterName: 'Shard Room',
      clusterDescription: '',
      clusterPassword: '',
      gameMode: 'survival',
      maxPlayers: 6,
      pvp: false,
      pauseWhenEmpty: true,
      voteEnabled: true,
      clusterIntention: 'cooperative',
      tickRate: 15,
      maxSnapshots: 6,
      shardEnabled: true,
      bindIp: '127.0.0.1',
      masterIp: '127.0.0.1',
      masterPort: 10888,
      clusterKey: 'secret-key',
      steamGroupOnly: false,
      steamGroupId: '0',
      steamGroupAdmins: false,
    })
    // 洞穴配置就绪：无异常，提示恒为空（说明已内联到页面）
    const ready = getClusterConfig(instance)
    assert.deepEqual(ready.warnings, [])
    assert.deepEqual(ready.effectiveHints, [])

    // 洞穴配置缺失：降级为「需要处理」的警告，而不是常驻提示
    fs.rmSync(path.dirname(resolveCavesServerIniPath(installPath)), { recursive: true, force: true })
    const missing = getClusterConfig(instance)
    assert.match(missing.warnings.join('；'), /洞穴配置尚未就绪/)
    assert.deepEqual(missing.effectiveHints, [])
  })

  it('keeps caves files when disabling shard on room save', () => {
    const installPath = createTempInstallDir()
    const instance = buildInstance(installPath)
    const payload = {
      instanceId: instance.id,
      networkMode: 'offline' as const,
      clusterName: 'Shard Room',
      clusterDescription: '',
      clusterPassword: '',
      gameMode: 'survival' as const,
      maxPlayers: 6,
      pvp: false,
      pauseWhenEmpty: true,
      voteEnabled: true,
      clusterIntention: 'cooperative' as const,
      tickRate: 15,
      maxSnapshots: 6,
      shardEnabled: true,
      bindIp: '127.0.0.1',
      masterIp: '127.0.0.1',
      masterPort: 10888,
      clusterKey: 'secret-key',
      steamGroupOnly: false,
      steamGroupId: '0',
      steamGroupAdmins: false,
    }
    saveClusterConfig(instance, payload)
    assert.ok(fs.existsSync(resolveCavesServerIniPath(installPath)))
    saveClusterConfig(instance, { ...payload, shardEnabled: false })
    assert.ok(fs.existsSync(resolveCavesServerIniPath(installPath)))
    const loaded = getClusterConfig(instance)
    assert.equal(loaded.shardEnabled, false)
  })

  it('persists clusterLanguage and preserves existing disk value when omitted', () => {
    const installPath = createTempInstallDir()
    const instance = buildInstance(installPath)
    const basePayload = {
      instanceId: instance.id,
      networkMode: 'offline' as const,
      clusterName: 'Lang Room',
      clusterDescription: '',
      clusterPassword: '',
      gameMode: 'survival' as const,
      maxPlayers: 6,
      pvp: false,
      pauseWhenEmpty: true,
      voteEnabled: true,
      clusterIntention: 'cooperative' as const,
      tickRate: 15,
      maxSnapshots: 6,
      shardEnabled: false,
      bindIp: '127.0.0.1',
      masterIp: '127.0.0.1',
      masterPort: 10888,
      clusterKey: 'secret-key',
      steamGroupOnly: false,
      steamGroupId: '0',
      steamGroupAdmins: false,
    }

    saveClusterConfig(instance, { ...basePayload, clusterLanguage: 'en' })
    assert.equal(getClusterConfig(instance).clusterLanguage, 'en')

    // 请求体省略 clusterLanguage（如旧版本客户端或未携带该字段的保存调用）时保留磁盘值 en
    saveClusterConfig(instance, basePayload)
    assert.equal(getClusterConfig(instance).clusterLanguage, 'en')
  })

  it('marks clusterLanguageDefaulted on legacy cluster.ini until saved to disk', () => {
    const installPath = createTempInstallDir()
    const clusterRoot = path.join(installPath, 'klei-storage', 'DoNotStarveTogether', 'Cluster_1')
    fs.mkdirSync(clusterRoot, { recursive: true })
    fs.writeFileSync(
      path.join(clusterRoot, 'cluster.ini'),
      '[NETWORK]\ncluster_name = Legacy Save\noffline_cluster = true\nlan_only_cluster = false\n[GAMEPLAY]\ngame_mode = survival\nmax_players = 6\n',
      'utf8',
    )
    const instance = buildInstance(installPath)

    const initial = getClusterConfig(instance)
    assert.equal(initial.instanceStatus, 'stopped')
    assert.equal(initial.configDirty, false)
    assert.equal(initial.clusterLanguage, 'zh')
    assert.equal(initial.clusterLanguageDefaulted, true)

    saveClusterConfig(instance, {
      instanceId: instance.id,
      networkMode: initial.networkMode,
      clusterName: initial.clusterName,
      clusterDescription: initial.clusterDescription,
      clusterPassword: initial.clusterPassword,
      gameMode: initial.gameMode,
      maxPlayers: initial.maxPlayers,
      pvp: initial.pvp,
      pauseWhenEmpty: initial.pauseWhenEmpty,
      voteEnabled: initial.voteEnabled,
      clusterIntention: initial.clusterIntention,
      clusterLanguage: initial.clusterLanguage,
      tickRate: initial.tickRate,
      whitelistSlots: initial.whitelistSlots,
      maxSnapshots: initial.maxSnapshots,
      shardEnabled: initial.shardEnabled,
      bindIp: initial.bindIp,
      masterIp: initial.masterIp,
      masterPort: initial.masterPort,
      clusterKey: initial.clusterKey,
      steamGroupOnly: initial.steamGroupOnly,
      steamGroupId: initial.steamGroupId,
      steamGroupAdmins: initial.steamGroupAdmins,
    })

    const savedIni = fs.readFileSync(path.join(clusterRoot, 'cluster.ini'), 'utf8')
    assert.match(savedIni, /cluster_language = zh/)
    const reloaded = getClusterConfig(instance)
    assert.equal(reloaded.clusterLanguage, 'zh')
    assert.equal(reloaded.clusterLanguageDefaulted, false)
  })
})
