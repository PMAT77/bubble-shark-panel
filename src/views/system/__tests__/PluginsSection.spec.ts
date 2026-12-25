import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import PluginsSection from '../PluginsSection.vue'

const {
  listPluginsMock,
  getPluginAuditMock,
  getCommercialSupportMock,
  getPluginLicenseStatusMock,
  activatePluginLicenseMock,
  copyMock,
  messageSuccessMock,
} = vi.hoisted(() => ({
  listPluginsMock: vi.fn(),
  getPluginAuditMock: vi.fn(),
  getCommercialSupportMock: vi.fn(),
  getPluginLicenseStatusMock: vi.fn(),
  activatePluginLicenseMock: vi.fn(),
  copyMock: vi.fn().mockResolvedValue(true),
  messageSuccessMock: vi.fn(),
}))

const grantedPermissions = new Set(['plugin:read', 'plugin:manage', 'license:read'])

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({
    auth: (key: string) => grantedPermissions.has(key),
  }),
}))

vi.mock('@/api/modules/plugin', () => ({
  default: {
    listPlugins: listPluginsMock,
    toggle: vi.fn(),
    restart: vi.fn(),
    uninstall: vi.fn(),
    getPluginLicenseStatus: getPluginLicenseStatusMock,
    activatePluginLicense: activatePluginLicenseMock,
  },
}))

vi.mock('@/api/modules/system', () => ({
  default: {
    getPluginAudit: getPluginAuditMock,
    getCommercialSupport: getCommercialSupportMock,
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
      success: messageSuccessMock,
      error: vi.fn(),
      warning: vi.fn(),
      info: vi.fn(),
    }),
    useDialog: () => ({
      warning: vi.fn(),
      error: vi.fn(),
    }),
  }
})

