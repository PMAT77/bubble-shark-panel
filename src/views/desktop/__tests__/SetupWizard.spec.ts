import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SetupWizard from '../SetupWizard.vue'

const {
  replaceMock,
  createInstanceMock,
  inspectOfflinePackageMock,
  updateInstanceMock,
  getInstanceListMock,
  getInstallLogMock,
  importLocalSaveMock,
  pickAsciiDirectoryMock,
  pickOfflinePackageMock,
  openPathInExplorerMock,
  getDesktopPreferencesMock,
  updateDesktopPreferencesMock,
  changeDataRootMock,
  getClusterConfigMock,
  saveClusterConfigMock,
  getTunnelStatusMock,
} = vi.hoisted(() => ({
  replaceMock: vi.fn(),
  createInstanceMock: vi.fn(),
  inspectOfflinePackageMock: vi.fn(),
  updateInstanceMock: vi.fn(),
  getInstanceListMock: vi.fn(),
  getInstallLogMock: vi.fn(),
  importLocalSaveMock: vi.fn(),
  pickAsciiDirectoryMock: vi.fn(),
  pickOfflinePackageMock: vi.fn(),
  openPathInExplorerMock: vi.fn(),
  getDesktopPreferencesMock: vi.fn(),
  updateDesktopPreferencesMock: vi.fn(),
  changeDataRootMock: vi.fn(),
  getClusterConfigMock: vi.fn(),
  saveClusterConfigMock: vi.fn(),
  getTunnelStatusMock: vi.fn(),
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ replace: replaceMock, push: vi.fn() }),
}))

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({ auth: () => true }),
}))

vi.mock('@/api/modules/node', () => ({
  default: {
    getNodeList: vi.fn().mockResolvedValue({ data: [{ id: 'local-node' }] }),
    registerLocalNode: vi.fn(),
  },
}))

vi.mock('@/api/modules/tunnel', () => ({
  default: {
    getTunnelStatus: getTunnelStatusMock,
    enableTunnelPlugin: vi.fn().mockResolvedValue({ data: { enabled: true, ready: true, message: 'ok' } }),
  },
}))

vi.mock('@/api/modules/instance', () => ({
  default: {
    createInstance: createInstanceMock,
    inspectOfflinePackage: inspectOfflinePackageMock,
    updateInstance: updateInstanceMock,
    getInstanceList: getInstanceListMock,
    getInstanceInstallLog: getInstallLogMock,
  },
}))

vi.mock('@/api/modules/cluster', () => ({
  default: {
    getClusterConfig: getClusterConfigMock,
    saveClusterConfig: saveClusterConfigMock,
  },
}))

