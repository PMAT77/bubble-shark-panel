<script setup lang="ts">
import type { CrashRecoveryConfig, CrashRecoveryPayload, CrashRecoveryState } from '../../../../shared/contracts/crash-recovery'
import apiInstance from '@/api/modules/instance'
import { NButton, NCard, NInputNumber, NModal, NSpace, NSwitch, NTag } from 'naive-ui'
import { computed, onMounted, ref, watch } from 'vue'

const props = defineProps<{
  instanceId: string
}>()

const { auth: hasPermission } = useAppAuth()
const canEdit = computed(() => hasPermission('instance:lifecycle'))

const loading = ref(false)
const saving = ref(false)
const configModalVisible = ref(false)
const payload = ref<CrashRecoveryPayload | null>(null)

const formEnabled = ref(false)
const formMaxAttempts = ref(3)
const formBackoff1 = ref(15)
const formBackoff2 = ref(60)
const formBackoff3 = ref(180)
const formStableResetMinutes = ref(10)

const config = computed<CrashRecoveryConfig | null>(() => payload.value?.config ?? null)
const state = computed<CrashRecoveryState | null>(() => payload.value?.state ?? null)

const statusTag = computed<{ label: string, type: 'default' | 'info' | 'warning' | 'error' | 'success' }>(() => {
  if (!config.value?.enabled) return { label: '未开启', type: 'default' }
  const current = state.value?.status ?? 'idle'
  if (current === 'scheduled') return { label: '待自动拉起', type: 'warning' }
  if (current === 'recovering') return { label: '恢复中', type: 'info' }
  if (current === 'exhausted') return { label: '已达上限停手', type: 'error' }
  return { label: '保护已开启', type: 'success' }
})

function formatTime(iso: string | null | undefined): string {
  return iso ? iso.replace('T', ' ').slice(0, 19) : '—'
}

function outcomeTagType(outcome: string): 'default' | 'info' | 'warning' | 'error' | 'success' {
  if (outcome === 'recovered') return 'success'
  if (outcome === 'scheduled') return 'warning'
  if (outcome === 'failed' || outcome === 'exhausted') return 'error'
  return 'default'
}

function outcomeLabel(outcome: string): string {
  if (outcome === 'recovered') return '已恢复'
  if (outcome === 'scheduled') return '计划拉起'
  if (outcome === 'failed') return '拉起失败'
  if (outcome === 'exhausted') return '达到上限'
  return '已跳过'
}

async function loadRecovery() {
  if (!props.instanceId) return
  loading.value = true
  try {
    const res = await apiInstance.getInstanceCrashRecovery(props.instanceId)
    payload.value = res.data
  }
  catch {
    // 全局拦截器处理错误提示
  }
  finally {
    loading.value = false
  }
}

function openConfigModal() {
  const c = config.value
  formEnabled.value = c?.enabled ?? false
  formMaxAttempts.value = c?.maxAttempts ?? 3
  formBackoff1.value = c?.backoffSeconds?.[0] ?? 15
  formBackoff2.value = c?.backoffSeconds?.[1] ?? 60
  formBackoff3.value = c?.backoffSeconds?.[2] ?? 180
  formStableResetMinutes.value = c?.stableResetMinutes ?? 10
  configModalVisible.value = true
}

async function toggleEnabled(nextEnabled: boolean) {
  if (!canEdit.value || saving.value) return
  saving.value = true
  try {
    const res = await apiInstance.saveInstanceCrashRecovery(props.instanceId, { enabled: nextEnabled })
    payload.value = res.data
    faToast.success(nextEnabled ? '已开启崩溃自动恢复' : '已关闭崩溃自动恢复')
  }
  finally {
    saving.value = false
  }
}

async function submitConfig() {
  if (!canEdit.value || saving.value) return
  saving.value = true
  try {
    const res = await apiInstance.saveInstanceCrashRecovery(props.instanceId, {
      enabled: formEnabled.value,
      maxAttempts: formMaxAttempts.value,
      backoffSeconds: [formBackoff1.value, formBackoff2.value, formBackoff3.value],
      stableResetMinutes: formStableResetMinutes.value,
    })
    payload.value = res.data
    configModalVisible.value = false
    faToast.success('崩溃自动恢复设置已保存')
  }
  finally {
    saving.value = false
  }
}

watch(() => props.instanceId, () => {
  void loadRecovery()
})

onMounted(() => {
  void loadRecovery()
})
</script>

