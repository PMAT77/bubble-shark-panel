import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import DstLobbyBrowser from '../index.vue'

const {
  getLobbyRegionsMock,
  searchLobbyRoomsMock,
  getLobbyRoomDetailMock,
  copyMock,
  pushMock,
} = vi.hoisted(() => ({
  getLobbyRegionsMock: vi.fn(),
  searchLobbyRoomsMock: vi.fn(),
  getLobbyRoomDetailMock: vi.fn(),
  copyMock: vi.fn().mockResolvedValue(true),
  pushMock: vi.fn(),
}))

let grantedPermissions = new Set<string>(['lobby:read', 'instance:read', 'settings:write'])

vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-router')>()
  return {
    ...actual,
    useRoute: () => ({ name: 'dstLobby', path: '/games/dst/lobby', params: {}, query: {} }),
    useRouter: () => ({ push: pushMock }),
  }
})

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({
    auth: (key: string) => grantedPermissions.has(key),
  }),
}))

vi.mock('@/api/modules/lobby', () => ({
  default: {
    getLobbyRegions: getLobbyRegionsMock,
    searchLobbyRooms: searchLobbyRoomsMock,
    getLobbyRoomDetail: getLobbyRoomDetailMock,
    getLobbyTokenStatus: vi.fn(),
    saveLobbyToken: vi.fn(),
  },
}))

vi.mock('@/utils/copyToClipboard', () => ({
  copyTextToClipboard: copyMock,
}))

vi.mock('naive-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('naive-ui')>()
  return {
    ...actual,
    useMessage: () => ({
      success: vi.fn(),
      error: vi.fn(),
      warning: vi.fn(),
      info: vi.fn(),
    }),
  }
})

describe('games/dst/lobby/index.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    grantedPermissions = new Set(['lobby:read', 'instance:read', 'settings:write'])
    getLobbyRegionsMock.mockResolvedValue({
      data: {
        regions: [{ id: 'ap-east-1', label: '亚太东区（香港）' }],
        defaultRegion: 'ap-east-1',
        tokenStatus: { configured: true, source: 'instance', maskedToken: 'pds-****1234', fallbackInstanceName: '主服' },
        cachedAt: '2026-12-27T06:00:00.000Z',
      },
    })
    searchLobbyRoomsMock.mockResolvedValue({
      data: {
        region: 'ap-east-1',
        platform: 'Steam',
        totalInRegion: 120,
        filteredTotal: 1,
        page: 1,
        pageSize: 25,
        cachedAt: '2026-12-27T06:00:00.000Z',
        fromCache: false,
        refreshCooldownSec: 10,
        warnings: [],
        tokenStatus: { configured: true, source: 'instance', maskedToken: 'pds-****1234', fallbackInstanceName: '主服' },
        ownInstances: [
          {
            instanceId: 'inst-1',
            instanceName: '泡泡鲨主服',
            clusterName: '泡泡鲨公网房',
            status: 'running',
            foundInLobby: true,
            matchedRowId: 'row-1',
            matchedRegion: 'ap-east-1',
            matchLevel: 'exact',
          },
        ],
        items: [
          {
            rowId: 'row-1',
            region: 'ap-east-1',
            platform: 'Steam',
            name: '泡泡鲨公网房',
            host: 'BubbleShark',
            address: '1.2.3.4',
            port: 10999,
            connected: 3,
            maxConnections: 6,
            mode: 'survival',
            intent: 'cooperative',
            season: 'autumn',
            day: 24,
            hasPassword: false,
            pvp: false,
            dedicated: true,
            hasMods: true,
            clanOnly: false,
            tags: ['中文', '长期'],
            version: 660000,
            connectCommand: 'c_connect("1.2.3.4", 10999)',
            ownInstance: { instanceId: 'inst-1', instanceName: '泡泡鲨主服', matchLevel: 'exact' },
          },
        ],
      },
    })
  })

  it('renders lobby room table and own public instance verification bar', async () => {
    const wrapper = mount(DstLobbyBrowser, {
      global: {
        stubs: {
          FaPageMain: { template: '<div><slot name="title" /><slot /></div>' },
          FaIcon: { template: '<span />' },
        },
      },
    })
    await flushPromises()
    expect(getLobbyRegionsMock).toHaveBeenCalledTimes(1)
    expect(searchLobbyRoomsMock).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toContain('Klei 联机大厅')
    expect(wrapper.text()).toContain('本面板公开服核验')
    expect(wrapper.text()).toContain('泡泡鲨公网房')
    expect(wrapper.text()).toContain('已上大厅')
    expect(wrapper.text()).toContain('我的服 · 泡泡鲨主服')
  })
})
