import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import WorldTemplateBar from '../WorldTemplateBar.vue'

const {
  listWorldTemplatesMock,
  createWorldTemplateMock,
  messageSuccessMock,
} = vi.hoisted(() => ({
  listWorldTemplatesMock: vi.fn(),
  createWorldTemplateMock: vi.fn(),
  messageSuccessMock: vi.fn(),
}))

let grantedPermissions = new Set<string>(['world:read', 'world:write'])

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({
    auth: (key: string) => grantedPermissions.has(key),
  }),
}))

vi.mock('@/api/modules/world-template', () => ({
  default: {
    listWorldTemplates: listWorldTemplatesMock,
    createWorldTemplate: createWorldTemplateMock,
    updateWorldTemplate: vi.fn(),
    deleteWorldTemplate: vi.fn(),
    parseWorldTemplateLua: vi.fn(),
    importWorldTemplates: vi.fn(),
  },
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
    }),
  }
})

describe('WorldTemplateBar.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    grantedPermissions = new Set(['world:read', 'world:write'])
    listWorldTemplatesMock.mockResolvedValue({
      data: {
        official: [
          {
            id: 'official:surface:relaxed',
            source: 'official',
            name: '轻松模式',
            description: '更轻松的联机生存',
            worldKind: 'surface',
            worldgenPreset: 'SURVIVAL_TOGETHER',
            ruleOverrides: { portalresurection: 'always', resettime: 'none' },
            worldgenOverrides: {},
            recommendedGameMode: 'easy',
            ruleCount: 2,
            worldgenCount: 0,
            createdBy: null,
            createdAt: null,
            updatedAt: null,
          },
        ],
        custom: [
          {
            id: 'tpl-1',
            source: 'custom',
            name: '自定义养老服',
            description: '测试模板',
            worldKind: 'surface',
            worldgenPreset: 'SURVIVAL_DEFAULT_PLUS',
            ruleOverrides: { autumn: 'longseason' },
            worldgenOverrides: { world_size: 'huge' },
            recommendedGameMode: null,
            ruleCount: 1,
            worldgenCount: 1,
            createdBy: 'admin',
            createdAt: '2026-12-27T00:00:00.000Z',
            updatedAt: '2026-12-27T00:00:00.000Z',
          },
        ],
      },
    })
  })

  it('loads templates and shows save/manage actions when writable', async () => {
    const wrapper = mount(WorldTemplateBar, {
      props: {
        shard: 'master',
        worldgenPreset: 'SURVIVAL_TOGETHER',
        worldRules: { autumn: 'longseason' },
        worldgenConfig: {},
        worldGenerated: false,
        disabled: false,
      },
    })
    await flushPromises()
    expect(listWorldTemplatesMock).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toContain('预设模板')
    expect(wrapper.text()).toContain('存为模板')
    expect(wrapper.text()).toContain('模板库')
    expect(wrapper.text()).toContain('1')
  })

  it('hides save button when account lacks world:write permission', async () => {
    grantedPermissions = new Set(['world:read'])
    const wrapper = mount(WorldTemplateBar, {
      props: {
        shard: 'master',
        worldgenPreset: 'SURVIVAL_TOGETHER',
        worldRules: {},
        worldgenConfig: {},
        worldGenerated: true,
        disabled: false,
      },
    })
    await flushPromises()
    expect(wrapper.text()).not.toContain('存为模板')
    expect(wrapper.text()).toContain('模板库')
  })
})