vi.mock('@/api/modules/backup', () => ({
  default: {
    importLocalSaveDirectory: importLocalSaveMock,
  },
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

describe('SetupWizard.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getTunnelStatusMock.mockResolvedValue({ data: { pluginInstalled: true, pluginEnabled: false } })
    getInstanceListMock.mockResolvedValue({ data: [] })
    getClusterConfigMock.mockResolvedValue({
      data: {
        networkMode: 'offline',
        clusterName: 'MyDSTWorld',
        clusterDescription: '',
        clusterPassword: '',
        gameMode: 'survival',
        maxPlayers: 6,
        pvp: false,
        pauseWhenEmpty: true,
        voteEnabled: true,
        clusterIntention: 'cooperative',
        clusterLanguage: 'zh',
        tickRate: 15,
        whitelistSlots: 0,
        maxSnapshots: 5,
        shardEnabled: true,
        bindIp: '0.0.0.0',
        masterIp: '127.0.0.1',
        masterPort: 10888,
        clusterKey: 'k',
        steamGroupOnly: false,
        steamGroupId: '0',
        steamGroupAdmins: false,
      },
    })
    saveClusterConfigMock.mockResolvedValue({ data: { saved: true, restarted: false } })
    pickAsciiDirectoryMock.mockResolvedValue({ ok: true, path: 'G:\\BubbleSharkData' })
    changeDataRootMock.mockResolvedValue({
      ok: true,
      preferences: {
        dataRoot: 'G:\\BubbleSharkData',
        defaultWorldRoot: 'G:\\BubbleSharkData\\instances',
        lastActiveInstanceId: null,
        minimizeToTray: true,
        followSystemProxy: true,
      },
      previousDataRoot: 'E:\\BubbleSharkData',
      cleanedPreviousRoot: true,
      reloaded: true,
    })
    window.bspDesktop = {
      version: '1.1.0',
      isPortable: false,
      consumeBootstrapSession: vi.fn(),
      pickAsciiDirectory: pickAsciiDirectoryMock,
      pickOfflinePackage: pickOfflinePackageMock,
      suggestDefaultDataRoot: vi.fn().mockResolvedValue({
        path: 'E:\\BubbleSharkData',
        freeGb: 420,
        drives: [],
      }),
      scanLocalKleiSaves: vi.fn().mockResolvedValue([]),
      openPathInExplorer: openPathInExplorerMock,
      openExternalUrl: vi.fn(),
      getSystemProxyStatus: vi.fn().mockResolvedValue({
        enabled: true,
        detectedProxy: 'http://127.0.0.1:7890',
        followSystem: true,
      }),
      setFollowSystemProxy: vi.fn().mockResolvedValue(undefined),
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
      getDesktopPreferences: getDesktopPreferencesMock.mockResolvedValue({
        dataRoot: 'E:\\BubbleSharkData',
        defaultWorldRoot: 'F:\\CustomWorlds',
        lastActiveInstanceId: null,
        minimizeToTray: true,
        followSystemProxy: true,
      }),
      updateDesktopPreferences: updateDesktopPreferencesMock.mockResolvedValue({
        dataRoot: 'E:\\BubbleSharkData',
        defaultWorldRoot: 'F:\\CustomWorlds',
        lastActiveInstanceId: 'inst-new',
        minimizeToTray: true,
        followSystemProxy: true,
      }),
      inspectDataRoot: vi.fn().mockResolvedValue({
        ok: true,
        normalizedPath: 'G:\\BubbleSharkData',
        exists: true,
        isEmpty: true,
        hasDatabase: false,
        instanceCount: 0,
        instanceNames: [],
        backupCount: 0,
        updatedAt: null,
      }),
      discoverExistingDataRoots: vi.fn().mockResolvedValue([]),
      changeDataRoot: changeDataRootMock,
      getReleaseNotes: vi.fn(),
      markReleaseNotesSeen: vi.fn(),
      onOpenReleaseNotes: vi.fn(() => () => {}),
    }
  })

  afterEach(() => {
    delete window.bspDesktop
  })

  async function mountAtTokenStep(instanceId = 'inst-new') {
    createInstanceMock.mockResolvedValue({ data: { id: instanceId } })
    updateInstanceMock.mockResolvedValue({ data: {} })
    getInstanceListMock
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValue({
        data: [{ id: instanceId, status: 'stopped', installPercent: 100, installLogStatus: 'success', lastError: null }],
      })
    getInstallLogMock.mockResolvedValue({
      data: { progress: { phase: '完成', overallPercent: 100 } },
    })

    const wrapper = mount(SetupWizard, {
      global: {
        stubs: { FaIcon: true },
      },
    })
    await flushPromises()
    await wrapper.findAll('button').find(b => b.text().includes('创建并下载服务端'))!.trigger('click')
    await flushPromises()
    return wrapper
  }

  it('loads recommended ASCII path, proxy tag, and validates non-ASCII input', async () => {
    const wrapper = mount(SetupWizard, {
      global: {
        stubs: { FaIcon: true },
      },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('可用 420 GB')
    expect(wrapper.text()).toContain('http://127.0.0.1:7890')

    const inputs = wrapper.findAll('input')
    await inputs[1]!.setValue('D:\\中文路径\\dst')
    await flushPromises()
    expect(wrapper.text()).toContain('路径不能包含中文、空格或特殊字符，请仅使用英文字母、数字、点、下划线或短横线')
  })

  it('creates instance, polls install, and advances to token step', async () => {
    createInstanceMock.mockResolvedValue({ data: { id: 'inst-new' } })
    updateInstanceMock.mockResolvedValue({ data: {} })
    getInstanceListMock
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValue({
        data: [{ id: 'inst-new', status: 'stopped', installPercent: 100, installLogStatus: 'success', lastError: null }],
      })
    getInstallLogMock.mockResolvedValue({
      data: { progress: { phase: '完成', overallPercent: 100 } },
    })

    const wrapper = mount(SetupWizard, {
      global: {
        stubs: { FaIcon: true },
      },
    })
    await flushPromises()

    const startBtn = wrapper.findAll('button').find(b => b.text().includes('创建并下载服务端'))
    expect(startBtn).toBeDefined()
    await startBtn!.trigger('click')
    await flushPromises()

    expect(createInstanceMock).toHaveBeenCalledTimes(1)
    expect(createInstanceMock).toHaveBeenCalledWith(expect.objectContaining({
      nodeId: 'local-node',
      gameCode: '343050',
      installPath: 'F:\\CustomWorlds\\MyDSTWorld',
    }))
    expect(updateInstanceMock).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Klei 服务器令牌')
  })

  it('navigates directly to created world workbench upon wizard completion', async () => {
    createInstanceMock.mockResolvedValue({ data: { id: 'inst-direct' } })
    getInstanceListMock
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValue({
        data: [{ id: 'inst-direct', status: 'stopped', installPercent: 100, installLogStatus: 'success', lastError: null }],
      })
    getInstallLogMock.mockResolvedValue({
      data: { progress: { phase: '完成', overallPercent: 100 } },
    })

    const wrapper = mount(SetupWizard, {
      global: {
        stubs: { FaIcon: true },
      },
    })
    await flushPromises()

    await wrapper.findAll('button').find(b => b.text().includes('创建并下载服务端'))!.trigger('click')
    await flushPromises()

    await wrapper.findAll('button').find(b => b.text().includes('暂不配置，保持离线'))!.trigger('click')
    await flushPromises()

    await wrapper.findAll('button').find(b => b.text().includes('完成并进入工作台'))!.trigger('click')
    await flushPromises()

    expect(updateDesktopPreferencesMock).toHaveBeenCalledWith({ lastActiveInstanceId: 'inst-direct' })
    expect(replaceMock).toHaveBeenCalledWith({
      name: 'desktopWorldOverview',
      params: { instanceId: 'inst-direct' },
    })
  })

  it('saves a non-empty token in public mode before advancing to step 3', async () => {
    const token = 'pds-g^KU_testtoken123='
    const wrapper = await mountAtTokenStep('inst-token')

    await wrapper.find('input').setValue(`  ${token}  `)
    await flushPromises()
    await wrapper.findAll('button').find(b => b.text().includes('保存并继续'))!.trigger('click')
    await flushPromises()

    expect(getClusterConfigMock).toHaveBeenCalledWith('inst-token')
    expect(saveClusterConfigMock).toHaveBeenCalledTimes(1)
    expect(saveClusterConfigMock).toHaveBeenCalledWith(expect.objectContaining({
      instanceId: 'inst-token',
      networkMode: 'public',
      clusterToken: token,
      clusterName: 'MyDSTWorld',
      clusterKey: 'k',
      restart: false,
    }))
    expect(wrapper.text()).toContain('完成并进入工作台')
  })

  it('allows explicitly skipping with the left button without saving', async () => {
    const wrapper = await mountAtTokenStep('inst-offline')

    await wrapper.find('input').setValue('   ')
    await flushPromises()
    await wrapper.findAll('button').find(b => b.text().includes('暂不配置，保持离线'))!.trigger('click')
    await flushPromises()

    expect(getClusterConfigMock).not.toHaveBeenCalled()
    expect(saveClusterConfigMock).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('完成并进入工作台')
  })

  it('only highlights the token input when saving an empty token', async () => {
    const wrapper = await mountAtTokenStep('inst-missing-token')

    expect(wrapper.find('.n-input--error-status').exists()).toBe(false)
    await wrapper.find('input').setValue('   ')
    await flushPromises()
    const saveButton = wrapper.findAll('button').find(b => b.text().trim() === '保存并继续')
    expect(saveButton).toBeDefined()
    await saveButton!.trigger('click')
    await flushPromises()

    expect(wrapper.find('.n-input--error-status').exists()).toBe(true)
    expect(wrapper.find('.n-alert').exists()).toBe(false)
    expect(getClusterConfigMock).not.toHaveBeenCalled()
    expect(saveClusterConfigMock).not.toHaveBeenCalled()
    expect(wrapper.text()).not.toContain('完成并进入工作台')

    await wrapper.find('input').setValue('pds-g^KU_testtoken123=')
    await flushPromises()
    expect(wrapper.find('.n-input--error-status').exists()).toBe(false)
  })

  it('allows explicitly skipping a typed token without switching to public mode', async () => {
    const wrapper = await mountAtTokenStep('inst-skip')

    await wrapper.find('input').setValue('pds-g^KU_testtoken123=')
    await flushPromises()
    await wrapper.findAll('button').find(b => b.text().includes('暂不配置，保持离线'))!.trigger('click')
    await flushPromises()

    expect(getClusterConfigMock).not.toHaveBeenCalled()
    expect(saveClusterConfigMock).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('完成并进入工作台')
  })

  it('stays on the token step and shows the server error when saving fails', async () => {
    saveClusterConfigMock.mockRejectedValueOnce(new Error('Klei 集群令牌格式无效，应以 pds- 开头'))
    const wrapper = await mountAtTokenStep('inst-invalid-token')

    await wrapper.find('input').setValue('invalid-token')
    await flushPromises()
    await wrapper.findAll('button').find(b => b.text().includes('保存并继续'))!.trigger('click')
    await flushPromises()

    expect(saveClusterConfigMock).toHaveBeenCalledWith(expect.objectContaining({
      instanceId: 'inst-invalid-token',
      networkMode: 'public',
      clusterToken: 'invalid-token',
    }))
    expect(wrapper.text()).toContain('Klei 集群令牌格式无效，应以 pds- 开头')
    expect(wrapper.text()).not.toContain('完成并进入工作台')
    expect(wrapper.findAll('button').find(b => b.text().includes('保存并继续'))).toBeDefined()
  })

  it('retries failed install with force update instead of creating duplicate instance', async () => {
    createInstanceMock.mockResolvedValue({ data: { id: 'inst-retry' } })
    updateInstanceMock.mockResolvedValue({ data: {} })
    getInstanceListMock
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({
        data: [{ id: 'inst-retry', status: 'error', installPercent: 10, installLogStatus: 'failed', lastError: '下载失败' }],
      })
      .mockResolvedValueOnce({
        data: [{ id: 'inst-retry', status: 'stopped', installPercent: 100, installLogStatus: 'success', lastError: null }],
      })
    getInstallLogMock.mockResolvedValue({
      data: { progress: { phase: '完成', overallPercent: 100 } },
    })

    const wrapper = mount(SetupWizard, {
      global: {
        stubs: { FaIcon: true },
      },
    })
    await flushPromises()

    const getStartBtn = () => wrapper.findAll('button').find(b => b.text().includes('创建并下载服务端'))
    await getStartBtn()!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('下载失败')
    expect(createInstanceMock).toHaveBeenCalledTimes(1)
    expect(updateInstanceMock).not.toHaveBeenCalled()

    await getStartBtn()!.trigger('click')
    await flushPromises()

    expect(createInstanceMock).toHaveBeenCalledTimes(1)
    expect(updateInstanceMock).toHaveBeenCalledTimes(1)
    expect(updateInstanceMock).toHaveBeenCalledWith('inst-retry', { force: true })
    expect(wrapper.text()).toContain('Klei 服务器令牌')
  })

  it('persists modified worldInstallRoot via updateDesktopPreferences before creating instance', async () => {
    createInstanceMock.mockResolvedValue({ data: { id: 'inst-sync' } })
    getInstanceListMock
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValue({
        data: [{ id: 'inst-sync', status: 'stopped', installPercent: 100, installLogStatus: 'success', lastError: null }],
      })
    getInstallLogMock.mockResolvedValue({
      data: { progress: { phase: '完成', overallPercent: 100 } },
    })

    const wrapper = mount(SetupWizard, {
      global: {
        stubs: { FaIcon: true },
      },
    })
    await flushPromises()

    const inputs = wrapper.findAll('input')
    await inputs[1]!.setValue('G:\\CustomWorlds')
    await flushPromises()

    await wrapper.findAll('button').find(b => b.text().includes('创建并下载服务端'))!.trigger('click')
    await flushPromises()

    expect(updateDesktopPreferencesMock).toHaveBeenCalledWith({
      defaultWorldRoot: 'G:\\CustomWorlds',
    })
    expect(createInstanceMock).toHaveBeenCalledWith(expect.objectContaining({
      installPath: 'G:\\CustomWorlds\\MyDSTWorld',
    }))
  })

  it('updates freeGb by selected drive letter and rejects drive-root or system directories', async () => {
    window.bspDesktop!.suggestDefaultDataRoot = vi.fn().mockResolvedValue({
      path: 'E:\\BubbleSharkData',
      freeGb: 420,
      drives: [
        { letter: 'C', rootPath: 'C:\\', freeGb: 60, totalGb: 256, isSystemDrive: true },
        { letter: 'E', rootPath: 'E:\\', freeGb: 420, totalGb: 1024, isSystemDrive: false },
        { letter: 'F', rootPath: 'F:\\', freeGb: 95, totalGb: 512, isSystemDrive: false },
      ],
    })

    const wrapper = mount(SetupWizard, {
      global: {
        stubs: { FaIcon: true },
      },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('可用 420 GB')

    const inputs = wrapper.findAll('input')
    await inputs[1]!.setValue('F:\\Worlds')
    await flushPromises()
    expect(wrapper.text()).toContain('可用 95 GB')

    await inputs[1]!.setValue('D:\\')
    await flushPromises()
    expect(wrapper.text()).toContain('磁盘根目录')

    await inputs[1]!.setValue('C:\\Users\\demo\\dst')
    await flushPromises()
    expect(wrapper.text()).toContain('系统或用户目录')
  })

  it('allows changing dataRoot directly in 0-instance mode and syncs worldInstallRoot', async () => {
    const wrapper = mount(SetupWizard, {
      global: {
        stubs: { FaIcon: true },
      },
    })
    await flushPromises()

    const changeDataRootBtn = wrapper.findAll('button').find(b => b.text().includes('更改数据目录'))
    expect(changeDataRootBtn).toBeDefined()
    await changeDataRootBtn!.trigger('click')
    await flushPromises()

    expect(pickAsciiDirectoryMock).toHaveBeenCalled()
    expect(changeDataRootMock).toHaveBeenCalledWith({
      nextDataRoot: 'G:\\BubbleSharkData',
      syncDefaultWorldRoot: true,
    })
    const inputs = wrapper.findAll('input')
    expect((inputs[1]!.element as HTMLInputElement).value).toBe('G:\\BubbleSharkData\\instances')
    expect(wrapper.text()).toContain('G:\\BubbleSharkData')
  })

  it('lists discovered existing data roots and allows restoring old worlds via attach mode', async () => {
    window.bspDesktop!.discoverExistingDataRoots = vi.fn().mockResolvedValue([{
      path: 'D:\\BubbleSharkData',
      source: 'drive-default',
      instanceCount: 2,
      instanceNames: ['w1', 'w2'],
      backupCount: 1,
      updatedAt: '2026-12-20T00:00:00.000Z',
    }])
    changeDataRootMock.mockResolvedValueOnce({
      ok: true,
      mode: 'attach',
      preferences: {
        dataRoot: 'D:\\BubbleSharkData',
        defaultWorldRoot: 'D:\\BubbleSharkData\\instances',
        lastActiveInstanceId: 'inst-old',
        minimizeToTray: true,
        followSystemProxy: true,
      },
    })
    getInstanceListMock
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [{ id: 'inst-old', name: 'OldWorld', status: 'stopped' }] })

    const wrapper = mount(SetupWizard, {
      global: {
        stubs: { FaIcon: true },
      },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('D:\\BubbleSharkData')
    expect(wrapper.text()).toContain('2 个世界')
    const restoreBtn = wrapper.findAll('button').find(b => b.text().includes('恢复此目录'))
    expect(restoreBtn).toBeDefined()
    await restoreBtn!.trigger('click')
    await flushPromises()

    expect(changeDataRootMock).toHaveBeenCalledWith({
      nextDataRoot: 'D:\\BubbleSharkData',
      syncDefaultWorldRoot: true,
      mode: 'attach',
    })
  })

  it('prevents duplicate createInstance calls on rapid double-click and sends requestId', async () => {
    let resolveNodes!: () => void
    const apiNode = (await import('@/api/modules/node')).default
    vi.mocked(apiNode.getNodeList).mockImplementationOnce(() => new Promise((resolve) => {
      resolveNodes = () => resolve({ data: [{ id: 'local-node' }] } as never)
    }))
    createInstanceMock.mockResolvedValue({ data: { id: 'inst-once' } })
    getInstanceListMock
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValue({
        data: [{ id: 'inst-once', status: 'stopped', installPercent: 100, installLogStatus: 'success', lastError: null }],
      })
    getInstallLogMock.mockResolvedValue({
      data: { progress: { phase: '完成', overallPercent: 100 } },
    })

    const wrapper = mount(SetupWizard, { global: { stubs: { FaIcon: true } } })
    await flushPromises()

    const startBtn = wrapper.findAll('button').find(b => b.text().includes('创建并下载服务端'))!
    await startBtn.trigger('click')
    await startBtn.trigger('click')
    resolveNodes()
    await flushPromises()

    expect(createInstanceMock).toHaveBeenCalledTimes(1)
    expect(createInstanceMock).toHaveBeenCalledWith(expect.objectContaining({
      requestId: expect.any(String),
    }))
  })

  it('reuses createdInstanceId when retrying install for a Chinese-only world name', async () => {
    createInstanceMock.mockResolvedValue({ data: { id: 'inst-cn' } })
    updateInstanceMock.mockResolvedValue({ data: {} })
    getInstanceListMock
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({
        data: [{ id: 'inst-cn', status: 'error', installPercent: 10, installLogStatus: 'failed', lastError: '下载失败' }],
      })
      .mockResolvedValueOnce({
        data: [{ id: 'inst-cn', status: 'stopped', installPercent: 100, installLogStatus: 'success', lastError: null }],
      })
    getInstallLogMock.mockResolvedValue({
      data: { progress: { phase: '完成', overallPercent: 100 } },
    })

    const wrapper = mount(SetupWizard, { global: { stubs: { FaIcon: true } } })
    await flushPromises()

    const nameInput = wrapper.findAll('input')[0]!
    await nameInput.setValue('纯中文测试世界')
    await flushPromises()

    const getStartBtn = () => wrapper.findAll('button').find(b => b.text().includes('创建并下载服务端'))!
    await getStartBtn().trigger('click')
    await flushPromises()
    expect(createInstanceMock).toHaveBeenCalledTimes(1)
    const firstPath = createInstanceMock.mock.calls[0]![0].installPath

    // 推进时间戳模拟用户等待后重试
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
    await getStartBtn().trigger('click')
    await flushPromises()
    nowSpy.mockRestore()

    expect(createInstanceMock).toHaveBeenCalledTimes(1)
    expect(updateInstanceMock).toHaveBeenCalledTimes(1)
    expect(updateInstanceMock).toHaveBeenCalledWith('inst-cn', { force: true })
    expect(firstPath).toMatch(/^F:\\CustomWorlds\\world-/)
  })

  it('auto-increments default world name when MyDSTWorld exists and blocks duplicate manual names', async () => {
    getInstanceListMock.mockResolvedValue({
      data: [
        { id: 'exist-1', name: 'MyDSTWorld', installPath: 'F:\\CustomWorlds\\MyDSTWorld', status: 'stopped' },
      ],
    })

    const wrapper = mount(SetupWizard, { global: { stubs: { FaIcon: true } } })
    await flushPromises()

    const nameInput = wrapper.findAll('input')[0]!
    expect((nameInput.element as HTMLInputElement).value).toBe('MyDSTWorld-2')

    await nameInput.setValue('mydstworld')
    await flushPromises()
    expect(wrapper.text()).toContain('已存在同名世界「MyDSTWorld」')
    const startBtn = wrapper.findAll('button').find(b => b.text().includes('创建并下载服务端'))!
    expect(startBtn.attributes('disabled')).toBeDefined()
    await startBtn.trigger('click')
    await flushPromises()
    expect(createInstanceMock).not.toHaveBeenCalled()
  })

  it('guards step 3 save import against concurrent clicks and disables navigation while importing', async () => {
    let resolveImport!: () => void
    importLocalSaveMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveImport = () => resolve({ data: { isSuccess: true } })
    }))
    window.bspDesktop!.scanLocalKleiSaves = vi.fn().mockResolvedValue([
      {
        id: 's1',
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
        id: 's2',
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

    const wrapper = await mountAtTokenStep('inst-import-guard')
    await wrapper.findAll('button').find(b => b.text().includes('暂不配置，保持离线'))!.trigger('click')
    await flushPromises()

    const importButtons = () => wrapper.findAll('button').filter(b => b.text().trim() === '导入')
    expect(importButtons()).toHaveLength(2)
    await importButtons()[0]!.trigger('click')
    await importButtons()[1]!.trigger('click')
    await flushPromises()

    expect(importLocalSaveMock).toHaveBeenCalledTimes(1)
    expect(wrapper.findAll('button').find(b => b.text().includes('重新扫描'))!.attributes('disabled')).toBeDefined()
    expect(wrapper.findAll('button').find(b => b.text().includes('完成并进入工作台'))!.attributes('disabled')).toBeDefined()

    resolveImport()
    await flushPromises()
  })

  it('picks offline package from bottom-left button, replaces proxy row with summary card, allows switching back, and advances to token step', async () => {
    const pkgPath = 'D:\\下载\\dst-server-offline-20261223.zip'
    pickOfflinePackageMock.mockResolvedValue({ ok: true, path: pkgPath })
    inspectOfflinePackageMock.mockResolvedValue({
      data: {
        packagePath: pkgPath,
        fileName: 'dst-server-offline-20261223.zip',
        archiveSizeBytes: 3434419637,
        schemaVersion: 1,
        appId: '343050',
        buildId: '27519558',
        gameVersion: '768736',
        binaryPath: 'bin64/dontstarve_dedicated_server_nullrenderer_x64.exe',
        packedAt: '2026-12-23T12:35:46+08:00',
        includesSteamcmd: true,
        includesRedist: true,
        fileCount: 11660,
        uncompressedSizeBytes: 4820656001,
        hasManifest: true,
      },
    })
    createInstanceMock.mockResolvedValue({ data: { id: 'inst-offline-1' } })
    getInstanceListMock
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValue({
        data: [{ id: 'inst-offline-1', status: 'stopped', installPercent: 100, installLogStatus: 'success', lastError: null }],
      })
    getInstallLogMock.mockResolvedValue({
      data: { progress: { phase: '安装完成', overallPercent: 100 } },
    })

    const wrapper = mount(SetupWizard, { global: { stubs: { FaIcon: true } } })
    await flushPromises()

    expect(wrapper.text()).not.toContain('安装方式')
    expect(wrapper.find('input[type="radio"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('跟随系统代理')
    expect(wrapper.findAll('button').find(b => b.text().trim() === '导入离线包')).toBeDefined()
    expect(wrapper.findAll('button').find(b => b.text().trim() === '创建并下载服务端')).toBeDefined()

    await wrapper.findAll('button').find(b => b.text().trim() === '导入离线包')!.trigger('click')
    await flushPromises()

    expect(pickOfflinePackageMock).toHaveBeenCalledTimes(1)
    expect(inspectOfflinePackageMock).toHaveBeenCalledWith(pkgPath)
    expect(wrapper.text()).not.toContain('跟随系统代理')
    expect(wrapper.text()).toContain('dst-server-offline-20261223.zip')
    expect(wrapper.text()).toContain('版本 768736')
    expect(wrapper.text()).toContain('Build 27519558')
    expect(wrapper.text()).toContain('含 SteamCMD')
    expect(wrapper.findAll('button').find(b => b.text().trim() === '更换')).toBeDefined()

    // 支持一键切回在线下载
    await wrapper.findAll('button').find(b => b.text().trim() === '改用在线下载')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('跟随系统代理')
    expect(wrapper.findAll('button').find(b => b.text().trim() === '导入离线包')).toBeDefined()

    // 再次选择离线包并提交
    await wrapper.findAll('button').find(b => b.text().trim() === '导入离线包')!.trigger('click')
    await flushPromises()
    const submitBtn = wrapper.findAll('button').find(b => b.text().trim() === '创建并导入离线包')!
    expect(submitBtn.attributes('disabled')).toBeUndefined()
    await submitBtn.trigger('click')
    await flushPromises()

    expect(createInstanceMock).toHaveBeenCalledWith(expect.objectContaining({
      nodeId: 'local-node',
      gameCode: '343050',
      installPath: 'F:\\CustomWorlds\\MyDSTWorld',
      offlinePackagePath: pkgPath,
    }))
    expect(wrapper.text()).toContain('Klei 服务器令牌')
  })

  it('stays in online layout when inspect fails and blocks offline submit when disk space is insufficient', async () => {
    const pkgPath = 'D:\\bad.zip'
    pickOfflinePackageMock.mockResolvedValue({ ok: true, path: pkgPath })
    inspectOfflinePackageMock.mockRejectedValueOnce(new Error('离线安装包不完整（缺少 dst-server/data 资源目录）'))

    const wrapper = mount(SetupWizard, { global: { stubs: { FaIcon: true } } })
    await flushPromises()

    await wrapper.findAll('button').find(b => b.text().trim() === '导入离线包')!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('离线安装包不完整')
    expect(wrapper.text()).toContain('跟随系统代理')
    expect(wrapper.findAll('button').find(b => b.text().trim() === '创建并下载服务端')).toBeDefined()

    inspectOfflinePackageMock.mockResolvedValueOnce({
      data: {
        packagePath: 'D:\\huge.zip',
        fileName: 'huge.zip',
        archiveSizeBytes: 500 * 1024 ** 3,
        schemaVersion: 1,
        appId: '343050',
        buildId: '27519558',
        gameVersion: '768736',
        binaryPath: 'bin64/dontstarve_dedicated_server_nullrenderer_x64.exe',
        packedAt: null,
        includesSteamcmd: false,
        includesRedist: false,
        fileCount: 10,
        uncompressedSizeBytes: 500 * 1024 ** 3,
        hasManifest: true,
      },
    })
    pickOfflinePackageMock.mockResolvedValueOnce({ ok: true, path: 'D:\\huge.zip' })
    await wrapper.findAll('button').find(b => b.text().trim() === '导入离线包')!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('目标磁盘可用空间不足')
    const submitBtn = wrapper.findAll('button').find(b => b.text().trim() === '创建并导入离线包')!
    expect(submitBtn.attributes('disabled')).toBeDefined()
  })

  it('reuses existing instance via updateInstance when switching from failed online download to offline import', async () => {
    const pkgPath = 'D:\\dst-offline.zip'
    createInstanceMock.mockResolvedValue({ data: { id: 'inst-takeover' } })
    updateInstanceMock.mockResolvedValue({ data: { isSuccess: true } })
    pickOfflinePackageMock.mockResolvedValue({ ok: true, path: pkgPath })
    inspectOfflinePackageMock.mockResolvedValue({
      data: {
        packagePath: pkgPath,
        fileName: 'dst-offline.zip',
        archiveSizeBytes: 1024,
        schemaVersion: 1,
        appId: '343050',
        buildId: '27519558',
        gameVersion: '768736',
        binaryPath: 'bin64/dontstarve_dedicated_server_nullrenderer_x64.exe',
        packedAt: null,
        includesSteamcmd: true,
        includesRedist: true,
        fileCount: 100,
        uncompressedSizeBytes: 1024,
        hasManifest: true,
      },
    })
    getInstanceListMock
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({
        data: [{ id: 'inst-takeover', status: 'error', installPercent: 5, installLogStatus: 'failed', lastError: '下载失败' }],
      })
      .mockResolvedValueOnce({
        data: [{ id: 'inst-takeover', status: 'stopped', installPercent: 100, installLogStatus: 'success', lastError: null }],
      })
    getInstallLogMock.mockResolvedValue({
      data: { progress: { phase: '安装完成', overallPercent: 100 } },
    })

    const wrapper = mount(SetupWizard, { global: { stubs: { FaIcon: true } } })
    await flushPromises()

    await wrapper.findAll('button').find(b => b.text().includes('创建并下载服务端'))!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('下载失败')
    expect(createInstanceMock).toHaveBeenCalledTimes(1)

    await wrapper.findAll('button').find(b => b.text().trim() === '导入离线包')!.trigger('click')
    await flushPromises()
    await wrapper.findAll('button').find(b => b.text().trim() === '创建并导入离线包')!.trigger('click')
    await flushPromises()

    expect(createInstanceMock).toHaveBeenCalledTimes(1)
    expect(updateInstanceMock).toHaveBeenCalledWith('inst-takeover', {
      force: true,
      offlinePackagePath: pkgPath,
    })
    expect(wrapper.text()).toContain('Klei 服务器令牌')
  })

  it('shows guest join entry when tunnel plugin is installed even if disabled', async () => {
    getTunnelStatusMock.mockResolvedValueOnce({ data: { pluginInstalled: true, pluginEnabled: false } })
    const wrapper = mount(SetupWizard, { global: { stubs: { FaIcon: true } } })
    await flushPromises()

    expect(getTunnelStatusMock).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toContain('我是受邀朋友，直接输房间码加入 →')
  })

  it('hides guest join entry when tunnel plugin is uninstalled', async () => {
    getTunnelStatusMock.mockResolvedValueOnce({ data: { pluginInstalled: false, pluginEnabled: false } })
    const wrapper = mount(SetupWizard, { global: { stubs: { FaIcon: true } } })
    await flushPromises()

    expect(getTunnelStatusMock).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).not.toContain('我是受邀朋友，直接输房间码加入 →')
  })
})
