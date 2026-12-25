import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import DesktopNetworkSection from '../DesktopNetworkSection.vue'

const {
  getDesktopNetworkMock,
  saveDesktopNetworkMock,
  restartBackendMock,
} = vi.hoisted(() => ({
  getDesktopNetworkMock: vi.fn(),
  saveDesktopNetworkMock: vi.fn(),
  restartBackendMock: vi.fn(),
}))

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({ auth: () => true }),
}))

vi.mock('@/api/modules/system', () => ({
  default: {
    getDesktopNetworkSettings: getDesktopNetworkMock,
    saveDesktopNetworkSettings: saveDesktopNetworkMock,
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

describe('DesktopNetworkSection.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.bspDesktop = {
      version: '1.1.0',
      isPortable: false,
      consumeBootstrapSession: vi.fn(),
      pickAsciiDirectory: vi.fn(),
      pickOfflinePackage: vi.fn(),
      suggestDefaultDataRoot: vi.fn(),
      scanLocalKleiSaves: vi.fn(),
      openPathInExplorer: vi.fn(),
      openExternalUrl: vi.fn(),
      getSystemProxyStatus: vi.fn().mockResolvedValue({
        enabled: false,
        detectedProxy: null,
        followSystem: true,
      }),
      setFollowSystemProxy: vi.fn(),
      checkFirewallStatus: vi.fn(),
      configureFirewallWithUac: vi.fn(),
      restartBackend: restartBackendMock,
      getUpdateStatus: vi.fn().mockResolvedValue({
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

  it('hides section completely in regular Web browser (no bspDesktop bridge)', () => {
    delete window.bspDesktop
    const wrapper = mount(DesktopNetworkSection)
    expect(wrapper.text()).toBe('')
  })

  it('saves LAN sharing settings and triggers backend restart when restartRequired=true', async () => {
    getDesktopNetworkMock.mockResolvedValue({
      data: {
        lanAccessEnabled: false,
        port: 8888,
        host: '127.0.0.1',
        lanAddresses: [],
        hasCustomPassword: true,
      },
    })
    saveDesktopNetworkMock.mockResolvedValue({
      data: {
        lanAccessEnabled: true,
        port: 8888,
        host: '0.0.0.0',
        lanAddresses: ['192.168.1.20'],
        hasCustomPassword: true,
        restartRequired: true,
      },
    })
    restartBackendMock.mockResolvedValue({ ok: true, port: 8888 })

    const wrapper = mount(DesktopNetworkSection)
    await flushPromises()

    const saveBtn = wrapper.findAll('button').find(b => b.text().includes('保存局域网设置'))
    await saveBtn!.trigger('click')
    await flushPromises()

    const restartBtn = wrapper.findAll('button').find(b => b.text().includes('立即重启本地服务'))
    expect(restartBtn).toBeDefined()
    await restartBtn!.trigger('click')
    expect(restartBackendMock).toHaveBeenCalledTimes(1)
  })
})
