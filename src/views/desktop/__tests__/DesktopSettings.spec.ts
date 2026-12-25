import { flushPromises, mount } from '@vue/test-utils'
import { NSwitch } from 'naive-ui'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import DesktopSettings from '../DesktopSettings.vue'

const {
  getDesktopNetworkMock,
  saveDesktopNetworkMock,
  getInstanceListMock,
  getDesktopPreferencesMock,
  updateDesktopPreferencesMock,
  pickAsciiDirectoryMock,
  openPathInExplorerMock,
  changeDataRootMock,
  inspectDataRootMock,
  downloadAppUpdateMock,
  cancelAppUpdateDownloadMock,
  quitAndInstallUpdateMock,
  getUpdateStatusMock,
  messageWarningMock,
} = vi.hoisted(() => ({
  getDesktopNetworkMock: vi.fn(),
  saveDesktopNetworkMock: vi.fn(),
  getInstanceListMock: vi.fn(),
  getDesktopPreferencesMock: vi.fn(),
  updateDesktopPreferencesMock: vi.fn(),
  pickAsciiDirectoryMock: vi.fn(),
  openPathInExplorerMock: vi.fn(),
  changeDataRootMock: vi.fn(),
  inspectDataRootMock: vi.fn(),
  downloadAppUpdateMock: vi.fn(),
  cancelAppUpdateDownloadMock: vi.fn(),
  quitAndInstallUpdateMock: vi.fn(),
  getUpdateStatusMock: vi.fn(),
  messageWarningMock: vi.fn(),
}))

let updateStatusListener: ((status: any) => void) | null = null

let grantedPermissions = new Set<string>([
  'settings:read',
  'settings:write',
  'instance:read',
  'member:read',
  'role:read',
  'plugin:read',
  'plugin:manage',
])

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({
    auth: (key: string) => grantedPermissions.has(key),
  }),
}))

vi.mock('@/api/modules/mcp', () => ({
  default: {
    getMcpInfo: vi.fn().mockResolvedValue({
      data: {
        endpointPath: '/mcp',
        protocolVersion: '2025-03-26',
        readonlyTools: [],
        safeOpsTools: [],
        forbiddenActions: [],
      },
    }),
    listTokens: vi.fn().mockResolvedValue({ data: { tokens: [] } }),
    createToken: vi.fn(),
    revokeToken: vi.fn(),
  },
}))

vi.mock('@/api/modules/plugin', () => ({
  default: {
    listPlugins: vi.fn().mockResolvedValue({
      data: {
        hostApiVersion: 2,
        pluginsRoot: 'D:\\BubbleSharkData\\plugins',
        items: [],
        storeNotice: '这里只列官方插件。',
      },
    }),
  },
}))

vi.mock('@/api/modules/system', () => ({
  default: {
    getDesktopNetworkSettings: getDesktopNetworkMock,
    saveDesktopNetworkSettings: saveDesktopNetworkMock,
    getPluginAudit: vi.fn().mockResolvedValue({ data: { auditRoot: 'D:\\audit', records: [] } }),
  },
}))

vi.mock('@/api/modules/instance', () => ({
  default: {
    getInstanceList: getInstanceListMock,
  },
}))

vi.mock('naive-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('naive-ui')>()
  return {
    ...actual,
    useMessage: () => ({
      success: vi.fn(),
      error: vi.fn(),
      warning: messageWarningMock,
      info: vi.fn(),
      loading: () => ({ destroy: vi.fn() }),
    }),
    useDialog: () => ({
      warning: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
    }),
  }
})

vi.mock('@/api/modules/ai', () => ({
  default: {
    getPresets: vi.fn().mockResolvedValue({ data: { runtimeMode: 'desktop', presets: [] } }),
    listProfiles: vi.fn().mockResolvedValue({ data: { profiles: [] } }),
    getSearchConfig: vi.fn().mockResolvedValue({
      data: {
        config: {
          provider: 'none',
          baseUrl: '',
          hasApiKey: false,
          apiKeyMasked: '',
          allowLocalAddress: false,
          useSystemProxy: true,
          enabled: false,
        },
      },
    }),
  },
}))

