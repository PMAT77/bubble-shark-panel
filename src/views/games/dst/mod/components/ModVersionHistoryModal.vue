<script setup lang="ts">
import type { ModVersionHistoryDto, ModVersionItemDto } from '../../../../../shared/contracts/mod-version'
import apiMod from '@/api/modules/mod'
import { NButton, NEmpty, NModal, NTag, useDialog } from 'naive-ui'
import { computed, ref, watch } from 'vue'

const props = defineProps<{
  show: boolean
  instanceId: string
  workshopId: string
  modName: string
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  rolledBack: [riskTip: string | null]
}>()

const { auth: hasPermission } = useAppAuth()
const dialog = useDialog()

const loading = ref(false)
const rollingBackId = ref<string | null>(null)
const history = ref<ModVersionHistoryDto | null>(null)

const canRollback = computed(() => hasPermission('mod:install'))

function formatTime(iso: string | null | undefined): string {
  return iso ? iso.replace('T', ' ').slice(0, 19) : '—'
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

async function loadVersions() {
  if (!props.instanceId || !props.workshopId) return
  loading.value = true
  try {
    const res = await apiMod.getModVersionHistory(props.instanceId, props.workshopId)
    history.value = res.data
  }
  finally {
    loading.value = false
  }
}

function requestRollback(item: ModVersionItemDto) {
  if (!canRollback.value || rollingBackId.value || item.isCurrent || !item.archiveAvailable) return
  dialog.warning({
    title: '一键回退模组版本',
    content: `确定将「${props.modName}」回退到版本 ${item.modVersion || item.shortDigest}（摘要 ${item.shortDigest}）吗？回退仅替换全部分片的模组文件，不动存档与配置，需重启实例后生效。注意：旧版可能与玩家客户端自动下载的工坊新版不一致。`,
    positiveText: '确认回退',
    negativeText: '取消',
    onPositiveClick: () => {
      void executeRollback(item)
    },
  })
}

async function executeRollback(item: ModVersionItemDto) {
  if (!props.instanceId || !props.workshopId || rollingBackId.value) return
  rollingBackId.value = item.id
  try {
    const res = await apiMod.rollbackModVersion(props.instanceId, props.workshopId, item.id)
    faToast.success('模组已回退，请重启实例生效')
    await loadVersions()
    emit('rolledBack', res.data.riskTip)
  }
  finally {
    rollingBackId.value = null
  }
}

watch(() => [props.show, props.instanceId, props.workshopId] as const, ([visible, instId, wsId]) => {
  if (visible && instId && wsId) {
    void loadVersions()
  }
})
</script>

<template>
  <NModal
    :show="show"
    preset="card"
    :title="`历史版本与回退 · ${modName || workshopId}`"
    class="w-[620px] max-w-[94vw]"
    @update:show="emit('update:show', $event)"
  >
    <div class="space-y-3">
      <div v-if="history" class="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>保留上限：每模组 {{ history.maxVersionsPerMod }} 版 · 当前实例总占用 {{ formatBytes(history.totalInstanceBytes) }} / {{ formatBytes(history.maxTotalBytes) }}</span>
        <span v-if="history.currentSha256" class="font-mono">当前摘要：{{ history.currentSha256.slice(0, 8) }}</span>
      </div>

      <div v-if="history" class="rounded border border-border/60 px-3 py-2 text-xs text-muted-foreground">
        {{ history.clientMismatchTip }}
      </div>

      <NEmpty
        v-if="!loading && (!history || history.versions.length === 0)"
        description="暂无历史版本留存（每次覆盖更新或成功开服后会自动留底）"
        class="py-6"
      />

      <div v-else class="space-y-2">
        <div
          v-for="item in history?.versions ?? []"
          :key="item.id"
          class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/70 p-3"
        >
          <div class="min-w-0 flex-1 space-y-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-medium text-sm">{{ item.modVersion || '未标注版本号' }}</span>
              <span class="font-mono text-xs text-muted-foreground">#{{ item.shortDigest }}</span>
              <NTag v-if="item.isCurrent" size="tiny" :bordered="false" type="info">当前版本</NTag>
              <NTag v-if="item.lastGoodBootAt" size="tiny" :bordered="false" type="success">曾成功开服</NTag>
              <NTag v-if="!item.archiveAvailable" size="tiny" :bordered="false" type="error">文件已缺失</NTag>
            </div>
            <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
              <span>留存时间：{{ formatTime(item.createdAt) }}</span>
              <span v-if="item.workshopUpdatedAt">工坊时间：{{ formatTime(item.workshopUpdatedAt) }}</span>
              <span>大小：{{ formatBytes(item.sizeBytes) }}</span>
              <span v-if="item.lastGoodBootAt">成功开服：{{ formatTime(item.lastGoodBootAt) }}</span>
            </div>
          </div>
          <NButton
            v-if="canRollback && !item.isCurrent && item.archiveAvailable"
            size="small"
            type="warning"
            secondary
            :loading="rollingBackId === item.id"
            :disabled="rollingBackId !== null && rollingBackId !== item.id"
            @click="requestRollback(item)"
          >
            回退到此版本
          </NButton>
        </div>
      </div>

      <div class="flex justify-end pt-1">
        <NButton @click="emit('update:show', false)">关闭</NButton>
      </div>
    </div>
  </NModal>
</template>
