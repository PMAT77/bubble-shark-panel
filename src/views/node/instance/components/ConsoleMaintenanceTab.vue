<script setup lang="ts">
import type { InstanceMaintenancePushLog } from '@/api/modules/instance'
import apiInstance from '@/api/modules/instance'
import DstEmojiPicker from '@/components/DstEmojiPicker.vue'
import type { DstEmojiItem } from '@/constants/dstEmoji'
import { createDstEmojiInserter } from '@/utils/dstEmojiInsert'
import { NButton, NEmpty, NInput, NSpace, NTag, useDialog } from 'naive-ui'
import { formatDateTime } from '../utils'

defineOptions({
  name: 'ConsoleMaintenanceTab',
})

const props = defineProps<{
  instanceId: string
  running: boolean
}>()

const emit = defineEmits<{
  pushed: []
}>()

const { auth: hasPermission } = useAppAuth()
const dialog = useDialog()

const message = ref('')
const messageInputRef = ref<InstanceType<typeof NInput> | null>(null)
const draftUpdatedAt = ref<string | null>(null)

const messageEmoji = createDstEmojiInserter({
  getValue: () => message.value,
  setValue: (next) => {
    message.value = next
  },
  getInputRef: () => messageInputRef.value,
  maxLength: 500,
})

function handleInsertMessageEmoji(emoji: DstEmojiItem) {
  if (!messageEmoji.insert(emoji.char)) {
    faToast.warning('公告内容已达 500 字符上限')
  }
}
const pushLogs = ref<InstanceMaintenancePushLog[]>([])
const loading = ref(false)
const saving = ref(false)
const pushing = ref(false)

async function load() {
  if (!props.instanceId) {
    return
  }
  loading.value = true
  try {
    const res = await apiInstance.getInstanceMaintenanceAnnounce(props.instanceId)
    message.value = res.data.draft.message
    draftUpdatedAt.value = res.data.draft.updatedAt
    pushLogs.value = res.data.recentPushes
  }
  catch {
    pushLogs.value = []
  }
  finally {
    loading.value = false
  }
}

function reset() {
  message.value = ''
  draftUpdatedAt.value = null
  pushLogs.value = []
}

async function saveDraft() {
  const trimmed = message.value.trim()
  if (!trimmed) {
    faToast.warning('请先输入公告内容')
    return
  }
  saving.value = true
  try {
    const res = await apiInstance.saveInstanceMaintenanceAnnounceDraft(props.instanceId, trimmed)
    message.value = res.data.draft.message
    draftUpdatedAt.value = res.data.draft.updatedAt
    pushLogs.value = res.data.recentPushes
    faToast.success('公告草稿已保存')
  }
  finally {
    saving.value = false
  }
}

function confirmPush() {
  const trimmed = message.value.trim()
  if (!trimmed) {
    faToast.warning('请先输入公告内容')
    return
  }
  dialog.info({
    title: '推送到游戏房间',
    content: '公告将在游戏内显示给在线玩家。',
    positiveText: '确认推送',
    negativeText: '取消',
    onPositiveClick: () => pushAnnounce(trimmed),
  })
}

async function pushAnnounce(trimmed: string) {
  pushing.value = true
  try {
    const res = await apiInstance.pushInstanceMaintenanceAnnounce(props.instanceId, trimmed)
    pushLogs.value = [
      res.data.pushLog,
      ...pushLogs.value.filter(item => item.id !== res.data.pushLog.id),
    ]
    if (res.data.isSuccess) {
      faToast.success('维护公告已推送到游戏房间')
      emit('pushed')
      await load()
    }
    else {
      faToast.error(res.data.errorMessage ?? '推送失败')
    }
  }
  finally {
    pushing.value = false
  }
}

function formatPushStatus(status: InstanceMaintenancePushLog['status']) {
  return status === 'success' ? '成功' : '失败'
}

function pushStatusTagType(status: InstanceMaintenancePushLog['status']) {
  return status === 'success' ? 'success' : 'error'
}

defineExpose({
  load,
  reset,
})
</script>

<template>
  <div>
    <NInput
      ref="messageInputRef"
      v-model:value="message"
      type="textarea"
      placeholder="例如：10 分钟后面板升级，游戏服保持在线，暂无法打开管理页"
      :disabled="loading || saving || pushing"
      :maxlength="500"
      show-count
      :autosize="{ minRows: 4, maxRows: 8 }"
      class="mb-3 dst-emoji-input"
    />
    <p v-if="draftUpdatedAt" class="text-xs text-muted-foreground mb-3">
      草稿上次保存：{{ formatDateTime(draftUpdatedAt) }}
    </p>
    <div class="mb-6 flex flex-wrap items-center justify-between gap-2">
      <NSpace :size="8" wrap>
        <NButton
          v-if="hasPermission('maintenance:write')"
          size="small"
          :loading="saving"
          :disabled="loading || pushing"
          @click="saveDraft"
        >
          保存草稿
        </NButton>
        <NButton
          v-if="hasPermission('maintenance:write')"
          size="small"
          type="primary"
          :loading="pushing"
          :disabled="!running || loading || saving"
          @click="confirmPush"
        >
          推送到房间
        </NButton>
      </NSpace>
      <DstEmojiPicker
        v-if="hasPermission('maintenance:write')"
        size="small"
        show-text
        placement="bottom-end"
        trigger-label="向维护公告插入饥荒表情"
        :disabled="loading || saving || pushing"
        @open="messageEmoji.captureSelection()"
        @close="messageEmoji.clearSelection()"
        @select="handleInsertMessageEmoji"
      />
    </div>
    <p class="text-xs text-muted-foreground mb-2">
      最近推送记录
    </p>
    <NEmpty
      v-if="!loading && pushLogs.length === 0"
      description="暂无推送记录"
      size="small"
    />
    <div v-else class="space-y-2 max-h-[min(48vh,520px)] overflow-y-auto">
      <div
        v-for="item in pushLogs"
        :key="item.id"
        class="rounded-md border border-border px-3 py-2 text-xs"
      >
        <div class="flex flex-wrap gap-2 items-center mb-1">
          <NTag :type="pushStatusTagType(item.status)" size="small">
            {{ formatPushStatus(item.status) }}
          </NTag>
          <span class="text-muted-foreground">{{ formatDateTime(item.pushedAt) }}</span>
          <span class="text-muted-foreground">· {{ item.operatorAccount }}</span>
        </div>
        <p class="whitespace-pre-wrap break-all dst-emoji-text">
          {{ item.message }}
        </p>
        <p v-if="item.errorMessage" class="text-rose-500 mt-1">
          {{ item.errorMessage }}
        </p>
      </div>
    </div>
  </div>
</template>
