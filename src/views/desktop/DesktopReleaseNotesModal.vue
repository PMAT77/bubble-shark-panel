<script setup lang="ts">
import { NButton, NEmpty, NModal, NSelect, NSpin, NTag } from 'naive-ui'
import { computed, ref, watch } from 'vue'
import { getDesktopBridge } from '@/utils/desktop-bridge'
import type {
  DesktopReleaseNotesState,
  ReleaseNoteItem,
  ReleaseNoteSectionKey,
  ReleaseNoteVersionEntry,
} from '../../../shared/contracts/desktop-ipc'

const props = withDefaults(defineProps<{
  show: boolean
  state: DesktopReleaseNotesState | null
  loading?: boolean
  previewEntry?: ReleaseNoteVersionEntry | null
}>(), {
  loading: false,
  previewEntry: null,
})

const emit = defineEmits<{
  'update:show': [value: boolean]
  seen: []
}>()

const bridge = getDesktopBridge()
const selectedVersion = ref('')

const isPreviewMode = computed(() => Boolean(props.previewEntry))

const versionOptions = computed(() => {
  const entries = props.state?.versions ?? []
  const current = props.state?.currentVersion ?? ''
  return entries.map(item => ({
    label: item.version === current ? `v${item.version}（当前版本）` : `v${item.version}`,
    value: item.version,
  }))
})

const activeEntry = computed<ReleaseNoteVersionEntry | null>(() => {
  if (props.previewEntry) {
    return props.previewEntry
  }
  const entries = props.state?.versions ?? []
  if (selectedVersion.value) {
    const matched = entries.find(item => item.version === selectedVersion.value)
    if (matched) {
      return matched
    }
  }
  return props.state?.currentEntry ?? entries[0] ?? null
})

interface SectionGroup {
  key: ReleaseNoteSectionKey
  title: string
  tagType: 'success' | 'info' | 'default'
  items: ReleaseNoteItem[]
}

const sections = computed<SectionGroup[]>(() => {
  const entry = activeEntry.value
  if (!entry) {
    return []
  }
  const groups: SectionGroup[] = [
    { key: 'added', title: '新增功能', tagType: 'success', items: entry.added },
    { key: 'fixed', title: '问题修复', tagType: 'info', items: entry.fixed },
    { key: 'improved', title: '体验优化', tagType: 'default', items: entry.improved },
  ]
  return groups.filter(group => group.items.length > 0)
})

const externalReleaseUrl = computed(() =>
  activeEntry.value?.releaseUrl || props.state?.releaseUrl || '',
)

const modalTitle = computed(() => {
  if (props.previewEntry) {
    return `新版本 v${props.previewEntry.version} 更新内容`
  }
  const ver = activeEntry.value?.version || props.state?.currentVersion
  return ver ? `桌面端更新日志 · v${ver}` : '桌面端更新日志'
})

watch(
  () => [props.show, props.state?.currentEntry?.version, props.state?.currentVersion] as const,
  ([show]) => {
    if (show) {
      selectedVersion.value = props.state?.currentEntry?.version ?? props.state?.versions[0]?.version ?? ''
    }
  },
  { immediate: true },
)

function closeModal(): void {
  emit('update:show', false)
  emit('seen')
}

function handleModalUpdateShow(value: boolean): void {
  if (!value) {
    closeModal()
  }
}

async function openExternalRelease(): Promise<void> {
  const url = externalReleaseUrl.value
  if (!url) {
    return
  }
  if (bridge?.openExternalUrl) {
    await bridge.openExternalUrl(url)
    return
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}
</script>

<template>
  <NModal
    :show="show"
    preset="card"
    :title="modalTitle"
    style="width: min(640px, 92vw)"
    @update:show="handleModalUpdateShow"
  >
    <NSpin :show="loading">
      <div class="space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <NTag v-if="isPreviewMode" size="small" type="warning" :bordered="false">
              待安装版本
            </NTag>
            <NTag v-else-if="state?.hasUnread && activeEntry?.version === state.currentVersion" size="small" type="info" :bordered="false">
              刚更新
            </NTag>
            <span v-if="activeEntry?.date">{{ activeEntry.date }}</span>
            <span v-if="activeEntry?.summary">· {{ activeEntry.summary }}</span>
          </div>
          <NSelect
            v-if="!isPreviewMode && versionOptions.length > 1"
            v-model:value="selectedVersion"
            size="small"
            class="w-44"
            :options="versionOptions"
            aria-label="选择更新日志版本"
          />
        </div>

        <div v-if="sections.length > 0" class="max-h-[55vh] space-y-4 overflow-y-auto pr-1">
          <section v-for="group in sections" :key="group.key" class="space-y-2">
            <div class="flex items-center gap-2">
              <NTag size="small" :type="group.tagType" :bordered="false">
                {{ group.title }}
              </NTag>
              <span class="text-xs text-muted-foreground">{{ group.items.length }} 项</span>
            </div>
            <ul class="m-0 list-none space-y-1.5 pl-1">
              <li
                v-for="(item, index) in group.items"
                :key="`${group.key}-${index}`"
                class="flex items-start gap-2 text-sm leading-relaxed"
              >
                <span class="mt-2 size-1.5 shrink-0 rounded-full bg-primary/70" />
                <span class="min-w-0 flex-1">
                  <span
                    v-if="item.scope"
                    class="mr-1.5 inline-block rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
                  >
                    {{ item.scope }}
                  </span>
                  <span>{{ item.text }}</span>
                </span>
              </li>
            </ul>
          </section>
        </div>

        <NEmpty
          v-else-if="!loading"
          size="small"
          description="该版本暂无详细更新说明"
        />
      </div>
    </NSpin>

    <template #footer>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <NButton
          v-if="externalReleaseUrl"
          size="small"
          quaternary
          @click="openExternalRelease"
        >
          在 GitHub 查看
        </NButton>
        <div v-else />
        <NButton size="small" type="primary" @click="closeModal">
          {{ isPreviewMode ? '关闭' : '我知道了' }}
        </NButton>
      </div>
    </template>
  </NModal>
</template>
