import { flushPromises, mount } from '@vue/test-utils'
import { NAlert, NDropdown, NInput, NModal, NSelect } from 'naive-ui'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WorldGallery from '../WorldGallery.vue'
import WorldEmptyIllustration from '../components/WorldEmptyIllustration.vue'
import { DESKTOP_PATHS, DESKTOP_ROUTE_NAMES } from '../desktop-routes'

const {
  pushMock,
  replaceMock,
  getInstanceListMock,
  startInstanceMock,
  stopInstanceMock,
  getInstanceConnectInfoMock,
  importLocalSaveDirectoryMock,
  copyTextToClipboardMock,
} = vi.hoisted(() => ({
  pushMock: vi.fn(),
  replaceMock: vi.fn(),
  getInstanceListMock: vi.fn(),
  startInstanceMock: vi.fn(),
  stopInstanceMock: vi.fn(),
  getInstanceConnectInfoMock: vi.fn(),
  importLocalSaveDirectoryMock: vi.fn(),
  copyTextToClipboardMock: vi.fn(),
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: pushMock, replace: replaceMock }),
}))

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({ auth: () => true }),
}))

vi.mock('@/api/modules/instance', () => ({
  default: {
    getInstanceList: getInstanceListMock,
    startInstance: startInstanceMock,
    stopInstance: stopInstanceMock,
    getInstanceConnectInfo: getInstanceConnectInfoMock,
  },
}))

vi.mock('@/api/modules/cluster', () => ({
  default: {
    getClusterConfig: vi.fn(),
    saveClusterConfig: vi.fn(),
  },
}))

vi.mock('@/api/modules/backup', () => ({
  default: {
    importLocalSaveDirectory: importLocalSaveDirectoryMock,
  },
}))