describe('PluginsSection.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listPluginsMock.mockResolvedValue({
      data: {
        hostApiVersion: 2,
        pluginsRoot: 'D:\\BubbleSharkData\\plugins',
        storeNotice: '这里只列官方插件；面板不提供下单与支付，付款与合同都在面板之外完成。',
        items: [
          {
            id: 'pro-remote-backup',
            name: '异地与云备份',
            version: '-',
            apiVersion: 2,
            kind: 'commercial',
            state: 'disabled',
            enabled: false,
            message: '',
            capabilities: ['backups:read', 'backups:write', 'backups:delete', 'network:outbound'],
            hasDangerousCapabilities: true,
            signed: false,
            publisher: 'gsh-official',
            description: null,
            author: null,
            directory: '',
            runtime: { state: 'stopped', pid: null, startedAt: null, restarts: 0, lastError: null },
            installed: false,
            store: {
              summary: '把存档自动备份到另一台机器、WebDAV 或对象存储。',
              detail: '详情说明',
              access: { state: 'obtainable', label: '订阅后可获取', detail: '获取后导入' },
              requiredLicense: 'remote-backup',
              licenseSatisfied: false,
            },
          },
          {
            id: 'pro-multi-node',
            name: '多节点统一管理',
            version: '-',
            apiVersion: 2,
            kind: 'commercial',
            state: 'disabled',
            enabled: false,
            message: '',
            capabilities: ['instances:read'],
            hasDangerousCapabilities: false,
            signed: false,
            publisher: 'gsh-official',
            description: null,
            author: null,
            directory: '',
            runtime: { state: 'stopped', pid: null, startedAt: null, restarts: 0, lastError: null },
            installed: false,
            store: {
              summary: '一个面板管多台服务器的实例。',
              detail: '规划说明',
              access: { state: 'planned', label: '尚未开发', detail: '规划中' },
              requiredLicense: 'multi-node',
              licenseSatisfied: false,
            },
          },
        ],
      },
    })
    getPluginAuditMock.mockResolvedValue({
      data: {
        auditRoot: 'D:\\BubbleSharkData\\plugin-audit',
        records: [],
      },
    })
    getCommercialSupportMock.mockResolvedValue({
      data: {
        contact: {
          wechat: 'PMAT77',
          qqGroup: '1055694763',
          feishu: '',
          noteHint: '添加时请备注来意',
          repository: 'https://github.com/PMAT77/bubble-shark-panel',
        },
      },
    })
    getPluginLicenseStatusMock.mockResolvedValue({
      data: {
        license: {
          status: 'none',
          message: '未安装授权文件：Community 核心功能完整可用。',
          capabilities: [],
          customer: null,
          issuedAt: null,
          expiresAt: null,
          bound: false,
          daysRemaining: null,
        },
        fingerprint: 'bsp-test-fingerprint',
        publicKeyConfigured: true,
      },
    })
    activatePluginLicenseMock.mockResolvedValue({
      data: {
        license: {
          status: 'active',
          message: '授权有效（永久）。',
          capabilities: ['remote-backup'],
          customer: '测试客户',
          issuedAt: '2026-12-25T00:00:00.000Z',
          expiresAt: null,
          bound: false,
          daysRemaining: null,
        },
        fingerprint: 'bsp-test-fingerprint',
        publicKeyConfigured: true,
      },
    })
  })

  it('不渲染顶部冗余横幅，点击订阅弹出联系弹窗而非插入页面横幅', async () => {
    const wrapper = mount(PluginsSection, {
      props: { variant: 'desktop' },
      global: {
        stubs: {
          FaIcon: true,
          PluginDetailDialog: true,
          PluginImportDialog: true,
          PluginConfigForm: true,
          PluginLogsModal: true,
        },
      },
    })
    await flushPromises()

    // 切换到「可获取」标签
    const shelfTab = wrapper.findAll('.n-tabs-tab').find(tab => tab.text().includes('可获取'))
    expect(shelfTab).toBeDefined()
    await shelfTab!.trigger('click')
    await flushPromises()

    // 页面内不应有 storeNotice 灰框横幅与重复的付款提示文案，且隐藏「尚未开发」占位卡
    expect(wrapper.find('.n-alert').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('这里只列官方插件；面板不提供下单与支付')
    expect(wrapper.text()).not.toContain('付款与合同在面板之外完成')
    expect(wrapper.text()).not.toContain('尚未开发')
    expect(wrapper.text()).not.toContain('多节点统一管理')
    expect(shelfTab!.text()).toContain('可获取 (1)')
    expect(wrapper.text()).toContain('官方 · 商业插件')

    // 点击卡片底部「订阅」按钮，应弹出 Modal 而非插入页面横幅
    const subscribeBtn = wrapper.findAll('button').find(btn => btn.text().trim() === '订阅')
    expect(subscribeBtn).toBeDefined()
    await subscribeBtn!.trigger('click')
    await flushPromises()

    expect(getCommercialSupportMock).toHaveBeenCalledTimes(1)
    expect(wrapper.find('.n-alert').exists()).toBe(false)
    expect(document.body.textContent).toContain('获取商业插件与授权')
    expect(document.body.textContent).toContain('PMAT77')
    expect(document.body.textContent).toContain('1055694763')
  })

  it('点击目录快捷按钮复制插件目录路径', async () => {
    const wrapper = mount(PluginsSection, {
      props: { variant: 'web' },
      global: {
        stubs: {
          FaIcon: true,
          PluginDetailDialog: true,
          PluginImportDialog: true,
          PluginConfigForm: true,
          PluginLogsModal: true,
        },
      },
    })
    await flushPromises()

    const dirBtn = wrapper.findAll('button').find(btn => btn.text().includes('目录'))
    expect(dirBtn).toBeDefined()
    await dirBtn!.trigger('click')
    await flushPromises()

    expect(copyMock).toHaveBeenCalledWith('D:\\BubbleSharkData\\plugins')
    expect(messageSuccessMock).toHaveBeenCalledWith('插件目录路径已复制')
  })

  it('点击激活授权按钮弹出 Modal 并完成激活码提交', async () => {
    const wrapper = mount(PluginsSection, {
      props: { variant: 'web' },
      global: {
        stubs: {
          FaIcon: true,
          PluginDetailDialog: true,
          PluginImportDialog: true,
          PluginConfigForm: true,
          PluginLogsModal: true,
        },
      },
    })
    await flushPromises()

    const activateBtn = wrapper.findAll('button').find(btn => btn.text().includes('激活授权'))
    expect(activateBtn).toBeDefined()
    await activateBtn!.trigger('click')
    await flushPromises()

    expect(getPluginLicenseStatusMock).toHaveBeenCalledTimes(1)
    expect(wrapper.find('.n-alert').exists()).toBe(false)
    expect(document.body.textContent).toContain('激活商业授权')
    expect(document.body.textContent).toContain('bsp-test-fingerprint')

    const textarea = document.body.querySelector('textarea')
    expect(textarea).not.toBeNull()
    textarea!.value = 'bsp_lic_test_code'
    textarea!.dispatchEvent(new Event('input'))
    await flushPromises()

    const submitBtn = Array.from(document.body.querySelectorAll('button')).find(btn => btn.textContent?.includes('验证并激活'))
    expect(submitBtn).toBeDefined()
    submitBtn!.click()
    await flushPromises()

    expect(activatePluginLicenseMock).toHaveBeenCalledWith('bsp_lic_test_code')
    expect(messageSuccessMock).toHaveBeenCalledWith('授权已激活，商业插件权限已同步')
    expect(listPluginsMock).toHaveBeenCalledTimes(2)
  })
})
