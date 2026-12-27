<script setup lang="ts">
import type { InstanceConnectInfo } from '@/api/modules/instance'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import { routeToOpsBackups } from '@/navigation/game-routes'
import { NButton, NModal, NSpace, NTag, NTooltip } from 'naive-ui'
import { computed, ref, watch } from 'vue'
import AiBrandIcon from '@/components/ai/AiBrandIcon.vue'
import ConsoleConnectCard from './ConsoleConnectCard.vue'

defineOptions({
  name: 'ConsoleTopBar',
})

type ConnectCopyMode = 'public' | 'local' | 'lan'

const props = defineProps<{
  instanceId: string
  running: boolean
  isDesktopEmbedded: boolean
  statusLabel: string
  statusTone: 'success' | 'warning' | 'error' | 'default'
  readinessLabel?: string | null
  connectInfo: InstanceConnectInfo | null
  connectInfoLoading: boolean
  quickSaving: boolean
}>()

const emit = defineEmits<{
  quickSave: []
  aiDiagnose: []
  goBack: []
}>()

const router = useRouter()
const { auth: hasPermission } = useAppAuth()

const canCommand = computed(() => hasPermission('console:command'))
const canSnapshots = computed(() =>
  hasPermission('world:read') || hasPermission('world:rollback') || hasPermission('world:reset'),
)
const canAiDiagnose = computed(() => hasPermission('ai:diagnose'))

const connectDetailVisible = ref(false)
const connectMode = ref<ConnectCopyMode>('public')
let modeApplied = false

watch(() => props.connectInfo, (info) => {
  if (!info) {
    modeApplied = false
    return
  }
  if (!modeApplied) {
    modeApplied = true
    connectMode.value = info.preferredMode
  }
}, { immediate: true })

const connectLabel = computed(() =>
  connectMode.value === 'local' ? '本机' : connectMode.value === 'lan' ? '局域网' : '公网',
)

const activeConnectCommand = computed(() => {
  const info = props.connectInfo
  if (!info) return ''
  if (connectMode.value === 'local') return info.localCommand
  if (connectMode.value === 'lan') return info.lanCommand ?? ''
  return info.command
})

function cycleConnectMode() {
  const order: ConnectCopyMode[] = ['public', 'local', 'lan']
  const idx = order.indexOf(connectMode.value)
  connectMode.value = order[(idx + 1) % order.length]!
}

async function copyConnectCommand() {
  const cmd = activeConnectCommand.value.trim()
  if (!cmd) {
    faToast.warning('暂无可用直连命令')
    return
  }
  const ok = await copyTextToClipboard(cmd)
  if (!ok) {
    faToast.error('复制失败，请点「详情」手动复制')
    return
  }
  faToast.success(`${connectLabel.value}直连命令已复制`)
}

function goSnapshots() {
  if (!props.instanceId) return
  void router.push(routeToOpsBackups(props.instanceId, 'snapshots'))
}
</script>

<template>
  <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card/60 px-3 py-2">
    <div class="flex min-w-0 flex-wrap items-center gap-2">
      <NTag :type="statusTone" size="small" :bordered="false">
        {{ statusLabel }}
      </NTag>
      <span v-if="readinessLabel" class="text-xs text-muted-foreground">
        {{ readinessLabel }}
      </span>
      <template v-if="!isDesktopEmbedded && connectInfo">
        <span class="hidden sm:inline text-border">|</span>
        <div class="flex min-w-0 items-center gap-1 rounded-md border border-border bg-background/60 px-2 py-0.5 text-xs">
          <span class="shrink-0 text-muted-foreground">{{ connectLabel }}</span>
          <code class="max-w-[200px] truncate font-mono text-[11px] sm:max-w-[260px]">
            {{ activeConnectCommand || '暂无地址' }}
          </code>
          <NTooltip>
            <template #trigger>
              <NButton
                quaternary
                circle
                size="tiny"
                aria-label="复制直连命令"
                :disabled="!activeConnectCommand"
                @click="copyConnectCommand"
              >
                <FaIcon name="i-lucide:copy" class="size-3.5" />
              </NButton>
            </template>
            复制直连命令
          </NTooltip>
          <NTooltip>
            <template #trigger>
              <NButton
                quaternary
                circle
                size="tiny"
                aria-label="切换直连模式"
                @click="cycleConnectMode"
              >
                <FaIcon name="i-ri:arrow-left-right-line" class="size-3.5" />
              </NButton>
            </template>
            切换公网 / 本机 / 局域网
          </NTooltip>
          <NButton
            text
            size="tiny"
            type="primary"
            @click="connectDetailVisible = true"
          >
            详情
          </NButton>
        </div>
      </template>
    </div>

    <NSpace :size="6" align="center" wrap>
      <NButton
        v-if="canCommand"
        size="small"
        secondary
        :loading="quickSaving"
        :disabled="!running || quickSaving"
        @click="emit('quickSave')"
      >
        <template #icon>
          <FaIcon name="i-lucide:save" class="size-3.5" />
        </template>
        保存存档
      </NButton>
      <NButton
        v-if="canSnapshots"
        size="small"
        quaternary
        @click="goSnapshots"
      >
        <template #icon>
          <FaIcon name="i-lucide:history" class="size-3.5" />
        </template>
        存档回档
      </NButton>
      <NButton
        v-if="canAiDiagnose"
        size="small"
        secondary
        type="warning"
        @click="emit('aiDiagnose')"
      >
        <template #icon>
          <AiBrandIcon class="size-4" />
        </template>
        AI 诊断
      </NButton>
      <NButton
        v-if="!isDesktopEmbedded"
        size="small"
        @click="emit('goBack')"
      >
        返回列表
      </NButton>
    </NSpace>

    <NModal
      v-model:show="connectDetailVisible"
      preset="card"
      title="连接与加入详情"
      class="w-[calc(100%_-_32px)] max-w-xl"
    >
      <ConsoleConnectCard :connect-info="connectInfo" :loading="connectInfoLoading" />
    </NModal>
  </div>
</template>
