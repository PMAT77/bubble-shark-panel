<script setup lang="ts">
import { NEmpty, NTabPane, NTabs } from 'naive-ui'
import { computed, ref, watch } from 'vue'
import OpsBackups from '@/views/ops/backups/index.vue'
import OpsSchedules from '@/views/ops/schedules/index.vue'
import { keyboardTabProps } from '@/utils/keyboardTab'

defineOptions({
  name: 'DesktopBackupsTab',
})

const route = useRoute()
const router = useRouter()
const { auth: hasPermission } = useAppAuth()

const instanceId = computed(() => String(route.params.instanceId ?? '').trim())
const canBackups = computed(() => hasPermission('backup:read'))
const canSchedules = computed(() => hasPermission('schedule:read'))

type BackupSubTab = 'backups' | 'schedules'

function resolveSubTab(): BackupSubTab {
  if ((route.query.sub === 'schedules' || Boolean(route.query.taskId)) && canSchedules.value) {
    return 'schedules'
  }
  if (canBackups.value) {
    return 'backups'
  }
  return 'schedules'
}

const activeSubTab = ref<BackupSubTab>(resolveSubTab())

watch(
  () => [route.query.sub, route.query.taskId, canBackups.value, canSchedules.value] as const,
  () => {
    activeSubTab.value = resolveSubTab()
  },
)

function handleTabChange(next: string | number) {
  const target = next === 'schedules' ? 'schedules' : 'backups'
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
    <NEmpty v-if="!canBackups && !canSchedules" description="当前账号缺少备份或定时任务查看权限" class="py-12" />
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
