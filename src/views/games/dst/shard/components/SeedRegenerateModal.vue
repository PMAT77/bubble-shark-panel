<script setup lang="ts">
import type { ShardId } from '@/api/modules/shard'
import { NButton, NCheckbox, NInput, NModal, NSpace } from 'naive-ui'

defineOptions({
  name: 'SeedRegenerateModal',
})

const props = defineProps<{
  show: boolean
  shard: ShardId | null
  seed: string | null
  instanceName: string
  backupBefore: boolean
  confirmName: string
  busy: boolean
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  'update:backupBefore': [value: boolean]
  'update:confirmName': [value: string]
  confirm: []
}>()

const canConfirm = computed(() =>
  !props.busy
  && Boolean(props.instanceName.trim())
  && props.confirmName.trim() === props.instanceName.trim(),
)
</script>

<template>
  <NModal
    :show="show"
    preset="card"
    :title="shard === 'master' ? '重新生成地上' : '重新生成洞穴'"
    class="max-w-lg"
    :mask-closable="false"
    @update:show="emit('update:show', $event)"
  >
    <div class="space-y-3 text-sm mb-4">
      <p>{{ seed ? `种子：${seed}` : '使用随机种子' }}。其他设置使用已保存的配置，未保存修改不会提交。</p>
      <p>所选世界的建筑、物品、玩家进度和旧存档点会被清除。另一个世界也可能重新加载或调整存档进度，玩家可能断线。</p>
      <p class="text-muted-foreground">
        相同种子不能恢复游戏进度；地图还受预设、Mod 和游戏版本影响。
      </p>
      <NCheckbox
        :checked="backupBefore"
        @update:checked="emit('update:backupBefore', $event)"
      >
        先备份整个房间，备份失败时暂停
      </NCheckbox>
    </div>
    <label for="seed-confirm-name" class="block text-sm mb-2">输入实例名称「{{ instanceName }}」确认</label>
    <NInput
      :value="confirmName"
      :input-props="{ id: 'seed-confirm-name' }"
      placeholder="实例名称"
      @update:value="emit('update:confirmName', $event)"
    />
    <NSpace justify="end" class="mt-4">
      <NButton @click="emit('update:show', false)">
        取消
      </NButton>
      <NButton type="error" :disabled="!canConfirm" @click="emit('confirm')">
        确认重新生成
      </NButton>
    </NSpace>
  </NModal>
</template>
