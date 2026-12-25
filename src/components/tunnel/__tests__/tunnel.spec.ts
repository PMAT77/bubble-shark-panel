import { flushPromises, mount } from '@vue/test-utils'
import { NMessageProvider } from 'naive-ui'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import type { InstanceTunnelInfo, TunnelAssetStatus, TunnelSharePayload, TunnelStatusSnapshot } from '../../../../shared/contracts/tunnel'
import { encodeRoomCode } from '../../../../shared/tunnel/room-code'
import InstanceTunnelCard from '../InstanceTunnelCard.vue'
import TunnelAssetModal from '../TunnelAssetModal.vue'
import TunnelJoinView from '../TunnelJoinView.vue'
import TunnelShareModal from '../TunnelShareModal.vue'

const {
  mockGetTunnelInstanceInfo,
  mockGetTunnelAssetStatus,
  mockDownloadTunnelAsset,
  mockImportTunnelAsset,
} = vi.hoisted(() => ({
  mockGetTunnelInstanceInfo: vi.fn<() => Promise<{ data: InstanceTunnelInfo }>>(),
  mockGetTunnelAssetStatus: vi.fn<() => Promise<{ data: TunnelAssetStatus }>>(),
  mockDownloadTunnelAsset: vi.fn<() => Promise<{ data: { message: string, status: TunnelAssetStatus } }>>(),
  mockImportTunnelAsset: vi.fn<() => Promise<{ data: { message: string, status: TunnelAssetStatus } }>>(),
}))

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({
    auth: (perm: string) => perm === 'tunnel:read' || perm === 'tunnel:manage',
  }),
}))

vi.mock('@/api/modules/tunnel', () => ({
  default: {
    getTunnelInstanceInfo: (...args: unknown[]) => mockGetTunnelInstanceInfo(...(args as [])),
    getTunnelAssetStatus: (...args: unknown[]) => mockGetTunnelAssetStatus(...(args as [])),
    downloadTunnelAsset: (...args: unknown[]) => mockDownloadTunnelAsset(...(args as [])),
    importTunnelAsset: (...args: unknown[]) => mockImportTunnelAsset(...(args as [])),
  },
}))

vi.mock('@/utils/copyToClipboard', () => ({
  copyTextToClipboard: vi.fn(async () => true),
}))

function mountWithMessage(component: unknown, props: Record<string, unknown>) {
  const Wrapper = defineComponent({
    setup() {
      return () => h(NMessageProvider, null, {
        default: () => h(component as never, props),
      })
    },
  })
  return mount(Wrapper, {
    global: {
      stubs: {
        FaIcon: true,
        teleport: true,
      },
    },
  })
}

const baseSnapshot: TunnelStatusSnapshot = {
  providerId: 'official-easytier',
  providerKind: 'mesh-vpn',
  pluginInstalled: true,
  pluginEnabled: true,
  pluginState: 'running',
  running: false,
  role: null,
  mode: 'no-tun',
  virtualIp: null,
  connectIp: null,
  natType: null,
  natLabel: null,
  roomCodePreview: 'F403 AEF7 0E49',
  isCustomNodes: false,
  config: {
    latencyFirst: true,
    disableP2p: false,
    preferredMode: 'no-tun',
    customPeers: [],
    customSubnetOctet: null,
  },
  runtimeMode: 'desktop',
  tunAvailable: false,
  asset: {
    profileId: 'easytier',
    version: 'v2.7.2',
    platformArch: 'win32-x64',
    ready: true,
    sha256Verified: true,
    downloading: false,
    progressPercent: 100,
    downloadedBytes: 0,
    totalBytes: null,
    error: null,
  },
  checks: [],
  peers: [],
  mappings: [],
  guestConnection: null,
  diagnosisHint: null,
  lastError: null,
  updatedAt: '2026-12-25T00:00:00.000Z',
}

