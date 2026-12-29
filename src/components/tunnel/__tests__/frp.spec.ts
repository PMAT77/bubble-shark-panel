import { flushPromises, mount } from '@vue/test-utils'
import { NMessageProvider } from 'naive-ui'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import type { FrpStatusSnapshot, FrpTomlParseResult } from '../../../../shared/contracts/frp'
import type { InstanceTunnelInfo, TunnelAssetStatus } from '../../../../shared/contracts/tunnel'
import FrpTomlImportModal from '../FrpTomlImportModal.vue'
import FrpWorkbench from '../FrpWorkbench.vue'
import InstanceTunnelCard from '../InstanceTunnelCard.vue'
import TunnelAssetModal from '../TunnelAssetModal.vue'

const {
  mockGetFrpStatus,
  mockParseFrpToml,
  mockGetTunnelInstanceInfo,
} = vi.hoisted(() => ({
  mockGetFrpStatus: vi.fn<() => Promise<{ data: FrpStatusSnapshot }>>(),
  mockParseFrpToml: vi.fn<() => Promise<{ data: FrpTomlParseResult }>>(),
  mockGetTunnelInstanceInfo: vi.fn<() => Promise<{ data: InstanceTunnelInfo }>>(),
}))

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({
    auth: (perm: string) => ['tunnel:read', 'tunnel:manage', 'plugin:manage'].includes(perm),
  }),
}))

vi.mock('@/api/modules/frp', () => ({
  default: {
    getFrpStatus: () => mockGetFrpStatus(),
    parseFrpToml: (...args: unknown[]) => mockParseFrpToml(...(args as [])),
    getFrpAssetStatus: vi.fn(),
    downloadFrpAsset: vi.fn(),
    importFrpAsset: vi.fn(),
    enableFrpPlugin: vi.fn(),
    saveFrpConfig: vi.fn(),
    saveFrpProxies: vi.fn(),
    startFrp: vi.fn(),
    stopFrp: vi.fn(),
    reloadFrp: vi.fn(),
    generateFrpsWizard: vi.fn(),
  },
}))

