import { ref, watch } from 'vue'
import type { Ref } from 'vue'
import type { MessageApiInjection } from 'naive-ui/es/message/src/MessageProvider'
import type { ShardId, ShardListDto } from '@/api/modules/shard'
import type { WorldDraft } from '../worldDraft'
import apiShard from '@/api/modules/shard'
import { useWorldMaintenance } from '@/composables/useWorldMaintenance'

interface UseShardSeedActionsOptions {
  instanceId: Ref<string>
  shardList: Ref<ShardListDto | null>
  instanceRunning: Ref<boolean>
  isSaving: Ref<boolean>
  savedDrafts: Ref<Partial<Record<ShardId, WorldDraft>>>
  getSeedRef: (shard: ShardId) => Ref<string>
  canMaintain: () => boolean
  message: MessageApiInjection
}

interface ReadCurrentWorldSeedOptions {
  /** 自动补读时静默，不弹成功/失败提示。 */
  silent?: boolean
}

export function useShardSeedActions(options: UseShardSeedActionsOptions) {
  /** 用户主动清空也算编辑，后续读取不能再把当前种子填回来。 */
  const editedSeedShards = new Set<ShardId>()
  /** 本次进入页面已经自动尝试过读取的分片：避免反复打扰游戏进程 */
  const autoProbedShards = new Set<ShardId>()

  const readingShards = ref<ShardId[]>([])
  const seedModalVisible = ref(false)
  const seedConfirmName = ref('')
  const selectedSeed = ref<{ shard: ShardId, seed: string | null } | null>(null)

  const {
    operation: maintenanceOperation,
    activeKey: maintenanceKey,
    busy: maintenanceBusy,
    submitting: maintenanceSubmitting,
    backupBefore,
    submit: submitMaintenance,
    continueWithoutBackup,
    recheck,
  } = useWorldMaintenance(options.instanceId, options.canMaintain)

  const seedResetLoading = (shard: ShardId) =>
    maintenanceKey.value === `seed-${shard}`
    && (maintenanceSubmitting.value || maintenanceOperation.value?.state === 'running')

  function clearSeedTracking() {
    editedSeedShards.clear()
    autoProbedShards.clear()
  }

  function updateWorldSeedDraft(shard: ShardId, value: string) {
    editedSeedShards.add(shard)
    options.getSeedRef(shard).value = value
  }

  /** 自动回写真实种子不产生未保存修改，也不覆盖用户新种子或留空选择。 */
  function adoptCurrentWorldSeed(shard: ShardId, seed: string) {
    if (editedSeedShards.has(shard)) {
      return
    }
    options.getSeedRef(shard).value = seed
    if (options.savedDrafts.value[shard]) {
      options.savedDrafts.value[shard]!.seed = seed
    }
  }

  /**
   * 读取当前世界的真实种子。
   * 成功后只更新当前种子与未编辑的输入，不重载整页配置。
   */
  async function readCurrentWorldSeed(
    shard: ShardId,
    { silent = false }: ReadCurrentWorldSeedOptions = {},
  ) {
    if (readingShards.value.includes(shard) || !options.instanceRunning.value) {
      return
    }
    readingShards.value = [...readingShards.value, shard]
    const requestedInstanceId = options.instanceId.value
    try {
      const response = await apiShard.readWorldSeed({ instanceId: requestedInstanceId, shard })
      if (requestedInstanceId !== options.instanceId.value) {
        return
      }
      const probe = response.data
      if (probe.available && probe.seed) {
        const target = options.shardList.value?.shards.find(item => item.id === shard)
        if (target) {
          target.currentWorldSeed = probe.seed
        }
        adoptCurrentWorldSeed(shard, probe.seed)
        if (!silent) {
          options.message.success(`当前世界种子：${probe.seed}`)
        }
      }
      else if (!silent) {
        options.message.warning(probe.message ?? '暂时没读到当前世界的种子')
      }
    }
    catch (error: unknown) {
      if (!silent) {
        options.message.error(error instanceof Error ? error.message : '读取当前世界种子失败')
      }
    }
    finally {
      readingShards.value = readingShards.value.filter(item => item !== shard)
    }
  }

  /** 实例运行中又还没有种子记录时，进页面就静默补读一次（串行）。 */
  async function autoProbeMissingSeeds() {
    if (!options.instanceRunning.value) {
      return
    }
    for (const shard of options.shardList.value?.shards ?? []) {
      if (shard.currentWorldSeed || autoProbedShards.has(shard.id)) {
        continue
      }
      autoProbedShards.add(shard.id)
      await readCurrentWorldSeed(shard.id, { silent: true })
    }
  }

  async function confirmResetWorldWithSeed(shard: ShardId) {
    if (maintenanceBusy.value || options.isSaving.value) {
      return
    }
    const requestedInstanceId = options.instanceId.value
    const target = options.shardList.value?.shards.find(item => item.id === shard)
    // 未编辑的已生成世界必须沿用真实种子，不能把未读到误当成随机重置。
    if (target?.worldGenerated && !target.currentWorldSeed && !editedSeedShards.has(shard)) {
      if (options.instanceRunning.value) {
        await readCurrentWorldSeed(shard)
      }
      if (requestedInstanceId !== options.instanceId.value) {
        return
      }
      if (!target.currentWorldSeed && !editedSeedShards.has(shard)) {
        options.message.warning('尚未读到当前世界种子，请先运行实例读取，或手动填写种子后重置。')
        return
      }
    }
    if (maintenanceBusy.value || options.isSaving.value) {
      return
    }
    const seed = options.getSeedRef(shard).value.trim()
    selectedSeed.value = { shard, seed: seed || null }
    seedConfirmName.value = ''
    seedModalVisible.value = true
  }

  async function resetWorldWithSeed() {
    if (
      !selectedSeed.value
      || maintenanceBusy.value
      || seedConfirmName.value.trim() !== options.shardList.value?.instanceName.trim()
    ) {
      return
    }
    const selected = { ...selectedSeed.value }
    seedModalVisible.value = false
    await submitMaintenance(
      {
        action: 'regenerate',
        confirmName: seedConfirmName.value.trim(),
        shard: selected.shard,
        worldSeed: selected.seed,
      },
      `seed-${selected.shard}`,
    )
  }

  // 只刷新真实状态和已保存种子；不会用回读值覆盖输入框或其他尚未保存的草稿。
  watch(() => maintenanceOperation.value?.state, async (state, previous) => {
    if (!state || !previous || state === previous || !['completed', 'failed', 'unknown', 'cancelled'].includes(state)) {
      return
    }
    const operation = maintenanceOperation.value
    const requestedInstanceId = options.instanceId.value
    try {
      const latest = (await apiShard.getShardList(requestedInstanceId)).data
      if (requestedInstanceId !== options.instanceId.value || operation?.id !== maintenanceOperation.value?.id) {
        return
      }
      options.shardList.value = latest
      if (state === 'completed' && operation?.action === 'regenerate') {
        for (const shard of operation.shards) {
          editedSeedShards.delete(shard)
        }
      }
      for (const shard of latest.shards) {
        if (shard.currentWorldSeed) {
          adoptCurrentWorldSeed(shard.id, shard.currentWorldSeed)
        }
      }
      for (const shard of latest.shards) {
        const saved = options.savedDrafts.value[shard.id]
        if (saved) {
          saved.seed = shard.currentWorldSeed ?? shard.worldSeed ?? ''
        }
      }
    }
    catch {
      /* 查询失败保留已有草稿和读数 */
    }
  })

  return {
    readingShards,
    seedModalVisible,
    seedConfirmName,
    selectedSeed,
    maintenanceOperation,
    maintenanceBusy,
    maintenanceSubmitting,
    backupBefore,
    seedResetLoading,
    clearSeedTracking,
    updateWorldSeedDraft,
    readCurrentWorldSeed,
    autoProbeMissingSeeds,
    confirmResetWorldWithSeed,
    resetWorldWithSeed,
    continueWithoutBackup,
    recheck,
  }
}
