<script setup lang="ts">
import type { DataTableRowKey, DropdownOption } from 'naive-ui'
import type { InstanceItem, InstanceRuntimeMetrics } from '@/api/modules/instance'
import { statusBadgeClass } from '@/constants/statusDictionary'
import { NButton, NCheckbox, NDropdown, NTag } from 'naive-ui'
import {
  computeUptimeSecondsFromStartedAt,
  formatMemoryMb,
  formatUptime,
  getInstanceListStatus,
  isInstanceInstallingStatus,
} from '../instanceDisplay'
import { formatDateTime } from '../utils'
import { formatCpuPercent, installProgressHint } from './instanceTableColumns'

defineOptions({
  name: 'InstanceMobileCardList',
})

const props = defineProps<{
  instances: InstanceItem[]
  loading: boolean
  checkedInstanceIds: DataTableRowKey[]
  uptimeNowMs: number
  installRowProps: (row: InstanceItem) => Record<string, unknown>
  getNodeName: (nodeId: string) => string
  getMetricsForInstance: (id: string) => InstanceRuntimeMetrics | null | undefined
  mobileActionOptions: (row: InstanceItem) => DropdownOption[]
  hasMobileActionLoading: (row: InstanceItem) => boolean
}>()

const emit = defineEmits<{
  openCreate: []
  toggleSelection: [id: string, checked: boolean]
  openDetail: [id: string]
  openConsole: [id: string]
  selectAction: [row: InstanceItem, key: string]
}>()

const rows = computed(() =>
  props.instances.map(instance => ({ instance, state: getInstanceListStatus(instance) })),
)
</script>

<template>
  <div class="min-h-80 space-y-3" :aria-busy="loading">
    <div v-if="!loading && instances.length === 0" class="py-10 px-4 mx-auto max-w-md text-center space-y-3">
      <p class="text-base font-medium">
        三步开启你的饥荒服务器
      </p>
      <ol class="list-decimal list-inside space-y-1 text-sm text-muted-foreground text-left">
        <li>创建实例 —— 选择游戏，自动完成安装</li>
        <li>配置房间与世界 —— 服务器名、密码、地图</li>
        <li>启动实例 —— 把服务器名告诉朋友即可加入</li>
      </ol>
      <AppAuth value="instance:create">
        <NButton type="primary" @click="emit('openCreate')">
          创建第一个实例
        </NButton>
      </AppAuth>
    </div>
    <article
      v-for="{ instance, state } in rows"
      :key="instance.id"
      class="rounded-lg border border-border bg-card p-4 space-y-3"
      v-bind="installRowProps(instance)"
      :class="{ 'task-progress-card': Boolean(installRowProps(instance).class) }"
    >
      <div class="flex items-start justify-between gap-3">
        <AppAuth value="instance:update">
          <NCheckbox
            :checked="checkedInstanceIds.includes(instance.id)"
            :aria-label="`选择实例 ${instance.name}`"
            @update:checked="checked => emit('toggleSelection', instance.id, checked)"
          />
        </AppAuth>
        <div class="min-w-0">
          <h2 class="truncate font-medium">
            {{ instance.name }}
          </h2>
          <p class="mt-1 truncate text-xs text-muted-foreground">
            {{ getNodeName(instance.nodeId) }} · {{ instance.gameCode }}
          </p>
        </div>
        <NTag
          size="small"
          :bordered="false"
          :class="statusBadgeClass(state.tone)"
          :title="installProgressHint(instance)"
          tabindex="0"
          :role="isInstanceInstallingStatus(instance.status) ? 'progressbar' : undefined"
          :aria-label="isInstanceInstallingStatus(instance.status) ? installProgressHint(instance) : undefined"
          :aria-valuemin="isInstanceInstallingStatus(instance.status) ? 0 : undefined"
          :aria-valuemax="isInstanceInstallingStatus(instance.status) ? 100 : undefined"
          :aria-valuenow="isInstanceInstallingStatus(instance.status) ? instance.installTask?.overallPercent ?? instance.installPercent ?? undefined : undefined"
        >
          {{ state.label }}
        </NTag>
      </div>
      <p v-if="state.readinessDetail" class="text-xs text-muted-foreground">
        {{ state.readinessDetail }}
      </p>
      <p v-if="state.diagnosis" class="break-words text-xs text-amber-600 dark:text-amber-400">
        {{ state.diagnosis }}
      </p>
      <dl class="grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
        <div>
          <dt class="text-muted-foreground">CPU（单核基准）</dt>
          <dd>{{ formatCpuPercent(getMetricsForInstance(instance.id)?.cpuUsageRate) }}</dd>
        </div>
        <div>
          <dt class="text-muted-foreground">内存（主世界进程）</dt>
          <dd>{{ getMetricsForInstance(instance.id)?.memoryMb == null ? '—' : formatMemoryMb(getMetricsForInstance(instance.id)?.memoryMb ?? 0) }}</dd>
        </div>
        <div>
          <dt class="text-muted-foreground">运行时长</dt>
          <dd>{{ formatUptime(computeUptimeSecondsFromStartedAt(instance.runtimeStartedAt, uptimeNowMs)) }}</dd>
        </div>
        <div>
          <dt class="text-muted-foreground">更新时间</dt>
          <dd>{{ formatDateTime(instance.updatedAt) }}</dd>
        </div>
      </dl>
      <div class="flex gap-2">
        <NButton class="flex-1" type="primary" secondary @click="emit('openDetail', instance.id)">
          详情
        </NButton>
        <NButton class="flex-1" :disabled="instance.status === 'pending_install' || instance.status === 'installing'" @click="emit('openConsole', instance.id)">
          控制台
        </NButton>
        <NDropdown
          trigger="click"
          :options="mobileActionOptions(instance)"
          @select="key => emit('selectAction', instance, String(key))"
        >
          <NButton secondary :loading="hasMobileActionLoading(instance)">
            更多
          </NButton>
        </NDropdown>
      </div>
    </article>
  </div>
</template>