describe('DesktopSettings.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    grantedPermissions = new Set([
      'settings:read',
      'settings:write',
      'instance:read',
      'member:read',
      'role:read',
      'plugin:read',
      'plugin:manage',
    ])

    getInstanceListMock.mockResolvedValue({ data: [] })
    getDesktopNetworkMock.mockResolvedValue({
      data: {
        lanAccessEnabled: false,
        port: 8888,
        host: '127.0.0.1',
        lanAddresses: [],
        hasCustomPassword: false,
      },
    })
    getDesktopPreferencesMock.mockResolvedValue({
      dataRoot: 'D:\\BubbleSharkData',
      defaultWorldRoot: 'D:\\BubbleSharkData\\instances',
      lastActiveInstanceId: 'inst-1',
      minimizeToTray: true,
      followSystemProxy: true,
    })
    updateDesktopPreferencesMock.mockResolvedValue({
      dataRoot: 'D:\\BubbleSharkData',
      defaultWorldRoot: 'F:\\DSTWorlds',
      lastActiveInstanceId: 'inst-1',
      minimizeToTray: true,
      followSystemProxy: true,
    })
    pickAsciiDirectoryMock.mockResolvedValue({ ok: true, path: 'F:\\DSTWorlds' })
    changeDataRootMock.mockResolvedValue({
      ok: true,
      preferences: {
        dataRoot: 'G:\\BubbleSharkData',
        defaultWorldRoot: 'G:\\BubbleSharkData\\instances',
        lastActiveInstanceId: 'inst-1',
        minimizeToTray: true,
        followSystemProxy: true,
      },
      previousDataRoot: 'D:\\BubbleSharkData',
      cleanedPreviousRoot: false,
      reloaded: true,
    })

    window.bspDesktop = {
      version: '1.1.0',
      isPortable: false,
      consumeBootstrapSession: vi.fn(),
      pickAsciiDirectory: pickAsciiDirectoryMock,
      pickOfflinePackage: vi.fn(),
      suggestDefaultDataRoot: vi.fn(),
      scanLocalKleiSaves: vi.fn(),
      openPathInExplorer: openPathInExplorerMock,
      openExternalUrl: vi.fn(),
      getSystemProxyStatus: vi.fn().mockResolvedValue({
        enabled: false,
        detectedProxy: null,
        followSystem: true,
      }),
      setFollowSystemProxy: vi.fn(),
      checkFirewallStatus: vi.fn().mockResolvedValue({ allowed: true, missingPaths: [] }),
      configureFirewallWithUac: vi.fn(),
      restartBackend: vi.fn(),
      getUpdateStatus: getUpdateStatusMock.mockResolvedValue({
        supported: true,
        isPortable: false,
        stage: 'idle',
        checking: false,
        downloading: false,
        updateAvailable: false,
        downloaded: false,
        currentVersion: '1.1.0',
        latestVersion: null,
        releaseUrl: 'https://github.com/PMAT77/bubble-shark-panel/releases/latest',
        progressPercent: null,
        transferredBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        downloadedFile: null,
        error: null,
      }),
      checkAppUpdate: vi.fn(),
      downloadAppUpdate: downloadAppUpdateMock,
      cancelAppUpdateDownload: cancelAppUpdateDownloadMock,
      quitAndInstallUpdate: quitAndInstallUpdateMock,
      downloadAndInstallUpdate: vi.fn(),
      onUpdateStatusChange: vi.fn((listener) => {
        updateStatusListener = listener
        return () => {
          updateStatusListener = null
        }
      }),
      getDesktopPreferences: getDesktopPreferencesMock,
      updateDesktopPreferences: updateDesktopPreferencesMock,
      inspectDataRoot: inspectDataRootMock.mockResolvedValue({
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
      getReleaseNotes: vi.fn().mockResolvedValue({
        currentVersion: '1.1.0',
        lastSeenVersion: '1.1.0',
        hasUnread: false,
        currentEntry: null,
        versions: [],
        availableUpdate: null,
        releaseUrl: 'https://github.com/PMAT77/bubble-shark-panel/releases/tag/v1.1.0',
      }),
      markReleaseNotesSeen: vi.fn(),
      onOpenReleaseNotes: vi.fn(() => () => {}),
    }
  })

  afterEach(() => {
    delete window.bspDesktop
  })

  it('hides sub-account management when LAN is off and updates defaultWorldRoot without altering dataRoot', async () => {
    getDesktopNetworkMock.mockResolvedValue({
      data: {
        lanAccessEnabled: false,
        port: 8888,
        host: '127.0.0.1',
        lanAddresses: [],
        hasCustomPassword: false,
      },
    })

    const wrapper = mount(DesktopSettings, {
      global: {
        stubs: {
          FaIcon: true,
          MembersSection: { template: '<div data-testid="members-section-stub" />' },
          RolesSection: { template: '<div data-testid="roles-section-stub" />' },
        },
      },
    })
    await flushPromises()

    expect(wrapper.text()).not.toContain('多账号 / 子账号管理')
    expect(wrapper.find('[data-testid="members-section-stub"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('D:\\BubbleSharkData')

    const changeDirBtn = wrapper.findAll('button').find(b => b.text().includes('更改目录'))
    expect(changeDirBtn).toBeDefined()
    await changeDirBtn!.trigger('click')
    await flushPromises()

    expect(updateDesktopPreferencesMock).toHaveBeenCalledWith({ defaultWorldRoot: 'F:\\DSTWorlds' })
    expect(wrapper.text()).toContain('F:\\DSTWorlds')
    expect(wrapper.text()).toContain('D:\\BubbleSharkData')
  })

  it('reveals collapsible sub-account management and allows password update when LAN is enabled', async () => {
    getDesktopNetworkMock.mockResolvedValue({
      data: {
        lanAccessEnabled: true,
        port: 8888,
        host: '0.0.0.0',
        lanAddresses: ['192.168.1.24'],
        hasCustomPassword: true,
      },
    })

    const wrapper = mount(DesktopSettings, {
      global: {
        stubs: {
          FaIcon: true,
          MembersSection: { template: '<div data-testid="members-section-stub" />' },
          RolesSection: { template: '<div data-testid="roles-section-stub" />' },
        },
      },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('多账号 / 子账号管理')
    expect(wrapper.text()).toContain('修改管理员密码')
    expect(wrapper.find('[data-testid="members-section-stub"]').exists()).toBe(false)

    const toggleHeader = wrapper.find('[role="button"]')
    await toggleHeader.trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-testid="members-section-stub"]').exists()).toBe(true)
  })

  it('opens dataRoot and defaultWorldRoot folders in explorer and migrates dataRoot via confirmation modal', async () => {
    const wrapper = mount(DesktopSettings, {
      global: {
        stubs: {
          FaIcon: true,
          MembersSection: { template: '<div data-testid="members-section-stub" />' },
          RolesSection: { template: '<div data-testid="roles-section-stub" />' },
        },
      },
    })
    await flushPromises()

    const openButtons = wrapper.findAll('button').filter(b => b.text().includes('打开目录'))
    expect(openButtons.length).toBeGreaterThanOrEqual(2)
    await openButtons[0]!.trigger('click')
    await openButtons[1]!.trigger('click')
    await flushPromises()

    expect(openPathInExplorerMock).toHaveBeenCalledWith('D:\\BubbleSharkData')
    expect(openPathInExplorerMock).toHaveBeenCalledWith('D:\\BubbleSharkData\\instances')

    pickAsciiDirectoryMock.mockResolvedValueOnce({ ok: true, path: 'G:\\BubbleSharkData' })
    getDesktopPreferencesMock.mockResolvedValueOnce({
      dataRoot: 'G:\\BubbleSharkData',
      defaultWorldRoot: 'G:\\BubbleSharkData\\instances',
      lastActiveInstanceId: 'inst-1',
      minimizeToTray: true,
      followSystemProxy: true,
    })
    const migrateBtn = wrapper.findAll('button').find(b => b.text().includes('更改 / 迁移目录'))
    expect(migrateBtn).toBeDefined()
    await migrateBtn!.trigger('click')
    await flushPromises()

    const confirmBtn = Array.from(document.body.querySelectorAll('button'))
      .find(btn => btn.textContent?.includes('确认迁移'))
    expect(confirmBtn).toBeDefined()
    confirmBtn!.click()
    await flushPromises()

    expect(changeDataRootMock).toHaveBeenCalledWith(expect.objectContaining({
      nextDataRoot: 'G:\\BubbleSharkData',
      mode: 'migrate',
    }))
    expect(wrapper.text()).toContain('G:\\BubbleSharkData')
  })

  it('switches modal to attach mode when picking a directory containing an existing panel database', async () => {
    pickAsciiDirectoryMock.mockResolvedValueOnce({ ok: true, path: 'E:\\OldBubbleSharkData' })
    inspectDataRootMock.mockResolvedValueOnce({
      ok: true,
      normalizedPath: 'E:\\OldBubbleSharkData',
      exists: true,
      isEmpty: false,
      hasDatabase: true,
      instanceCount: 3,
      instanceNames: ['w1', 'w2', 'w3'],
      backupCount: 2,
      updatedAt: '2026-12-20T08:00:00.000Z',
    })

    const wrapper = mount(DesktopSettings, {
      global: {
        stubs: {
          FaIcon: true,
          MembersSection: { template: '<div data-testid="members-section-stub" />' },
          RolesSection: { template: '<div data-testid="roles-section-stub" />' },
        },
      },
    })
    await flushPromises()

    const migrateBtn = wrapper.findAll('button').find(b => b.text().includes('更改 / 迁移目录'))
    await migrateBtn!.trigger('click')
    await flushPromises()

    expect(document.body.textContent).toContain('确认关联已有面板数据目录')
    expect(document.body.textContent).toContain('3 个世界目录')

    const confirmAttachBtn = Array.from(document.body.querySelectorAll('button'))
      .find(btn => btn.textContent?.includes('确认关联并恢复'))
    expect(confirmAttachBtn).toBeDefined()
    confirmAttachBtn!.click()
    await flushPromises()

    expect(changeDataRootMock).toHaveBeenCalledWith(expect.objectContaining({
      nextDataRoot: 'E:\\OldBubbleSharkData',
      mode: 'attach',
    }))
  })

  it('renders live download progress, cancel button, restart-and-install, and error fallback', async () => {
    cancelAppUpdateDownloadMock.mockResolvedValue({
      supported: true,
      isPortable: false,
      stage: 'available',
      checking: false,
      downloading: false,
      updateAvailable: true,
      downloaded: false,
      currentVersion: '1.1.0',
      latestVersion: '1.2.0',
      releaseUrl: 'https://github.com/PMAT77/bubble-shark-panel/releases/tag/v1.2.0',
      progressPercent: null,
      transferredBytes: null,
      totalBytes: null,
      bytesPerSecond: null,
      downloadedFile: null,
      error: null,
    })
    quitAndInstallUpdateMock.mockResolvedValue({ ok: true })

    const wrapper = mount(DesktopSettings, {
      global: {
        stubs: {
          FaIcon: true,
          MembersSection: { template: '<div data-testid="members-section-stub" />' },
          RolesSection: { template: '<div data-testid="roles-section-stub" />' },
        },
      },
    })
    await flushPromises()

    updateStatusListener?.({
      supported: true,
      isPortable: false,
      stage: 'downloading',
      checking: false,
      downloading: true,
      updateAvailable: true,
      downloaded: false,
      currentVersion: '1.1.0',
      latestVersion: '1.2.0',
      releaseUrl: 'https://github.com/PMAT77/bubble-shark-panel/releases/tag/v1.2.0',
      progressPercent: 62,
      transferredBytes: 62 * 1024 * 1024,
      totalBytes: 100 * 1024 * 1024,
      bytesPerSecond: 2 * 1024 * 1024,
      downloadedFile: null,
      error: null,
    })
    await flushPromises()

    expect(wrapper.text()).toContain('62.0 MB / 100.0 MB')
    expect(wrapper.text()).toContain('2.0 MB/s')
    const cancelBtn = wrapper.findAll('button').find(b => b.text().includes('取消下载'))
    expect(cancelBtn).toBeDefined()
    await cancelBtn!.trigger('click')
    expect(cancelAppUpdateDownloadMock).toHaveBeenCalledTimes(1)

    updateStatusListener?.({
      supported: true,
      isPortable: false,
      stage: 'downloaded',
      checking: false,
      downloading: false,
      updateAvailable: true,
      downloaded: true,
      currentVersion: '1.1.0',
      latestVersion: '1.2.0',
      releaseUrl: 'https://github.com/PMAT77/bubble-shark-panel/releases/tag/v1.2.0',
      progressPercent: 100,
      transferredBytes: 100 * 1024 * 1024,
      totalBytes: 100 * 1024 * 1024,
      bytesPerSecond: null,
      downloadedFile: 'C:\\cache\\setup.exe',
      error: null,
    })
    await flushPromises()

    const installBtn = wrapper.findAll('button').find(b => b.text().includes('重启并安装 1.2.0'))
    expect(installBtn).toBeDefined()
    await installBtn!.trigger('click')
    expect(quitAndInstallUpdateMock).toHaveBeenCalledTimes(1)

    updateStatusListener?.({
      supported: true,
      isPortable: false,
      stage: 'error',
      checking: false,
      downloading: false,
      updateAvailable: true,
      downloaded: false,
      currentVersion: '1.1.0',
      latestVersion: '1.2.0',
      releaseUrl: 'https://github.com/PMAT77/bubble-shark-panel/releases/tag/v1.2.0',
      progressPercent: null,
      transferredBytes: null,
      totalBytes: null,
      bytesPerSecond: null,
      downloadedFile: null,
      error: '下载连接被中断，请重试',
    })
    await flushPromises()

    expect(wrapper.text()).toContain('下载连接被中断')
    expect(wrapper.text()).toContain('重试下载')
    expect(wrapper.text()).toContain('浏览器手动下载')
  })

  it('disables dataRoot migration button while an instance is running', async () => {
    getInstanceListMock.mockResolvedValueOnce({
      data: [{ id: 'inst-run', status: 'running' }],
    })

    const wrapper = mount(DesktopSettings, {
      global: {
        stubs: {
          FaIcon: true,
          MembersSection: { template: '<div data-testid="members-section-stub" />' },
          RolesSection: { template: '<div data-testid="roles-section-stub" />' },
        },
      },
    })
    await flushPromises()

    const migrateBtn = wrapper.findAll('button').find(b => b.text().includes('更改 / 迁移目录'))
    expect(migrateBtn).toBeDefined()
    expect(migrateBtn!.attributes('disabled')).toBeDefined()
  })

  it('splits desktop settings into general and AI model sections', async () => {
    const wrapper = mount(DesktopSettings, {
      global: {
        stubs: {
          FaIcon: true,
          MembersSection: { template: '<div data-testid="members-section-stub" />' },
          RolesSection: { template: '<div data-testid="roles-section-stub" />' },
        },
      },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('通用设置')
    expect(wrapper.text()).toContain('AI 模型')
    expect(wrapper.text()).toContain('局域网共享与访问控制')
    expect(wrapper.text()).not.toContain('本地离线规则诊断')

    const modelNavBtn = wrapper.findAll('nav button').find(b => b.text().includes('AI 模型'))
    expect(modelNavBtn).toBeDefined()
    await modelNavBtn!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('本地离线规则诊断')
    expect(wrapper.text()).not.toContain('局域网共享与访问控制')

    const mcpNavBtn = wrapper.findAll('nav button').find(b => b.text().includes('AI 连接 / MCP'))
    expect(mcpNavBtn).toBeDefined()
    await mcpNavBtn!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('内置 MCP 服务地址')

    const pluginsNavBtn = wrapper.findAll('nav button').find(b => b.text().includes('插件管理'))
    expect(pluginsNavBtn).toBeDefined()
    await pluginsNavBtn!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('导入插件包')
  })

  it('highlights password field instead of rendering an error banner on weak or empty LAN password', async () => {
    const wrapper = mount(DesktopSettings, {
      global: {
        stubs: {
          FaIcon: true,
          MembersSection: { template: '<div data-testid="members-section-stub" />' },
          RolesSection: { template: '<div data-testid="roles-section-stub" />' },
        },
      },
    })
    await flushPromises()

    const lanSwitch = wrapper.findAllComponents(NSwitch).find(sw => sw.attributes('aria-label') === '允许局域网设备访问管理页面')
    expect(lanSwitch).toBeDefined()
    lanSwitch!.vm.$emit('update:value', true)
    await flushPromises()

    const saveBtn = wrapper.findAll('button').find(b => b.text().includes('保存局域网设置'))
    expect(saveBtn).toBeDefined()

    // 空密码点击保存
    await saveBtn!.trigger('click')
    await flushPromises()
    expect(saveDesktopNetworkMock).not.toHaveBeenCalled()
    expect(wrapper.text()).not.toContain('保存局域网设置失败')
    expect(messageWarningMock).toHaveBeenLastCalledWith('首次开启局域网必须设置管理员密码')

    const pwdInput = wrapper.find('input[type="password"]')
    expect(pwdInput.exists()).toBe(true)
    expect(pwdInput.element.closest('.n-input')?.classList.contains('n-input--error-status')).toBe(true)

    // 输入弱密码再次点击保存
    await pwdInput.setValue('4455tt')
    await flushPromises()
    expect(pwdInput.element.closest('.n-input')?.classList.contains('n-input--error-status')).toBe(false)

    await saveBtn!.trigger('click')
    await flushPromises()
    expect(saveDesktopNetworkMock).not.toHaveBeenCalled()
    expect(pwdInput.element.closest('.n-input')?.classList.contains('n-input--error-status')).toBe(true)
    expect(messageWarningMock).toHaveBeenLastCalledWith(expect.stringContaining('密码必须为 8-64 位'))

    // 输入强密码后高亮清除
    await pwdInput.setValue('Bsp@2026Strong!')
    await flushPromises()
    expect(pwdInput.element.closest('.n-input')?.classList.contains('n-input--error-status')).toBe(false)
  })

  it('clears residual password when disabling LAN and hides LAN addresses after saving', async () => {
    getDesktopNetworkMock.mockResolvedValue({
      data: {
        lanAccessEnabled: true,
        port: 8888,
        host: '0.0.0.0',
        lanAddresses: ['192.168.1.24'],
        hasCustomPassword: true,
      },
    })
    saveDesktopNetworkMock.mockResolvedValue({
      data: {
        lanAccessEnabled: false,
        port: 8888,
        host: '127.0.0.1',
        lanAddresses: ['192.168.1.24'],
        hasCustomPassword: true,
        restartRequired: true,
      },
    })

    const wrapper = mount(DesktopSettings, {
      global: {
        stubs: {
          FaIcon: true,
          MembersSection: { template: '<div data-testid="members-section-stub" />' },
          RolesSection: { template: '<div data-testid="roles-section-stub" />' },
        },
      },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('http://192.168.1.24:8888')
    const pwdInput = wrapper.find('input[type="password"]')
    await pwdInput.setValue('4455tt')
    await flushPromises()

    const lanSwitch = wrapper.findAllComponents(NSwitch).find(sw => sw.attributes('aria-label') === '允许局域网设备访问管理页面')
    expect(lanSwitch).toBeDefined()
    lanSwitch!.vm.$emit('update:value', false)
    await flushPromises()

    const saveBtn = wrapper.findAll('button').find(b => b.text().includes('保存局域网设置'))
    expect(saveBtn).toBeDefined()
    await saveBtn!.trigger('click')
    await flushPromises()

    expect(saveDesktopNetworkMock).toHaveBeenCalledWith({
      lanAccessEnabled: false,
      port: 8888,
    })
    expect(wrapper.text()).not.toContain('http://192.168.1.24:8888')
    expect(wrapper.text()).toContain('立即重启本地服务')
  })
})