beforeEach(() => {
  mockGetTunnelInstanceInfo.mockReset()
  mockGetTunnelAssetStatus.mockReset()
  mockDownloadTunnelAsset.mockReset()
  mockImportTunnelAsset.mockReset()
})

describe('TunnelShareModal', () => {
  it('展示分段房间码与默认折叠的原生参数区', async () => {
    const payload: TunnelSharePayload = {
      format: 'room-code',
      code: 'F403AEF70E49',
      formattedCode: 'F403 AEF7 0E49',
      beginnerInviteText: '来一起玩！房间码：F403 AEF7 0E49',
      roomName: '饥荒开黑服',
      virtualIp: '10.144.42.1',
      connectIp: '10.144.42.1',
      primaryPort: 10999,
      directCommand: 'c_connect("10.144.42.1", 10999)',
      isCustomNodes: false,
      nativeEasyTier: {
        networkName: 'bsp-010203040506',
        networkSecret: 'super-secret-value',
        peers: ['tcp://public.easytier.top:11010'],
        virtualIp: '10.144.42.1',
        connectIp: '10.144.42.1',
        port: 10999,
      },
    }
    const wrapper = mountWithMessage(TunnelShareModal, {
      show: true,
      payload,
      canManage: true,
      variant: 'desktop',
    })
    expect(wrapper.text()).toContain('F403 AEF7 0E49')
    expect(wrapper.text()).toContain('复制新手邀请')
    expect(wrapper.text()).toContain('复制房间码')
    expect(wrapper.text()).not.toContain('super-secret-value')
  })
})

describe('TunnelJoinView', () => {
  it('从粘贴的中文邀请文案中自动识别合法房间码并拦截单字符错误', async () => {
    const validCode = encodeRoomCode(new Uint8Array([0x12, 0x34, 0x56, 0x78, 0x9A, 0xBC]), 0)
    const formatted = `${validCode.slice(0, 4)} ${validCode.slice(4, 8)} ${validCode.slice(8, 12)}`
    const wrapper = mountWithMessage(TunnelJoinView, {
      snapshot: baseSnapshot,
      variant: 'desktop',
    })

    const textarea = wrapper.find('textarea')
    await textarea.setValue(`来一起玩！房间码：${formatted}`)
    expect(wrapper.text()).toContain(`已识别房间码：${formatted}`)

    const invalid = `${validCode.slice(0, 11)}${validCode[11] === '0' ? '1' : '0'}`
    await textarea.setValue(invalid)
    expect(wrapper.text()).toContain('未识别到有效房间码')
  })
})

describe('InstanceTunnelCard', () => {
  it('插件未启用时隐藏，启用后按通用 TCP/UDP 端口组展示', async () => {
    mockGetTunnelInstanceInfo.mockResolvedValueOnce({
      data: {
        instanceId: 'pz-1',
        instanceName: '僵尸毁灭工程',
        gameCode: 'pz',
        gameTag: 'gen',
        running: true,
        pluginEnabled: false,
        tunnelRunning: false,
        tunnelRole: null,
        tunnelMode: 'no-tun',
        connectIp: null,
        virtualIp: null,
        endpoints: [],
        directAddress: null,
        directCommand: null,
        hasPassword: false,
      },
    })
    const hiddenWrapper = mountWithMessage(InstanceTunnelCard, {
      instanceId: 'pz-1',
      variant: 'desktop',
    })
    await flushPromises()
    expect(hiddenWrapper.text()).not.toContain('外网联机')
    hiddenWrapper.unmount()

    mockGetTunnelInstanceInfo.mockResolvedValueOnce({
      data: {
        instanceId: 'pz-1',
        instanceName: '僵尸毁灭工程',
        gameCode: 'pz',
        gameTag: 'gen',
        running: true,
        pluginEnabled: true,
        tunnelRunning: true,
        tunnelRole: 'host',
        tunnelMode: 'no-tun',
        connectIp: '10.144.88.1',
        virtualIp: '10.144.88.1',
        endpoints: [
          { id: 'pz:game', label: '游戏主端口', protocol: 'udp', port: 16261, exposure: 'primary', listening: true, source: 'socket' },
          { id: 'pz:stream', label: '直连数据端口', protocol: 'tcp', port: 16262, exposure: 'secondary', listening: true, source: 'socket' },
        ],
        directAddress: '10.144.88.1:16261',
        directCommand: '10.144.88.1:16261',
        hasPassword: false,
      },
    })
    const visibleWrapper = mountWithMessage(InstanceTunnelCard, {
      instanceId: 'pz-1',
      variant: 'desktop',
    })
    await flushPromises()
    expect(mockGetTunnelInstanceInfo).toHaveBeenCalledTimes(2)
    expect(visibleWrapper.text()).toContain('外网联机')
    expect(visibleWrapper.text()).toContain('UDP 16261')
    expect(visibleWrapper.text()).toContain('TCP 16262')
    visibleWrapper.unmount()
  })
})

