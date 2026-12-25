<script setup lang="ts">
import { NEmpty, NTabPane, NTabs } from 'naive-ui'
import { computed, inject, ref, watch } from 'vue'
import WorldMaintenancePanel from '@/components/WorldMaintenancePanel.vue'
import OpsBackups from '@/views/ops/backups/index.vue'
import OpsSchedules from '@/views/ops/schedules/index.vue'
import { keyboardTabProps } from '@/utils/keyboardTab'
import { DESKTOP_WORKBENCH_INSTANCES_KEY, DESKTOP_WORKBENCH_REFRESH_KEY } from './desktop-preferences'

defineOptions({
  name: 'DesktopBackupsTab',
})

const route = useRoute()
const router = useRouter()
const { auth: hasPermission } = useAppAuth()

const desktopInstances = inject(DESKTOP_WORKBENCH_INSTANCES_KEY, null)
const refreshWorkbench = inject(DESKTOP_WORKBENCH_REFRESH_KEY, null)

const instanceId = computed(() => String(route.params.instanceId ?? '').trim())
const currentInstance = computed(() =>
  desktopInstances?.value.find(item => item.id === instanceId.value) ?? null,
)
const canBackups = computed(() => hasPermission('backup:read'))
const canSnapshots = computed(() =>
  hasPermission('world:read') || hasPermission('world:rollback') || hasPermission('world:reset'),
)
const canSchedules = computed(() => hasPermission('schedule:read'))

type BackupSubTab = 'backups' | 'snapshots' | 'schedules'

function resolveSubTab(): BackupSubTab {
  if ((route.query.sub === 'schedules' || Boolean(route.query.taskId)) && canSchedules.value) {
    return 'schedules'
  }
  if (route.query.sub === 'snapshots' && canSnapshots.value) {
    return 'snapshots'
  }
  if (canBackups.value) {
    return 'backups'
  }
  if (canSnapshots.value) {
    return 'snapshots'
  }
  return 'schedules'
}

const activeSubTab = ref<BackupSubTab>(resolveSubTab())

watch(
  () => [route.query.sub, route.query.taskId, canBackups.value, canSnapshots.value, canSchedules.value] as const,
  () => {
    activeSubTab.value = resolveSubTab()
  },
)

function handleTabChange(next: string | number) {
  const target: BackupSubTab = next === 'schedules'
    ? 'schedules'
    : next === 'snapshots'
      ? 'snapshots'
      : 'backups'
  activeSubTab.value = target
  if (route.query.sub !== target) {
    void router.replace({
      query: {
        ...route.query,
        sub: target,
      },
    })
  }
}
</script>

<template>
  <div class="min-w-0 space-y-3">
    <NEmpty v-if="!canBackups && !canSnapshots && !canSchedules" description="当前账号缺少备份、回档或定时任务查看权限" class="py-12" />
    <NTabs v-else :value="activeSubTab" type="line" size="small" @update:value="handleTabChange">
      <NTabPane
        v-if="canBackups"
        name="backups"
        tab="存档备份与恢复"
        display-directive="if"
        :tab-props="keyboardTabProps(activeSubTab === 'backups')"
      >
        <OpsBackups :locked-instance-id="instanceId" hide-db-snapshots embedded />
      </NTabPane>
      <NTabPane
        v-if="canSnapshots"
        name="snapshots"
        tab="存档点与回档"
        display-directive="if"
        :tab-props="keyboardTabProps(activeSubTab === 'snapshots')"
      >
        <FaPageMain class="!m-0" main-class="flex flex-col gap-4">
          <WorldMaintenancePanel
            :instance-id="instanceId"
            :instance-name="currentInstance?.name ?? ''"
            :running="currentInstance?.status === 'running'"
            @refreshed="() => refreshWorkbench?.()"
          />
        </FaPageMain>
      </NTabPane>
      <NTabPane
        v-if="canSchedules"
        name="schedules"
        tab="定时任务"
        display-directive="if"
        :tab-props="keyboardTabProps(activeSubTab === 'schedules')"
      >
        <OpsSchedules :locked-instance-id="instanceId" hide-db-snapshots embedded />
      </NTabPane>
    </NTabs>
  </div>
</template>