vi.mock('@/utils/copyToClipboard', () => ({
  copyTextToClipboard: copyTextToClipboardMock,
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

describe('WorldGallery.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    copyTextToClipboardMock.mockResolvedValue(true)
    localStorage.clear()
    sessionStorage.clear()
    window.bspDesktop = {
      version: '1.1.0',
      isPortable: false,
      consumeBootstrapSession: vi.fn(),
      pickAsciiDirectory: vi.fn(),
      pickOfflinePackage: vi.fn(),
      suggestDefaultDataRoot: vi.fn(),
      scanLocalKleiSaves: vi.fn().mockResolvedValue([]),
      openPathInExplorer: vi.fn(),
      openExternalUrl: vi.fn(),
      getSystemProxyStatus: vi.fn(),
      setFollowSystemProxy: vi.fn(),
      checkFirewallStatus: vi.fn(),
      configureFirewallWithUac: vi.fn(),
      restartBackend: vi.fn(),
      getUpdateStatus: vi.fn(),
      checkAppUpdate: vi.fn(),
      downloadAppUpdate: vi.fn(),
      cancelAppUpdateDownload: vi.fn(),
      quitAndInstallUpdate: vi.fn(),
      downloadAndInstallUpdate: vi.fn(),
      onUpdateStatusChange: vi.fn(() => () => {}),
      getDesktopPreferences: vi.fn(),
      updateDesktopPreferences: vi.fn(),
      inspectDataRoot: vi.fn(),
      discoverExistingDataRoots: vi.fn(),
      changeDataRoot: vi.fn(),
      getReleaseNotes: vi.fn(),
      markReleaseNotesSeen: vi.fn(),
      onOpenReleaseNotes: vi.fn(() => () => {}),
    }
  })

  afterEach(() => {
    delete window.bspDesktop
  })

  it('renders world cards, does not trust legacy token text, and keeps lifecycle actions', async () => {
    getInstanceListMock.mockResolvedValue({
      data: [
        {
          id: 'inst-1',
          nodeId: 'local-node',
          name: '篝火测试服',
          gameCode: '343050',
          status: 'running',
          installPath: 'D:\\BubbleSharkData\\instances\\demo',
          configPath: null,
          queryPort: null,
          gamePort: 10999,
          rconPort: null,
          lastCommand: null,
          lastError: null,
          lastErrorPhase: null,
          runtimeWarning: null,
          runtimeReadyAt: '2026-01-01T00:00:00.000Z',
          runtimeFailureKind: null,
          unexpectedExitAt: null,
          installLogStatus: 'success',
          installPercent: 100,
          installLogUpdatedAt: null,
          updateAvailable: false,
          localBuildId: '1',
          remoteBuildId: '1',
          updateCheckedAt: null,
          runtimeStartedAt: '2026-01-01T00:00:00.000Z',
          autoStart: false,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'inst-2',
          nodeId: 'local-node',
          name: '令牌异常服',
          gameCode: '343050',
          status: 'error',
          installPath: 'D:\\BubbleSharkData\\instances\\broken',
          configPath: null,
          queryPort: null,
          gamePort: 11000,
          rconPort: null,
          lastCommand: null,
          lastError: 'DST_CLUSTER_TOKEN_INVALID: 令牌无效',
          lastErrorPhase: 'runtime',
          runtimeWarning: null,
          runtimeReadyAt: null,
          runtimeFailureKind: null,
          unexpectedExitAt: null,
          installLogStatus: 'success',
          installPercent: 100,
          installLogUpdatedAt: null,
          updateAvailable: false,
          localBuildId: '1',
          remoteBuildId: '1',
          updateCheckedAt: null,
          runtimeStartedAt: null,
          autoStart: false,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    })
    getInstanceConnectInfoMock.mockResolvedValue({
      data: {
        running: true,
        command: 'c_connect("1.2.3.4", 10999)',
        localCommand: 'c_connect("127.0.0.1", 10999)',
        lanCommand: null,
        host: '1.2.3.4',
        port: 10999,
        udpPorts: [10999],
        roomName: '篝火测试服',
        networkMode: 'public',
        networkModeLabel: '公开大厅',
        hasPassword: false,
        hostSourceLabel: '公网',
        isPlaceholder: false,
        preferredMode: 'public',
        hints: [],
        consoleShards: { masterRunning: true, cavesConfigured: false, cavesRunning: false },
      },
    })

    const wrapper = mount(WorldGallery, {
      global: {
        stubs: { FaIcon: true },
      },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('篝火测试服')
    expect(wrapper.text()).toContain('运行中')
    expect(wrapper.text()).not.toContain('Klei 服务器令牌已失效')
    expect(wrapper.text()).not.toContain('更新令牌')
    expect(wrapper.text()).toContain('上次启动失败，原因待核实')
    const retryBtn = wrapper.findAll('button').find(b => b.text().trim() === '重试启动')
    expect(retryBtn).toBeDefined()

    const stopBtn = wrapper.findAll('button').find(b => b.text().includes('安全停服'))
    expect(stopBtn).toBeDefined()
    await stopBtn!.trigger('click')
    expect(stopInstanceMock).toHaveBeenCalledWith('inst-1')

    const enterBtn = wrapper.findAll('button').find(b => b.text().trim() === '进入工作台')
    expect(enterBtn).toBeDefined()
    await enterBtn!.trigger('click')
    await flushPromises()
    expect(pushMock).toHaveBeenCalledWith({
      name: DESKTOP_ROUTE_NAMES.worldOverview,
      params: { instanceId: 'inst-1' },
    })

    const consoleBtn = wrapper.findAll('button').find(b => b.text().trim() === '查看控制台')
    expect(consoleBtn).toBeDefined()
    await consoleBtn!.trigger('click')
    await flushPromises()
    expect(pushMock).toHaveBeenCalledWith({
      name: DESKTOP_ROUTE_NAMES.worldConsole,
      params: { instanceId: 'inst-2' },
    })

    await wrapper.findComponent(NAlert).vm.$emit('close')
    await flushPromises()
    expect(wrapper.text()).not.toContain('上次启动失败，原因待核实')
    expect(wrapper.text()).not.toContain('DST_CLUSTER_TOKEN_INVALID')
  })

  it('shows structured login failures with retry and token actions', async () => {
    const failure = (id: string, name: string, diagnosis: Record<string, unknown>) => ({
      id, name, status: 'error', gamePort: 11001, lastError: '旧错误原文', lastErrorPhase: 'runtime',
      startup: {
        status: 'failed', phase: 'failed', master: { state: 'failed' }, caves: { state: 'stopped' }, diagnosis,
      },
    })
    getInstanceListMock.mockResolvedValue({
      data: [
        failure('net-1', '登录网络异常服', {
          code: 'KLEI_LOGIN_NETWORK_FAILURE', message: '连接 Klei 登录服务器失败：无法解析登录主机', evidenceVersion: 2,
        }),
        failure('token-1', '令牌被拒服', {
          code: 'DST_CLUSTER_TOKEN_INVALID', message: 'Klei 登录请求被拒绝，请检查集群令牌', evidenceVersion: 2,
        }),
      ],
    })
    const wrapper = mount(WorldGallery, { global: { stubs: { FaIcon: true } } })
    await flushPromises()

    expect(wrapper.text()).toContain('Klei 登录网络异常')
    expect(wrapper.text()).toContain('连接 Klei 登录服务器失败：无法解析登录主机')
    expect(wrapper.text()).toContain('重试启动')
    expect(wrapper.text()).toContain('Klei 集群令牌被拒绝')
    expect(wrapper.text()).toContain('登录网络异常')
    expect(wrapper.text()).toContain('令牌失效')
    expect(wrapper.text()).toContain('更新令牌')
    expect(wrapper.text()).not.toContain('旧错误原文')
  })

  it('shows warning badge for partial world failure and hides stale lastError when stopped', async () => {
    getInstanceListMock.mockResolvedValue({
      data: [
        {
          id: 'partial-1',
          name: '洞穴异常服',
          status: 'running',
          gamePort: 10999,
          runtimeReadyAt: '2026-01-01T00:01:00.000Z',
          lastError: '洞穴启动失败：超时',
          lastErrorPhase: 'runtime',
          startup: {
            taskId: 't-partial',
            status: 'failed',
            phase: 'failed',
            master: { state: 'ready' },
            caves: { state: 'failed' },
            diagnosis: { code: 'shard_connect_timeout', message: '洞穴未连接主世界' },
          },
        },
        {
          id: 'stopped-1',
          name: '已停历史服',
          status: 'stopped',
          gamePort: 11002,
          lastError: '历史残留错误不应该展示',
          lastErrorPhase: 'runtime',
          startup: null,
        },
      ],
    })
    const wrapper = mount(WorldGallery, { global: { stubs: { FaIcon: true } } })
    await flushPromises()

    expect(wrapper.text()).toContain('洞穴异常')
    expect(wrapper.text()).toContain('洞穴未连接主世界')
    expect(wrapper.text()).not.toContain('历史残留错误不应该展示')
  })

  it('lets user choose target world and prevents duplicate clicks when importing local saves', async () => {
    let resolveImport!: () => void
    importLocalSaveDirectoryMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveImport = () => resolve({ data: { isSuccess: true } })
    }))
    getInstanceListMock.mockResolvedValue({
      data: [
        { id: 'inst-1', name: '世界一', status: 'stopped', gamePort: 10999 },
        { id: 'inst-2', name: '世界二', status: 'stopped', gamePort: 11001 },
      ],
    })
    window.bspDesktop!.scanLocalKleiSaves = vi.fn().mockResolvedValue([
      {
        id: 'save-1',
        clusterDirName: 'Cluster_1',
        clusterPath: 'C:\\Saves\\Cluster_1',
        clusterName: '存档一',
        sourceLabel: '文档目录',
        hasMaster: true,
        hasCaves: true,
        hasTokenFile: true,
        modCount: 1,
        sizeBytes: 1024,
        updatedAt: null,
      },
      {
        id: 'save-2',
        clusterDirName: 'Cluster_2',
        clusterPath: 'C:\\Saves\\Cluster_2',
        clusterName: '存档二',
        sourceLabel: '文档目录',
        hasMaster: true,
        hasCaves: false,
        hasTokenFile: false,
        modCount: 0,
        sizeBytes: 1024,
        updatedAt: null,
      },
    ])

    const wrapper = mount(WorldGallery, { global: { stubs: { FaIcon: true } } })
    await flushPromises()

    const openBtn = wrapper.findAll('button').find(b => b.text().includes('导入本机存档'))
    expect(openBtn).toBeDefined()
    await openBtn!.trigger('click')
    await flushPromises()

    const select = wrapper.findComponent(NSelect)
    expect(select.exists()).toBe(true)
    select.vm.$emit('update:value', 'inst-2')
    await flushPromises()

    const modalImportBtns = [...document.body.querySelectorAll('button')].filter(btn => btn.textContent?.trim() === '导入')
    expect(modalImportBtns).toHaveLength(2)
    modalImportBtns[0]!.click()
    await flushPromises()
    modalImportBtns[0]!.click()
    modalImportBtns[1]!.click()
    await flushPromises()

    expect(importLocalSaveDirectoryMock).toHaveBeenCalledTimes(1)
    expect(importLocalSaveDirectoryMock).toHaveBeenCalledWith({
      instanceId: 'inst-2',
      sourceClusterPath: 'C:\\Saves\\Cluster_1',
      sourceLabel: '文档目录',
    })
    expect(modalImportBtns[0]!.disabled).toBe(true)
    expect(modalImportBtns[1]!.disabled).toBe(true)
    const importModal = wrapper.findAllComponents(NModal).find(m => m.props('title') === '导入本机客户端存档')
    expect(importModal?.props('maskClosable')).toBe(false)
    expect(importModal?.props('closable')).toBe(false)

    resolveImport()
    await flushPromises()
    wrapper.unmount()
  })

  it('renders custom empty illustration and hides filter input when no worlds exist', async () => {
    sessionStorage.setItem('bspDesktopSkippedWizard', '1')
    getInstanceListMock.mockResolvedValue({ data: [] })

    const wrapper = mount(WorldGallery, { global: { stubs: { FaIcon: true } } })
    await flushPromises()

    expect(wrapper.findComponent(WorldEmptyIllustration).exists()).toBe(true)
    expect(wrapper.find('svg[aria-hidden="true"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('尚未配置饥荒世界')
    expect(wrapper.find('input[placeholder="筛选世界"]').exists()).toBe(false)

    const createBtn = wrapper.findAll('button').find(b => b.text().trim() === '开始引导创建')
    expect(createBtn).toBeDefined()
    await createBtn!.trigger('click')
    expect(pushMock).toHaveBeenCalledWith(DESKTOP_PATHS.setup)
  })

  it('renders filter empty state instead of no-world placeholder when search misses', async () => {
    getInstanceListMock.mockResolvedValue({
      data: [
        { id: 'inst-1', name: '篝火测试服', status: 'stopped', gamePort: 10999 },
      ],
    })

    const wrapper = mount(WorldGallery, { global: { stubs: { FaIcon: true } } })
    await flushPromises()

    const filterInput = wrapper.findComponent(NInput)
    expect(filterInput.exists()).toBe(true)
    filterInput.vm.$emit('update:value', '不存在的世界')
    await flushPromises()

    expect(wrapper.text()).toContain('未找到匹配「不存在的世界」的世界')
    expect(wrapper.text()).not.toContain('尚未配置饥荒世界')
    expect(wrapper.findComponent(WorldEmptyIllustration).exists()).toBe(false)

    const clearBtn = wrapper.findAll('button').find(b => b.text().trim() === '清空筛选')
    expect(clearBtn).toBeDefined()
    await clearBtn!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('篝火测试服')
  })

  it('copies preferredMode direct command by default and lets users switch local/lan/public in gallery cards', async () => {
    getInstanceListMock.mockResolvedValue({
      data: [
        { id: 'inst-1', name: '篝火测试服', status: 'running', runtimeReadyAt: '2026-01-01T00:01:00.000Z', gamePort: 10999 },
      ],
    })
    getInstanceConnectInfoMock.mockResolvedValue({
      data: {
        running: true,
        command: 'c_connect("203.0.113.10", 10999)',
        localCommand: 'c_connect("127.0.0.1", 10999)',
        lanCommand: 'c_connect("192.168.1.8", 10999)',
        host: '203.0.113.10',
        port: 10999,
        udpPorts: [10999],
        roomName: '篝火测试服',
        networkMode: 'public',
        networkModeLabel: '公开大厅',
        hasPassword: false,
        hostSourceLabel: '出站 IP 探测',
        isPlaceholder: false,
        preferredMode: 'local',
        hints: [],
        consoleShards: { masterRunning: true, cavesConfigured: false, cavesRunning: false },
      },
    })

    const wrapper = mount(WorldGallery, { global: { stubs: { FaIcon: true } } })
    await flushPromises()

    const copyBtn = () => wrapper.findAll('button').find(b => b.text().includes('直连'))
    expect(copyBtn()?.text().trim()).toBe('复制本机直连')

    await copyBtn()!.trigger('click')
    await flushPromises()
    expect(copyTextToClipboardMock).toHaveBeenLastCalledWith('c_connect("127.0.0.1", 10999)')

    const connectDropdown = wrapper.findAllComponents(NDropdown).find(dd =>
      (dd.props('options') as Array<{ key?: string }>).some(opt => opt.key === 'local'),
    )
    expect(connectDropdown).toBeDefined()

    connectDropdown!.vm.$emit('select', 'lan')
    await flushPromises()
    expect(copyTextToClipboardMock).toHaveBeenLastCalledWith('c_connect("192.168.1.8", 10999)')
    expect(copyBtn()?.text().trim()).toBe('复制局域网直连')

    connectDropdown!.vm.$emit('select', 'public')
    await flushPromises()
    expect(copyTextToClipboardMock).toHaveBeenLastCalledWith('c_connect("203.0.113.10", 10999)')
    expect(copyBtn()?.text().trim()).toBe('复制公网直连')

    wrapper.unmount()
  })
})
