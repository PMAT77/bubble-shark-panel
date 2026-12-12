import { ref } from 'vue'
import type { Ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MessageApiInjection } from 'naive-ui/es/message/src/MessageProvider'
import type { ShardId, ShardListDto } from '@/api/modules/shard'
import { useShardSeedActions } from './useShardSeedActions'

const { readWorldSeedMock } = vi.hoisted(() => ({
  readWorldSeedMock: vi.fn(),
}))

vi.mock('@/api/modules/shard', () => ({
  default: {
    readWorldSeed: readWorldSeedMock,
  },
}))

vi.mock('@/composables/useWorldMaintenance', async () => {
  const { ref: createRef } = await import('vue')
  return {
    useWorldMaintenance: () => ({
      operation: createRef(null),
      activeKey: createRef(null),
      busy: createRef(false),
      submitting: createRef(false),
      backupBefore: createRef(true),
      submit: vi.fn(),
      continueWithoutBackup: vi.fn(),
      recheck: vi.fn(),
    }),
  }
})

function createActions() {
  const seeds: Record<ShardId, Ref<string>> = {
    master: ref(''),
    caves: ref(''),
  }
  const shardList = ref<ShardListDto>({
    instanceName: '测试实例',
    shards: [
      { id: 'master', worldGenerated: true, currentWorldSeed: null },
      { id: 'caves', worldGenerated: true, currentWorldSeed: null },
    ],
  } as unknown as ShardListDto)
  const message = {
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  }

  const actions = useShardSeedActions({
    instanceId: ref('inst-1'),
    shardList,
    instanceRunning: ref(true),
    isSaving: ref(false),
    savedDrafts: ref({}),
    getSeedRef: shard => seeds[shard],
    canMaintain: () => true,
    message: message as unknown as MessageApiInjection,
  })

  return { actions, shardList, seeds, message }
}

describe('useShardSeedActions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('自动补读两个分片时静默回填种子', async () => {
    readWorldSeedMock.mockResolvedValue({
      data: { available: true, seed: '123456' },
    })
    const { actions, shardList, seeds, message } = createActions()

    await actions.autoProbeMissingSeeds()

    expect(readWorldSeedMock).toHaveBeenCalledTimes(2)
    expect(seeds.master.value).toBe('123456')
    expect(seeds.caves.value).toBe('123456')
    expect(shardList.value.shards.map(shard => shard.currentWorldSeed)).toEqual(['123456', '123456'])
    expect(message.success).not.toHaveBeenCalled()
    expect(message.warning).not.toHaveBeenCalled()
    expect(message.error).not.toHaveBeenCalled()
  })

  it('手动读取当前种子仍然提示', async () => {
    readWorldSeedMock.mockResolvedValue({
      data: { available: true, seed: '123456' },
    })
    const { actions, message } = createActions()

    await actions.readCurrentWorldSeed('master')

    expect(message.success).toHaveBeenCalledWith('当前世界种子：123456')
  })

  it('自动补读失败时静默', async () => {
    readWorldSeedMock.mockResolvedValue({
      data: { available: false, message: '实例未运行' },
    })
    const { actions, message } = createActions()

    await actions.autoProbeMissingSeeds()

    expect(message.success).not.toHaveBeenCalled()
    expect(message.warning).not.toHaveBeenCalled()
    expect(message.error).not.toHaveBeenCalled()
  })
})