<template>
  <NCard size="small" :loading="loading && !payload">
    <template #header>
      <div class="flex flex-wrap items-center gap-2">
        <span class="font-medium">崩溃自动恢复</span>
        <NTag size="small" :bordered="false" :type="statusTag.type">
          {{ statusTag.label }}
        </NTag>
      </div>
    </template>
    <template #header-extra>
      <NSpace :size="8" align="center" :wrap="false">
        <NSwitch
          v-if="canEdit && config"
          size="small"
          :value="config.enabled"
          :loading="saving"
          @update:value="toggleEnabled"
        />
        <NButton v-if="canEdit" size="small" secondary @click="openConfigModal">
          策略设置
        </NButton>
      </NSpace>
    </template>

    <div v-if="config && state" class="space-y-3 text-sm">
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div>
          <div class="text-xs text-muted-foreground">退避与上限</div>
          <div class="mt-0.5 font-medium">
            最多 {{ config.maxAttempts }} 次（{{ config.backoffSeconds.join('s / ') }}s）
          </div>
        </div>
        <div>
          <div class="text-xs text-muted-foreground">当前轮次重试</div>
          <div class="mt-0.5 font-medium">
            {{ state.attemptCount }} / {{ config.maxAttempts }}
          </div>
        </div>
        <div>
          <div class="text-xs text-muted-foreground">最近异常</div>
          <div class="mt-0.5 font-medium">
            {{ formatTime(state.lastCrashAt) }}
          </div>
        </div>
        <div>
          <div class="text-xs text-muted-foreground">最近恢复</div>
          <div class="mt-0.5 font-medium">
            {{ formatTime(state.lastRecoveryAt) }}
          </div>
        </div>
      </div>

      <div v-if="state.lastMessage" class="rounded border border-border/60 px-3 py-2 text-xs">
        {{ state.lastMessage }}
        <span v-if="state.nextRetryAt" class="ml-2 text-muted-foreground">
          下次尝试：{{ formatTime(state.nextRetryAt) }}
        </span>
      </div>

      <div v-if="state.history.length > 0" class="space-y-1.5">
        <div class="text-xs text-muted-foreground">最近恢复记录</div>
        <div
          v-for="(item, index) in state.history.slice(0, 5)"
          :key="`${item.at}-${index}`"
          class="flex flex-wrap items-center gap-2 text-xs"
        >
          <NTag size="small" :bordered="false" :type="outcomeTagType(item.outcome)">
            {{ outcomeLabel(item.outcome) }}
          </NTag>
          <span class="font-mono text-muted-foreground">{{ formatTime(item.at) }}</span>
          <span class="min-w-0 flex-1 break-words">{{ item.message }}</span>
        </div>
      </div>
    </div>

    <NModal
      v-model:show="configModalVisible"
      preset="card"
      title="崩溃自动恢复策略"
      class="w-[460px] max-w-[92vw]"
      :mask-closable="false"
    >
      <div class="space-y-4">
        <div class="flex items-center justify-between">
          <span class="text-sm font-medium">启用自动恢复</span>
          <NSwitch v-model:value="formEnabled" />
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <div class="mb-1 text-xs text-muted-foreground">最大尝试次数（1-10）</div>
            <NInputNumber v-model:value="formMaxAttempts" :min="1" :max="10" class="w-full" />
          </div>
          <div>
            <div class="mb-1 text-xs text-muted-foreground">稳定清零时长（分钟）</div>
            <NInputNumber v-model:value="formStableResetMinutes" :min="1" :max="1440" class="w-full" />
          </div>
        </div>
        <div>
          <div class="mb-1 text-xs text-muted-foreground">退避等待间隔（秒：第 1 / 2 / 3 次）</div>
          <div class="grid grid-cols-3 gap-2">
            <NInputNumber v-model:value="formBackoff1" :min="5" :max="3600" />
            <NInputNumber v-model:value="formBackoff2" :min="5" :max="3600" />
            <NInputNumber v-model:value="formBackoff3" :min="5" :max="3600" />
          </div>
        </div>
        <div class="text-xs text-muted-foreground">
          仅在分片意外退出时精准拉起对应分片；手动停服、维护更新、探测不明及 OOM 内存保护停机均不会抢开。
        </div>
        <div class="flex justify-end gap-2">
          <NButton @click="configModalVisible = false">取消</NButton>
          <NButton type="primary" :loading="saving" @click="submitConfig">保存</NButton>
        </div>
      </div>
    </NModal>
  </NCard>
</template>
