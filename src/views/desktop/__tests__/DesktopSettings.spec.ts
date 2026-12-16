import { flushPromises, mount } from '@vue/test-utils'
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
} = vi.hoisted(() => ({
  getDesktopNetworkMock: vi.fn(),
  saveDesktopNetworkMock: vi.fn(),
  getInstanceListMock: vi.fn(),
  getDesktopPreferencesMock: vi.fn(),
  updateDesktopPreferencesMock: vi.fn(),
  pickAsciiDirectoryMock: vi.fn(),
  openPathInExplorerMock: vi.fn(),
  changeDataRootMock: vi.fn(),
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
      warning: vi.fn(),
      info: vi.fn(),
    }),
  }
})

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
})
