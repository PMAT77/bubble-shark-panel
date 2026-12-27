import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { after, before, beforeEach, describe, it } from 'node:test'
import { lobbySearchQuerySchema } from '../../../../../shared/contracts/lobby'
import { closeDatabase, initDatabase, saveSystemLobbyToken, type DbGameInstance } from '../../../shared/db'
import {
  buildLobbyConnectCommand,
  fetchLobbyRegions,
  fetchLobbyRoomDetail,
  getLobbyTokenStatus,
  parseLobbyDataLua,
  parseLobbyModsInfo,
  parseLobbyPlayersLua,
  resetLobbyCachesForTest,
  searchLobbyRooms,
  setLobbyHttpFetcherForTest,
} from './klei-lobby'

function mockResponse(body: Buffer | string, status = 200) {
  return {
    status,
    headers: { get: () => null },
    buffer: Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'),
  }
}

describe('klei-lobby', () => {
  let tmpDir: string
  let previousDbPath: string | undefined

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-klei-lobby-test-'))
    previousDbPath = process.env.DB_PATH
    const dbPath = path.join(tmpDir, 'panel.sqlite')
    process.env.DB_PATH = dbPath
    await initDatabase(
      dbPath,
      path.resolve(process.cwd(), 'server/drizzle'),
      { seedDevelopmentUsers: false },
    )
  })

  beforeEach(async () => {
    resetLobbyCachesForTest()
    setLobbyHttpFetcherForTest(null)
    await saveSystemLobbyToken(null)
  })

  after(() => {
    resetLobbyCachesForTest()
    setLobbyHttpFetcherForTest(null)
    closeDatabase()
    if (previousDbPath === undefined) {
      delete process.env.DB_PATH
    }
    else {
      process.env.DB_PATH = previousDbPath
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('safely parses Klei Lua data, players, mods_info, and connect commands', () => {
    assert.deepEqual(
      parseLobbyDataLua('return { day=42, dayselapsedinseason=5, daysleftinseason=15 }'),
      { day: 42, daysElapsedInSeason: 5, daysLeftInSeason: 15 },
    )
    assert.deepEqual(
      parseLobbyDataLua('os.execute("bad")'),
      { day: null, daysElapsedInSeason: null, daysLeftInSeason: null },
    )

    const players = parseLobbyPlayersLua(
      'return { { name="泡泡鲨", prefab="wendy", colour="f5a623", netid="KU_1234" }, { name="测试", prefab="WILSON", colour="invalid" } }',
    )
    assert.deepEqual(players, [
      { name: '泡泡鲨', prefab: 'wendy', colour: '#f5a623', netId: 'KU_1234' },
      { name: '测试', prefab: 'wilson', colour: null, netId: null },
    ])

    const mods = parseLobbyModsInfo([
      'workshop-378160973', 'Global Positions', '1.7.4', '1.7.4', true,
      'workshop-1207269058', 'Simple Health Bar DST', '2.21', '2.21', false,
    ])
    assert.deepEqual(mods, [
      { workshopId: '378160973', name: 'Global Positions', version: '1.7.4', enabled: true },
      { workshopId: '1207269058', name: 'Simple Health Bar DST', version: '2.21', enabled: false },
    ])

    assert.equal(buildLobbyConnectCommand('1.2.3.4', 10999), 'c_connect("1.2.3.4", 10999)')
    assert.equal(buildLobbyConnectCommand('bad";os.execute()', 10999), null)
  })

  it('fetches gzipped region lists, caches them, filters, sorts, and highlights own public instances', async () => {
    const instDir = path.join(tmpDir, 'inst-alpha')
    const clusterDir = path.join(instDir, 'klei-storage', 'DoNotStarveTogether', 'Cluster_1')
    fs.mkdirSync(path.join(clusterDir, 'Master'), { recursive: true })
    fs.writeFileSync(path.join(clusterDir, 'cluster.ini'), [
      '[GAMEPLAY]',
      'game_mode = survival',
      'max_players = 6',
      '[NETWORK]',
      'cluster_name = 泡泡鲨测试公网房',
      'offline_cluster = false',
      'lan_only_cluster = false',
    ].join('\n'))
    fs.writeFileSync(path.join(clusterDir, 'Master', 'server.ini'), '[NETWORK]\nserver_port = 10999\n')

    const fakeInstance = {
      id: 'inst-1',
      name: '我的主服',
      gameCode: 'dst',
      status: 'running',
      installPath: instDir,
      gamePort: 10999,
    } as unknown as DbGameInstance

    let listFetchCount = 0
    const gzPayload = zlib.gzipSync(Buffer.from(JSON.stringify({
      GET: [
        {
          __rowId: 'row-other-busy',
          name: '满员高人气房',
          host: 'HostA',
          __addr: '8.8.8.8',
          port: 11001,
          connected: 6,
          maxconnections: 6,
          mode: 'endless',
          intent: 'cooperative',
          season: 'winter',
          data: 'return { day=120 }',
          password: true,
          mods: true,
          dedicated: true,
          tags: '中文,无尽',
        },
        {
          __rowId: 'row-mine',
          name: '泡泡鲨测试公网房',
          host: 'BubbleShark',
          __addr: '1.2.3.4',
          port: 10999,
          connected: 2,
          maxconnections: 6,
          mode: 'survival',
          intent: 'cooperative',
          season: 'autumn',
          data: 'return { day=18 }',
          password: false,
          mods: false,
          dedicated: true,
          tags: '新手友好',
        },
      ],
    }), 'utf8'))

    setLobbyHttpFetcherForTest(async (url) => {
      if (url.includes('regioncapabilities-v2.json')) {
        return mockResponse(JSON.stringify({ LobbyRegions: [{ Region: 'ap-east-1' }, { Region: 'us-east-1' }] }))
      }
      if (url.includes('ap-east-1-Steam.json.gz')) {
        listFetchCount += 1
        return mockResponse(gzPayload)
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const regions = await fetchLobbyRegions()
    assert.equal(regions.defaultRegion, 'ap-east-1')
    assert.equal(regions.regions.length, 2)

    const query = lobbySearchQuerySchema.parse({
      region: 'ap-east-1',
      platform: 'Steam',
      pinOwnFirst: true,
    })
    const first = await searchLobbyRooms(query, [fakeInstance])
    assert.equal(listFetchCount, 1)
    assert.equal(first.fromCache, false)
    assert.equal(first.items.length, 2)
    // 本面板公开服置顶并精确匹配
    assert.equal(first.items[0]?.rowId, 'row-mine')
    assert.deepEqual(first.items[0]?.ownInstance, {
      instanceId: 'inst-1',
      instanceName: '我的主服',
      matchLevel: 'exact',
    })
    assert.equal(first.ownInstances[0]?.foundInLobby, true)

    // 命中缓存，不重复请求上游；测试筛选有空位+无密码
    const filtered = await searchLobbyRooms(
      lobbySearchQuerySchema.parse({
        region: 'ap-east-1',
        platform: 'Steam',
        hasVacancy: true,
        hasPassword: 'no',
      }),
      [fakeInstance],
    )
    assert.equal(listFetchCount, 1)
    assert.equal(filtered.fromCache, true)
    assert.equal(filtered.items.length, 1)
    assert.equal(filtered.items[0]?.rowId, 'row-mine')
  })

  it('downgrades gracefully without token, and uses system encrypted token for room detail', async () => {
    // 无令牌时优雅降级
    const degraded = await fetchLobbyRoomDetail(
      { region: 'ap-east-1', rowId: 'row-detail-1', platform: 'Steam' },
      [],
    )
    assert.equal(degraded.detailAvailable, false)
    assert.equal(degraded.unavailableReason, 'TOKEN_REQUIRED')
    assert.equal(degraded.tokenStatus.source, 'none')

    // 保存系统级加密令牌后可拉取深度详情，且令牌绝不外泄明文
    await saveSystemLobbyToken('pds-g^KU_test_token_123456')
    const status = await getLobbyTokenStatus()
    assert.equal(status.configured, true)
    assert.equal(status.source, 'system')
    assert.equal(status.maskedToken, 'pds-****3456')

    let receivedToken = ''
    setLobbyHttpFetcherForTest(async (url, opts) => {
      assert.equal(url, 'https://lobby-v2-ap-east-1.klei.com/lobby/read')
      const body = JSON.parse(opts.body ?? '{}') as { __token?: string }
      receivedToken = body.__token ?? ''
      return mockResponse(JSON.stringify({
        GET: [{
          __rowId: 'row-detail-1',
          name: '详情测试服',
          host: 'Owner',
          __addr: '9.9.9.9',
          port: 10999,
          connected: 1,
          maxconnections: 8,
          mode: 'survival',
          intent: 'cooperative',
          season: 'spring',
          password: true,
          mods: true,
          dedicated: true,
          desc: '欢迎萌新一起开荒',
          data: 'return { day=55, dayselapsedinseason=4, daysleftinseason=16 }',
          players: 'return { { name="Wilson01", prefab="wilson", colour="ffffff" } }',
          mods_info: ['workshop-378160973', 'Global Positions', '1.7', '1.7', true],
          secondaries: { s1: { id: '2' } },
        }],
      }))
    })

    const result = await fetchLobbyRoomDetail(
      { region: 'ap-east-1', rowId: 'row-detail-1', platform: 'Steam' },
      [],
    )
    assert.equal(receivedToken, 'pds-g^KU_test_token_123456')
    assert.equal(result.detailAvailable, true)
    assert.equal(result.detail?.description, '欢迎萌新一起开荒')
    assert.equal(result.detail?.day, 55)
    assert.equal(result.detail?.players.length, 1)
    assert.equal(result.detail?.mods.length, 1)
    assert.equal(result.detail?.secondariesCount, 1)
    assert.equal(result.detail?.connectCommandWithPasswordHint, 'c_connect("9.9.9.9", 10999, "你的房间密码")')
  })
})