describe('TunnelAssetModal', () => {
  it('已就绪时展示完成态与「完成」按钮，不再出现误导性「重新校验下载」', async () => {
    const readyAsset: TunnelAssetStatus = {
      profileId: 'easytier',
      version: 'v2.7.2',
      platformArch: 'win32-x64',
      ready: true,
      sha256Verified: true,
      downloading: false,
      progressPercent: 100,
      downloadedBytes: 0,
      totalBytes: null,
      error: null,
    }
    mockGetTunnelAssetStatus.mockResolvedValueOnce({ data: readyAsset })
    const wrapper = mountWithMessage(TunnelAssetModal, {
      show: true,
      asset: readyAsset,
      variant: 'desktop',
    })
    await flushPromises()
    expect(wrapper.text()).toContain('EasyTier v2.7.2 已就绪')
    expect(wrapper.text()).toContain('完成')
    expect(wrapper.text()).not.toContain('重新校验下载')
    wrapper.unmount()
  })

  it('从下载中轮询变为已就绪后自动触发 ready 并关闭弹窗', async () => {
    vi.useFakeTimers()
    try {
      const downloadingAsset: TunnelAssetStatus = {
        profileId: 'easytier',
        version: 'v2.7.2',
        platformArch: 'win32-x64',
        ready: false,
        sha256Verified: false,
        downloading: true,
        progressPercent: 50,
        downloadedBytes: 1024,
        totalBytes: 2048,
        error: null,
      }
      const readyAsset: TunnelAssetStatus = {
        ...downloadingAsset,
        ready: true,
        sha256Verified: true,
        downloading: false,
        progressPercent: 100,
        downloadedBytes: 2048,
      }
      mockGetTunnelAssetStatus
        .mockResolvedValueOnce({ data: downloadingAsset })
        .mockResolvedValueOnce({ data: readyAsset })

      const onReady = vi.fn()
      const onUpdateShow = vi.fn()
      const visible = ref(false)
      const openWrapper = mount(defineComponent({
        setup() {
          return () => h(NMessageProvider, null, {
            default: () => h(TunnelAssetModal, {
              show: visible.value,
              asset: downloadingAsset,
              variant: 'desktop',
              onReady,
              'onUpdate:show': onUpdateShow,
            }),
          })
        },
      }), {
        global: {
          stubs: { FaIcon: true, teleport: true },
        },
      })
      visible.value = true
      await openWrapper.vm.$nextTick()
      await flushPromises()
      expect(mockGetTunnelAssetStatus).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1300)
      await flushPromises()
      expect(mockGetTunnelAssetStatus).toHaveBeenCalledTimes(2)
      expect(onReady).toHaveBeenCalledTimes(1)
      expect(onReady).toHaveBeenCalledWith(readyAsset)
      expect(onUpdateShow).toHaveBeenCalledWith(false)
      openWrapper.unmount()
    }
    finally {
      vi.useRealTimers()
    }
  })
})
