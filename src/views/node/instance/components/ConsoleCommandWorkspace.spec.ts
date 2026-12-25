import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ConsoleCommandCatalogDrawer from './ConsoleCommandCatalogDrawer.vue'
import ConsoleCommandFeed from './ConsoleCommandFeed.vue'
import ConsoleCommandInputBar from './ConsoleCommandInputBar.vue'
import { ALL_RUNNING_WORLDS_VALUE, CONSOLE_COMMANDS } from '../consoleCommands'

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({ auth: () => true }),
}))

const copyMock = vi.hoisted(() => vi.fn().mockResolvedValue(true))
vi.mock('@/utils/copyToClipboard', () => ({
  copyTextToClipboard: copyMock,
}))

vi.mock('naive-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('naive-ui')>()
  return {
    ...actual,
    useDialog: () => ({
      warning: vi.fn((opts: { onPositiveClick?: () => void }) => opts.onPositiveClick?.()),
    }),
  }
})

describe('ConsoleCommandWorkspace components', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(globalThis as Record<string, unknown>).faToast = {
      success: vi.fn(),
      error: vi.fn(),
      warning: vi.fn(),
      info: vi.fn(),
    }
  })

  it('ConsoleCommandFeed renders friendly receipts and multi-world status labels without duplicate catalog button in empty state', () => {
    const emptyWrapper = mount(ConsoleCommandFeed, {
      props: {
        running: true,
        favorites: [],
        records: [],
      },
      global: { stubs: { FaIcon: true } },
    })
    expect(emptyWrapper.text()).toContain('还没有执行记录')
    expect(emptyWrapper.text()).not.toContain('打开指令大全')

    const wrapper = mount(ConsoleCommandFeed, {
      props: {
        running: true,
        favorites: [],
        records: [{
          id: 'r1',
          at: '2026-12-25T10:00:00.000Z',
          title: '全员复活',
          command: 'print(1)',
          commandId: 'player-revive-all',
          targetLabel: '全部世界 (2)',
          results: [
            {
              worldId: 'master',
              worldName: '地上',
              status: 'ok',
              output: '已复活 1 名玩家',
              rawError: null,
              friendlyMessage: '已复活 1 名玩家',
              durationMs: 120,
            },
            {
              worldId: 'caves',
              worldName: '洞穴',
              status: 'error',
              output: '',
              rawError: 'attempt to index nil',
              friendlyMessage: '目标对象不存在',
              durationMs: 85,
            },
          ],
        }],
      },
      global: { stubs: { FaIcon: true } },
    })

    expect(wrapper.text()).toContain('全员复活')
    expect(wrapper.text()).toContain('全部世界 (2)')
    expect(wrapper.text()).toContain('执行成功')
    expect(wrapper.text()).toContain('已复活 1 名玩家')
    expect(wrapper.text()).toContain('执行失败')
    expect(wrapper.text()).toContain('目标对象不存在')
    expect(wrapper.text()).toContain('120ms')
  })

  it('ConsoleCommandInputBar renders quick strip below input, slash menu, auto world select and announce textarea', async () => {
    const wrapper = mount(ConsoleCommandInputBar, {
      props: {
        running: true,
        sending: false,
        targetValue: ALL_RUNNING_WORLDS_VALUE,
        targetOptions: [
          { value: ALL_RUNNING_WORLDS_VALUE, label: '全部世界 (2)' },
          { value: 'master', label: '地上' },
          { value: 'caves', label: '洞穴' },
        ],
        targetAvailable: true,
        favorites: [],
        onlinePlayers: [{
          kuId: 'KU_cave1',
          name: '小明',
          shard: 'caves',
          worldId: 'caves',
          kleiAccount: true,
          key: 'caves:KU_cave1',
        }],
        onlinePlayersLoading: false,
        worldNames: { master: '地上', caves: '洞穴' },
        activeCommandDef: null,
        draftInput: '/重生',
      },
      global: { stubs: { FaIcon: true, DstEmojiPicker: true } },
    })

    // 常驻常用快捷条位于输入栏下方
    const strip = wrapper.find('[data-testid="quick-command-strip"]')
    expect(strip.exists()).toBe(true)
    expect(strip.text()).toContain('保存当前世界')
    expect(strip.text()).toContain('切换季节')
    expect(wrapper.text()).toContain('全部世界 (2)')

    // / 筛选浮层
    expect(wrapper.find('[data-testid="slash-command-menu"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('复活指定玩家')

    // 选人自动切换目标世界
    const reviveOne = CONSOLE_COMMANDS.find(cmd => cmd.id === 'player-revive-one')!
    await wrapper.setProps({ activeCommandDef: reviveOne })
    const builderCard = wrapper.find('[data-testid="param-builder-bar"]')
    expect(builderCard.exists()).toBe(true)
    expect(builderCard.text()).toContain('目标世界：')
    expect(builderCard.text()).toContain('全部世界 (2)')
    expect(wrapper.emitted('autoSelectWorld')?.[0]).toEqual(['caves'])

    // 全服公告参数应渲染 textarea 多行输入框
    const announceCmd = CONSOLE_COMMANDS.find(cmd => cmd.id === 'admin-announce')!
    await wrapper.setProps({ activeCommandDef: announceCmd })
    expect(wrapper.find('[data-testid="param-builder-bar"] textarea').exists()).toBe(true)
  })

  it('ConsoleCommandCatalogDrawer allows copying while stopped and disables Use button', async () => {
    const wrapper = mount(ConsoleCommandCatalogDrawer, {
      props: {
        show: true,
        running: false,
        favorites: [],
      },
      global: {
        stubs: {
          FaIcon: true,
          Drawer: { template: '<div><slot /></div>' },
          DrawerContent: { template: '<div><slot /></div>' },
          NDrawer: { template: '<div><slot /></div>' },
          NDrawerContent: { template: '<div><slot /></div>' },
        },
      },
    })

    expect(wrapper.text()).toContain('保存当前世界')
    const copyBtn = wrapper.findAll('button').find(btn => btn.text().trim() === '复制')
    const useBtn = wrapper.findAll('button').find(btn => btn.text().trim() === '使用')
    expect(copyBtn).toBeDefined()
    expect(useBtn).toBeDefined()
    expect(copyBtn!.attributes('disabled')).toBeUndefined()
    expect(useBtn!.attributes('disabled')).toBeDefined()

    await copyBtn!.trigger('click')
    expect(copyMock).toHaveBeenCalledTimes(1)
  })
})
