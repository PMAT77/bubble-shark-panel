<script setup lang="ts">
import type { ModAutoUpdateConfig, ModAutoUpdatePayload, ModAutoUpdateState } from '../../../../../shared/contracts/mod-auto-update'
import apiMod from '@/api/modules/mod'
import { NButton, NInputNumber, NModal, NSpace, NSwitch, NTag } from 'naive-ui'
import { computed, ref, watch } from 'vue'

const props = defineProps<{
  show: boolean
  instanceId: string
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  updated: []
}>()

const { auth: hasPermission } = useAppAuth()
const canEdit = computed(() => hasPermission('mod:install'))

const loading = ref(false)
const saving = ref(false)
const running = ref(false)
const payload = ref<ModAutoUpdatePayload | null>(null)

const formEnabled = ref(false)
const formCheckIntervalHours = ref(6)
const formEmptyGraceSeconds = ref(60)
const formMaxWaitMinutes = ref(0)
const formAnnounceCountdownSeconds = ref(60)
const formBackupBeforeRestart = ref(true)

const state = computed<ModAutoUpdateState | null>(() => payload.value?.state ?? null)

const statusMeta = computed<{ label: string, type: 'default' | 'info' | 'warning' | 'error' | 'success' }>(() => {
  if (!payload.value?.config.enabled) return { label: '未开启', type: 'default' }
  const s = state.value?.status ?? 'idle'
  if (s === 'checking' || s === 'downloading') return { label: '检查/下载中', type: 'info' }
  if (s === 'waiting_empty' || s === 'announcing' || s === 'restarting') return { label: '准备重启生效', type: 'warning' }
  if (s === 'deferred') return { label: '等待无人暂缓中', type: 'warning' }
  if (s === 'backoff') return { label: '失败退避中', type: 'error' }
  return { label: '运行中', type: 'success' }
})

function formatTime(iso: string | null | undefined): string {
  return iso ? iso.replace('T', ' ').slice(0, 19) : '—'
}

function applyConfigToForm(config: ModAutoUpdateConfig) {
  formEnabled.value = config.enabled
  formCheckIntervalHours.value = config.checkIntervalHours
  formEmptyGraceSeconds.value = config.emptyGraceSeconds
  formMaxWaitMinutes.value = config.maxWaitMinutes
  formAnnounceCountdownSeconds.value = config.announceCountdownSeconds
  formBackupBeforeRestart.value = config.backupBeforeRestart
}

async function loadData() {
  if (!props.instanceId) return
  loading.value = true
  try {
    const res = await apiMod.getModAutoUpdate(props.instanceId)
    payload.value = res.data
    applyConfigToForm(res.data.config)
  }
  finally {
    loading.value = false
  }
}

async function handleSave() {
  if (!canEdit.value || !props.instanceId || saving.value) return
  saving.value = true
  try {
    const res = await apiMod.saveModAutoUpdate(props.instanceId, {
      enabled: formEnabled.value,
      checkIntervalHours: formCheckIntervalHours.value,
      emptyGraceSeconds: formEmptyGraceSeconds.value,
      maxWaitMinutes: formMaxWaitMinutes.value,
      announceCountdownSeconds: formAnnounceCountdownSeconds.value,
      backupBeforeRestart: formBackupBeforeRestart.value,
    })
    payload.value = res.data
    applyConfigToForm(res.data.config)
    faToast.success('模组无人自动更新设置已保存')
    emit('updated')
  }
  finally {
    saving.value = false
  }
}

async function handleRunNow() {
  if (!canEdit.value || !props.instanceId || running.value) return
  running.value = true
  try {
    const res = await apiMod.runModAutoUpdate(props.instanceId, { forceCheck: true })
    if (payload.value) {
      payload.value = { ...payload.value, state: res.data.state }
    }
    faToast.info(res.data.message)
    emit('updated')
  }
  finally {
    running.value = false
  }
}

watch(() => [props.show, props.instanceId] as const, ([visible, id]) => {
  if (visible && id) {
    void loadData()
  }
})
</script>

<template>
  <NModal
    :show="show"
    preset="card"
    title="模组无人自动更新"
    class="w-[540px] max-w-[94vw]"
    :mask-closable="false"
    @update:show="emit('update:show', $event)"
  >
    <div class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <span class="text-sm font-medium">启用自动更新</span>
          <NTag size="small" :bordered="false" :type="statusMeta.type">
            {{ statusMeta.label }}
          </NTag>
        </div>
        <NSwitch v-model:value="formEnabled" :disabled="!canEdit || loading" />
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <div class="mb-1 text-xs text-muted-foreground">检查间隔（小时，1-24）</div>
          <NInputNumber v-model:value="formCheckIntervalHours" :min="1" :max="24" :disabled="!canEdit" class="w-full" />
        </div>
        <div>
          <div class="mb-1 text-xs text-muted-foreground">无人确认宽限（秒，15-600）</div>
          <NInputNumber v-model:value="formEmptyGraceSeconds" :min="15" :max="600" :disabled="!canEdit" class="w-full" />
        </div>
        <div>
          <div class="mb-1 text-xs text-muted-foreground">有人最长等待（分钟，0=一直等无人）</div>
          <NInputNumber v-model:value="formMaxWaitMinutes" :min="0" :max="1440" :disabled="!canEdit" class="w-full" />
        </div>
        <div>
          <div class="mb-1 text-xs text-muted-foreground">重启前公告倒计时（秒，0=不广播）</div>
          <NInputNumber v-model:value="formAnnounceCountdownSeconds" :min="0" :max="300" :disabled="!canEdit" class="w-full" />
        </div>
      </div>

      <div class="flex items-center justify-between">
        <span class="text-sm">重启生效前自动热备份存档</span>
        <NSwitch v-model:value="formBackupBeforeRestart" :disabled="!canEdit" />
      </div>

      <div v-if="state" class="rounded border border-border/60 p-3 space-y-1.5 text-xs">
        <div class="flex flex-wrap justify-between gap-2 text-muted-foreground">
          <span>上次检查：{{ formatTime(state.lastCheckAt) }}</span>
          <span>上次执行：{{ formatTime(state.lastRunAt) }}</span>
        </div>
        <div v-if="state.lastMessage" class="break-words">{{ state.lastMessage }}</div>
        <div v-if="state.deferReason" class="text-amber-600 dark:text-amber-400">
          暂缓原因：{{ state.deferReason }}
        </div>
        <div v-if="state.pendingRestartWorkshopIds.length > 0" class="text-muted-foreground">
          待重启生效模组：{{ state.pendingRestartWorkshopIds.join(', ') }}
        </div>
        <div v-if="state.skippedPinnedWorkshopIds.length > 0" class="text-muted-foreground">
          已跳过钉版模组：{{ state.skippedPinnedWorkshopIds.join(', ') }}
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
        <NButton
          v-if="canEdit"
          size="small"
          secondary
          :loading="running"
          @click="handleRunNow"
        >
          立即检查并尝试更新
        </NButton>
        <NSpace :size="8">
          <NButton @click="emit('update:show', false)">关闭</NButton>
          <NButton v-if="canEdit" type="primary" :loading="saving" @click="handleSave">
            保存设置
          </NButton>
        </NSpace>
      </div>
    </div>
  </NModal>
</template>
