import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import McpAccessSection from '../McpAccessSection.vue'

const {
  getMcpInfoMock,
  listTokensMock,
  createTokenMock,
  revokeTokenMock,
  getInstanceListMock,
  copyMock,
  dialogWarningMock,
  messageSuccessMock,
} = vi.hoisted(() => ({
  getMcpInfoMock: vi.fn(),
  listTokensMock: vi.fn(),
  createTokenMock: vi.fn(),
  revokeTokenMock: vi.fn(),
  getInstanceListMock: vi.fn(),
  copyMock: vi.fn().mockResolvedValue(true),
  dialogWarningMock: vi.fn(),
  messageSuccessMock: vi.fn(),
}))

let grantedPermissions = new Set<string>(['settings:read', 'settings:write', 'instance:read'])

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({
    auth: (key: string) => grantedPermissions.has(key),
  }),
}))

vi.mock('@/api/modules/mcp', () => ({
  default: {
    getMcpInfo: getMcpInfoMock,
    listTokens: listTokensMock,
    createToken: createTokenMock,
    revokeToken: revokeTokenMock,
  },
}))

vi.mock('@/api/modules/instance', () => ({
  default: {
    getInstanceList: getInstanceListMock,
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
      warning: dialogWarningMock,
    }),
  }
})

describe('McpAccessSection.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    grantedPermissions = new Set(['settings:read', 'settings:write', 'instance:read'])
    getMcpInfoMock.mockResolvedValue({
      data: {
        endpointPath: '/mcp',
        protocolVersion: '2025-03-26',
        readonlyTools: [{ name: 'list_instances', description: '列出实例', profile: 'readonly' }],
        safeOpsTools: [{ name: 'start_instance', description: '启动实例', profile: 'safe-ops' }],
        forbiddenActions: ['删除实例'],
      },
    })
    listTokensMock.mockResolvedValue({
      data: {
        tokens: [
          {
            id: 'pat_1',
            name: '本地 Cursor',
            tokenPrefix: 'bsp_pat_abcdef',
            mcpProfile: 'readonly',
            scopes: ['instance:read'],
            instanceScope: 'all',
            instanceIds: [],
            expiresAt: null,
            lastUsedAt: null,
            lastUsedIp: null,
            revokedAt: null,
            createdAt: '2026-12-24T00:00:00.000Z',
          },
        ],
      },
    })
    createTokenMock.mockResolvedValue({
      data: {
        rawToken: 'bsp_pat_ONCE_VISIBLE_TOKEN_123456',
        token: {
          id: 'pat_2',
          name: '新令牌',
          tokenPrefix: 'bsp_pat_ONCE_V',
          mcpProfile: 'readonly',
          scopes: ['instance:read'],
          instanceScope: 'all',
          instanceIds: [],
          expiresAt: null,
          lastUsedAt: null,
          lastUsedIp: null,
          revokedAt: null,
          createdAt: '2026-12-24T01:00:00.000Z',
        },
      },
    })
    revokeTokenMock.mockResolvedValue({ data: { revoked: true, tokenId: 'pat_1' } })
    getInstanceListMock.mockResolvedValue({ data: [{ id: 'inst-1', name: '主服' }] })
  })

  it('无 settings:write 权限时隐藏创建与吊销入口', async () => {
    grantedPermissions = new Set(['settings:read', 'instance:read'])
    const wrapper = mount(McpAccessSection, {
      props: { variant: 'web' },
      global: { stubs: { FaIcon: true } },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('本地 Cursor')
    expect(wrapper.text()).not.toContain('创建访问令牌')
    expect(wrapper.text()).not.toContain('吊销')
  })

  it('创建令牌后一次性展示明文并在确认保存后隐藏，支持吊销确认', async () => {
    const wrapper = mount(McpAccessSection, {
      props: { variant: 'desktop' },
      global: { stubs: { FaIcon: true } },
    })
    await flushPromises()

    const createOpenBtn = wrapper.findAll('button').find(btn => btn.text().includes('创建访问令牌'))
    expect(createOpenBtn).toBeDefined()
    await createOpenBtn!.trigger('click')
    await flushPromises()

    const nameInput = wrapper.find('input[placeholder*="Cursor"]')
    await nameInput.setValue('新令牌')
    await flushPromises()

    const submitBtn = wrapper.findAll('button').find(btn => btn.text().includes('生成令牌'))
    expect(submitBtn).toBeDefined()
    await submitBtn!.trigger('click')
    await flushPromises()

    expect(createTokenMock).toHaveBeenCalledWith(expect.objectContaining({
      name: '新令牌',
      mcpProfile: 'readonly',
      instanceScope: 'all',
    }))
    expect(wrapper.text()).toContain('bsp_pat_ONCE_VISIBLE_TOKEN_123456')

    const dismissBtn = wrapper.findAll('button').find(btn => btn.text().includes('我已保存'))
    expect(dismissBtn).toBeDefined()
    await dismissBtn!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('bsp_pat_ONCE_VISIBLE_TOKEN_123456')

    const revokeBtn = wrapper.findAll('button').find(btn => btn.text() === '吊销')
    expect(revokeBtn).toBeDefined()
    await revokeBtn!.trigger('click')
    expect(dialogWarningMock).toHaveBeenCalledTimes(1)
  })

  it('包含 DeepSeek Harness 与 WorkBuddy 示例，右上角复制图标按钮可用，并渲染工具说明清单', async () => {
    const wrapper = mount(McpAccessSection, {
      props: { variant: 'desktop' },
      global: { stubs: { FaIcon: true } },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('DeepSeek Harness')
    expect(wrapper.text()).toContain('WorkBuddy')
    expect(wrapper.text()).not.toContain('复制配置')

    const copyBtn = wrapper.find('button[aria-label="复制通用 HTTP MCP 配置"]')
    expect(copyBtn.exists()).toBe(true)
    await copyBtn.trigger('click')
    await flushPromises()
    expect(copyMock).toHaveBeenCalledTimes(1)
    expect(copyMock.mock.calls[0]?.[0]).toContain('"mcpServers"')

    const deepseekTab = wrapper.findAll('.n-tabs-tab').find(tab => tab.text().includes('DeepSeek Harness'))
    expect(deepseekTab).toBeDefined()
    await deepseekTab!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('@deepseek-ai/dsh-mcp-client')
    expect(wrapper.text()).toContain('transport: streamable-http')

    const workbuddyTab = wrapper.findAll('.n-tabs-tab').find(tab => tab.text().includes('WorkBuddy'))
    expect(workbuddyTab).toBeDefined()
    await workbuddyTab!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('"streamableHttp"')

    const collapseHeader = wrapper.findAll('.n-collapse-item__header-main').find(el => el.text().includes('可用工具与永久禁用清单'))
    expect(collapseHeader).toBeDefined()
    await collapseHeader!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('list_instances')
    expect(wrapper.text()).toContain('列出实例')
    expect(wrapper.text()).toContain('start_instance')
    expect(wrapper.text()).toContain('启动实例')
    expect(wrapper.text()).toContain('删除实例')
  })
})
