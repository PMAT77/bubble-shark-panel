import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorldRegistryDto } from '../../../../../../shared/contracts/world'
import type { WorldPortalList } from '../../../../../../shared/contracts/world-management'
import WorldStripHeader from './WorldStripHeader.vue'

vi.mock('naive-ui', async () => {
  const actual = await vi.importActual<typeof import('naive-ui')>('naive-ui')
  return {
    ...actual,
    useDialog: () => ({ warning: vi.fn() }),
    useMessage: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
  }
})

const registry: WorldRegistryDto = {
  instanceId: 'inst-1',
  source: 'manifest',
  worlds: [
    {
      id: 'master',
      directory: 'Master',
      displayName: 'Master',
      kind: 'surface',
      role: 'master',
      enabled: true,
      configured: true,
      gameShardId: '1',
      worldgenPreset: 'SURVIVAL_TOGETHER',
      issues: [],
    },
    {
      id: 'surface-2',
      directory: 'Surface2',
      displayName: '地上2',
      kind: 'surface',
      role: 'secondary',
      enabled: true,
      configured: true,
      gameShardId: '2',
      worldgenPreset: 'SURVIVAL_TOGETHER',
      issues: [],
    },
  ],
  unmanaged: [],
}

const portalList: WorldPortalList = {
  worlds: [
    {
      worldId: 'master',
      displayName: 'Master',
      live: true,
      message: null,
      snapshot: {
        gameId: '1',
        session: 's1',
        portals: [
          { id: '1', prefab: 'cave_entrance_open', destination: '2', receives: '1', automatic: false, available: true, active: true },
          { id: '2', prefab: 'cave_entrance', destination: null, receives: null, automatic: false, available: false, active: false },
        ],
      },
    },
    {
      worldId: 'surface-2',
      displayName: '地上2',
      live: true,
      message: null,
      snapshot: {
        gameId: '2',
        session: 's2',
        portals: [
          { id: '1', prefab: 'cave_entrance_open', destination: '1', receives: '1', automatic: false, available: true, active: true },
        ],
      },
    },
  ],
}

describe('WorldStripHeader', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('展示世界切换卡片与入口配对计数，点击卡片触发 select 事件', async () => {
    useAppAccountStore().permissions = ['world:read', 'world:write', 'instance:lifecycle']
    const wrapper = mount(WorldStripHeader, {
      props: {
        registry,
        status: 'running',
        dirty: false,
        dirtyWorlds: new Set(['surface-2']),
        selectedWorldId: 'master',
        selectable: true,
        portalList,
      },
      global: { stubs: { FaIcon: true } },
    })

    expect(wrapper.text()).toContain('主世界')
    expect(wrapper.text()).toContain('地上2')
    expect(wrapper.text()).toContain('入口 1/2')
    expect(wrapper.text()).toContain('入口 1/1')

    const tabs = wrapper.findAll('[role="tab"]')
    expect(tabs).toHaveLength(2)
    await tabs[1]!.trigger('click')
    expect(wrapper.emitted('select')?.[0]).toEqual(['surface-2'])
  })

  it('无 world:write 与 instance:lifecycle 权限时隐藏写操作按钮', () => {
    useAppAccountStore().permissions = ['world:read']
    const wrapper = mount(WorldStripHeader, {
      props: {
        registry,
        status: 'stopped',
        dirty: false,
        selectedWorldId: 'master',
        selectable: true,
      },
      global: { stubs: { FaIcon: true } },
    })

    expect(wrapper.text()).not.toContain('新增世界')
    expect(wrapper.text()).not.toContain('停用')
    expect(wrapper.text()).not.toContain('启动实例')
  })
})
