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
  messageWarningMock: vi.fn(),
}))

let grantedPermissions = new Set<string>([
  'settings:read',
  'settings:write',
  'instance:read',
  'member:read',
  'role:read',
])

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({
    auth: (key: string) => grantedPermissions.has(key),
  }),
}))

vi.mock('@/api/modules/system', () => ({
  default: {
    getDesktopNetworkSettings: getDesktopNetworkMock,
    saveDesktopNetworkSettings: saveDesktopNetworkMock,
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
      checkAppUpdate: vi.fn(),
      downloadAndInstallUpdate: vi.fn(),
      getDesktopPreferences: getDesktopPreferencesMock,
      updateDesktopPreferences: updateDesktopPreferencesMock,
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
    const migrateBtn = wrapper.findAll('button').find(b => b.text().includes('迁移数据目录'))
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
    }))
    expect(wrapper.text()).toContain('G:\\BubbleSharkData')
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

    const migrateBtn = wrapper.findAll('button').find(b => b.text().includes('迁移数据目录'))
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