vi.mock('@/api/modules/tunnel', () => ({
  default: {
    getTunnelInstanceInfo: () => mockGetTunnelInstanceInfo(),
    getTunnelAssetStatus: vi.fn(),
    downloadTunnelAsset: vi.fn(),
    importTunnelAsset: vi.fn(),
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

beforeEach(() => {
  mockGetFrpStatus.mockReset()
  mockParseFrpToml.mockReset()
  mockGetTunnelInstanceInfo.mockReset()
})

describe('FrpWorkbench & related components', () => {
  it('展示多世界端口不一致黄灯警告、直连指令与大厅提示', async () => {
    mockGetFrpStatus.mockResolvedValueOnce({
      data: {
        providerId: 'official-frp',
        providerKind: 'port-tunnel',
        pluginInstalled: true,
        pluginEnabled: true,
        pluginState: 'running',
        running: true,
        config: {
          serverAddr: 'frp.example.com',
          serverPort: 7000,
          tokenConfigured: true,
          protocol: 'tcp',
          tlsEnable: true,
          user: '',
          metadatas: {},
        },
        configDirtyNeedsRestart: false,
        serverReachable: true,
        serverRttMs: 24,
        runtimeMode: 'desktop',
        asset: {
          profileId: 'frpc',
          version: 'v0.72.1',
          platformArch: 'win32-x64',
          ready: true,
          sha256Verified: true,
          downloading: false,
          progressPercent: 100,
          downloadedBytes: 0,
          totalBytes: null,
          error: null,
        },
        checks: [
          { id: 'engine', label: '穿透引擎（frpc）', light: 'green', summary: '运行中' },
          { id: 'port-parity', label: '多世界端口一致性', light: 'yellow', summary: '1 条映射内外端口不一致' },
        ],
        instances: [
          {
            instanceId: 'dst-1',
            instanceName: '饥荒双世界服',
            gameCode: 'dst',
            gameTag: 'dst',
            status: 'running',
            endpoints: [
              { id: 'dst:master:game', label: '主世界 · 游戏端口', protocol: 'udp', port: 10999, exposure: 'primary', portPurpose: 'game', defaultForward: true, requiresPortParity: true, listening: true, source: 'socket' },
              { id: 'dst:master:auth', label: '主世界 · Steam 认证', protocol: 'udp', port: 8766, exposure: 'secondary', portPurpose: 'steam-auth', defaultForward: false, listening: true, source: 'socket' },
            ],
            connectTemplate: { addressFormat: '${host}:${port}', consoleCommandTemplate: 'c_connect("${host}", ${port})', hasPassword: false, primaryPort: 10999, primaryProtocol: 'udp', gameTag: 'dst' },
            directAddress: 'frp.example.com:23456',
            directCommand: 'c_connect("frp.example.com", 23456)',
          },
        ],
        proxies: [
          {
            instanceId: 'dst-1',
            portId: 'dst:master:game',
            protocol: 'udp',
            localPort: 10999,
            remotePort: 23456,
            enabled: true,
            proxyName: 'bsp-dst-1-master-udp',
            instanceName: '饥荒双世界服',
            portLabel: '主世界 · 游戏端口',
            requiresPortParity: true,
            parityMismatch: true,
            runtimeStatus: 'running',
            runtimeError: null,
            remoteAddress: 'frp.example.com:23456',
            directAddress: 'frp.example.com:23456',
            directCommand: 'c_connect("frp.example.com", 23456)',
          },
        ],
        updatedAt: '2026-12-27T00:00:00.000Z',
      },
    })

    const wrapper = mountWithMessage(FrpWorkbench, { variant: 'desktop' })
    await flushPromises()
    expect(wrapper.text()).toContain('内外端口不一致（10999 → 23456）')
    expect(wrapper.text()).toContain('c_connect("frp.example.com", 23456)')
    expect(wrapper.text()).toContain('不要在大厅列表里点击加入')
    expect(wrapper.text()).toContain('辅助端口 (1)')
    wrapper.unmount()
  })

  it('FrpTomlImportModal 正确展示提取项与忽略项', async () => {
    mockParseFrpToml.mockResolvedValueOnce({
      data: {
        extracted: {
          serverAddr: 'frp.example.com',
          serverPort: 7000,
          authToken: 'secret',
          protocol: 'tcp',
          tlsEnable: true,
          proxyHints: [{ name: 'dst', type: 'udp', remotePort: 10999 }],
        },
        ignoredKeys: ['[proxies.plugin]', 'webServer.port'],
        warnings: ['已忽略 [webServer] 段（本地管理端口与凭据由面板动态接管）'],
      },
    })

    const wrapper = mountWithMessage(FrpTomlImportModal, { show: true, variant: 'web' })
    await wrapper.find('textarea').setValue('serverAddr = "frp.example.com"')
    const parseBtn = wrapper.findAll('button').find(btn => btn.text().includes('解析并预览'))
    await parseBtn?.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('serverAddr: frp.example.com')
    expect(wrapper.text()).toContain('已安全忽略的字段')
    expect(wrapper.text()).toContain('[proxies.plugin]')
    wrapper.unmount()
  })

  it('TunnelAssetModal 支持 FRP .tar.gz 与 Windows Defender 白名单目录提示', async () => {
    const asset: TunnelAssetStatus = {
      profileId: 'frpc',
      version: 'v0.72.1',
      platformArch: 'linux-x64',
      ready: false,
      sha256Verified: false,
      downloading: false,
      progressPercent: 0,
      downloadedBytes: 0,
      totalBytes: null,
      archiveFormat: 'tar.gz',
      archiveFileName: 'frp_0.72.1_linux_amd64.tar.gz',
      assetDir: 'D:\\BubbleSharkData\\runtime\\network-tools\\frpc\\v0.72.1\\win32-x64',
      error: '检测到核心程序 frpc.exe 已缺失，可能被 Windows Defender 或安全软件误报隔离。',
    }
    const wrapper = mountWithMessage(TunnelAssetModal, {
      show: true,
      asset,
      engineName: 'FRP',
      modalTitle: '准备 FRP 穿透引擎（frpc）',
      apiAdapter: {
        getStatus: vi.fn().mockResolvedValue({ data: asset }),
        download: vi.fn(),
        importArchive: vi.fn(),
      },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('准备 FRP 穿透引擎（frpc）')
    expect(wrapper.text()).toContain('.tar.gz')
    expect(wrapper.text()).toContain('Windows Defender')
    expect(wrapper.text()).toContain('复制目录路径')
    wrapper.unmount()
  })

  it('InstanceTunnelCard 同时展示 EasyTier 与 FRP 双通道及端口不一致提示', async () => {
    mockGetTunnelInstanceInfo.mockResolvedValueOnce({
      data: {
        instanceId: 'dst-dual',
        instanceName: '双通道测试服',
        gameCode: 'dst',
        gameTag: 'dst',
        running: true,
        pluginEnabled: true,
        tunnelRunning: true,
        tunnelRole: 'host',
        tunnelMode: 'no-tun',
        connectIp: '10.144.42.1',
        virtualIp: '10.144.42.1',
        endpoints: [],
        directAddress: '10.144.42.1:10999',
        directCommand: 'c_connect("10.144.42.1", 10999)',
        hasPassword: false,
        anyPluginEnabled: true,
        channels: {
          easytier: {
            enabled: true,
            running: true,
            role: 'host',
            mode: 'no-tun',
            virtualIp: '10.144.42.1',
            directAddress: '10.144.42.1:10999',
            directCommand: 'c_connect("10.144.42.1", 10999)',
          },
          frp: {
            enabled: true,
            running: true,
            mapped: true,
            serverAddr: 'frp.example.com',
            healthyCount: 2,
            totalCount: 2,
            portParityWarning: true,
            directAddress: 'frp.example.com:23456',
            directCommand: 'c_connect("frp.example.com", 23456)',
            mappings: [],
          },
        },
      },
    })
    const wrapper = mountWithMessage(InstanceTunnelCard, { instanceId: 'dst-dual', variant: 'desktop' })
    await flushPromises()
    expect(wrapper.text()).toContain('异地组网（EasyTier）')
    expect(wrapper.text()).toContain('10.144.42.1')
    expect(wrapper.text()).toContain('内网穿透（FRP）')
    expect(wrapper.text()).toContain('2/2 在线')
    expect(wrapper.text()).toContain('内外端口不一致')
    wrapper.unmount()
  })

  it('穿透引擎未启动时 stopped 映射显示「待启动」而非「同步中」', async () => {
    mockGetFrpStatus.mockResolvedValueOnce({
      data: {
        providerId: 'official-frp',
        providerKind: 'port-tunnel',
        pluginInstalled: true,
        pluginEnabled: true,
        pluginState: 'running',
        running: false,
        config: {
          serverAddr: '',
          serverPort: 7000,
          tokenConfigured: false,
          protocol: 'tcp',
          tlsEnable: true,
          user: '',
          metadatas: {},
        },
        configDirtyNeedsRestart: false,
        serverReachable: null,
        serverRttMs: null,
        runtimeMode: 'desktop',
        asset: {
          profileId: 'frpc',
          version: 'v0.72.1',
          platformArch: 'win32-x64',
          ready: true,
          sha256Verified: true,
          downloading: false,
          progressPercent: 100,
          downloadedBytes: 0,
          totalBytes: null,
          error: null,
        },
        checks: [
          { id: 'engine', label: '穿透引擎（frpc）', light: 'unknown', summary: '未启动' },
        ],
        instances: [
          {
            instanceId: 'dst-stopped',
            instanceName: 'MyDSTWorld',
            gameCode: 'dst',
            gameTag: 'dst',
            status: 'running',
            endpoints: [
              { id: 'dst:master:game', label: '主世界 · 游戏端口', protocol: 'udp', port: 10999, exposure: 'primary', portPurpose: 'game', defaultForward: true, requiresPortParity: true, listening: true, source: 'socket' },
            ],
            connectTemplate: { addressFormat: '${host}:${port}', consoleCommandTemplate: 'c_connect("${host}", ${port})', hasPassword: false, primaryPort: 10999, primaryProtocol: 'udp', gameTag: 'dst' },
            directAddress: null,
            directCommand: null,
          },
        ],
        proxies: [
          {
            instanceId: 'dst-stopped',
            portId: 'dst:master:game',
            protocol: 'udp',
            localPort: 10999,
            remotePort: 10999,
            enabled: true,
            proxyName: 'bsp-dst-stopped-master-udp',
            instanceName: 'MyDSTWorld',
            portLabel: '主世界 · 游戏端口',
            requiresPortParity: true,
            parityMismatch: false,
            runtimeStatus: 'stopped',
            runtimeError: null,
            remoteAddress: null,
            directAddress: null,
            directCommand: null,
          },
        ],
        updatedAt: '2026-12-27T00:00:00.000Z',
      },
    })

    const wrapper = mountWithMessage(FrpWorkbench, { variant: 'desktop' })
    await flushPromises()
    expect(wrapper.text()).toContain('待启动')
    expect(wrapper.text()).not.toContain('同步中')
    expect(wrapper.text()).toContain('映射已保存')
    expect(wrapper.text()).toContain('默认勾选游戏主端口/洞穴端口即可')
    wrapper.unmount()
  })
})
