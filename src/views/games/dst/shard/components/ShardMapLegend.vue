<script setup lang="ts">
import type { MapLegendEntryDto } from '@/api/modules/map'
import { computed, ref } from 'vue'
import { NButton, NCheckbox, NEmpty, NTabPane, NTabs, NTag, useMessage } from 'naive-ui'
import type { EnrichedMapLandmark } from '../map/mapViewport'
import { groupLandmarkLegend } from '../map/mapViewport'
import {
  formatLandmarkCount,
  formatLegendRatio,
  legendShapeClass,
  splitLegend,
} from './shardMapPresentation'
import DstMapIcon from './DstMapIcon.vue'

defineOptions({
  name: 'DstShardMapLegend',
})

const props = withDefaults(defineProps<{
  entries: MapLegendEntryDto[]
  landmarks?: readonly EnrichedMapLandmark[]
  visibleKeys?: ReadonlySet<string>
  legacyMode?: boolean
  canOpenPortals?: boolean
  worldName?: string
}>(), {
  landmarks: () => [],
  legacyMode: false,
  canOpenPortals: false,
  worldName: '',
})

const emit = defineEmits<{
  'toggle-key': [rawKey: string]
  'apply-preset': [preset: 'core' | 'portals' | 'all']
  'hover-portal': [portalId: string | null]
  'focus-portal': [landmark: EnrichedMapLandmark]
  'open-portals': [portalId?: string]
}>()

const message = useMessage()
const activeTab = ref<'landmarks' | 'portals' | 'terrain'>('landmarks')

const groups = computed(() => splitLegend(props.entries))
const unknownTerrainEntries = computed(() => groups.value.terrain.filter(item => !item.known))
const landmarkGroups = computed(() => groupLandmarkLegend(props.entries))

function formatUnknownTerrainItem(entry: MapLegendEntryDto): string {
  const id = entry.key.startsWith('terrain:') ? entry.key.slice('terrain:'.length) : entry.key
  const cleanName = entry.label.replace(/（未收录）$/, '').trim()
  if (!cleanName || cleanName === `未收录地块 #${id}`) {
    return `#${id}`
  }
  return `${cleanName} (#${id})`
}

async function copyUnknownTerrain() {
  const text = unknownTerrainEntries.value.map(formatUnknownTerrainItem).join(', ')
  if (!text) return
  try {
    if (!navigator.clipboard?.writeText) {
      throw new Error('clipboard unavailable')
    }
    await navigator.clipboard.writeText(text)
    message.success('已复制未收录地块清单')
  }
  catch {
    message.warning('无法访问剪贴板，请手动复制')
  }
}

const portalLandmarks = computed(() =>
  props.landmarks
    .filter(item => item.category === 'world_portal')
    .slice()
    .sort((a, b) => (a.portalId ?? '').localeCompare(b.portalId ?? '', 'zh-CN', { numeric: true })),
)

function rawLandmarkKey(legendKey: string): string {
  return legendKey.startsWith('landmark:') ? legendKey.slice('landmark:'.length) : legendKey
}

function isKeyChecked(legendKey: string): boolean {
  if (!props.visibleKeys) return true
  return props.visibleKeys.has(rawLandmarkKey(legendKey))
}

function portalTagType(tone: string | undefined): 'success' | 'warning' | 'default' {
  if (tone === 'paired') return 'success'
  if (tone === 'offline') return 'default'
  return 'warning'
}
</script>

<template>
  <aside class="flex flex-col overflow-hidden rounded-lg border border-border bg-card text-xs">
    <NTabs v-model:value="activeTab" type="line" size="small" justify-content="space-evenly" class="map-sidebar-tabs shrink-0 px-2">
      <NTabPane name="landmarks" :tab="`地标 (${groups.landmarks.length})`" />
      <NTabPane name="portals" :tab="`入口 (${portalLandmarks.length})`" />
      <NTabPane name="terrain" :tab="`地形 (${groups.terrain.length})`" />
    </NTabs>

    <div class="flex-1 overflow-y-auto p-3">
      <!-- 页签 1：地标筛选 -->
      <div v-if="activeTab === 'landmarks'" class="space-y-3">
        <div v-if="!legacyMode && landmarkGroups.length" class="grid grid-cols-3 gap-1.5">
          <NButton size="tiny" secondary @click="emit('apply-preset', 'core')">
            核心
          </NButton>
          <NButton size="tiny" secondary @click="emit('apply-preset', 'portals')">
            仅入口
          </NButton>
          <NButton size="tiny" secondary @click="emit('apply-preset', 'all')">
            全部
          </NButton>
        </div>

        <template v-if="landmarkGroups.length">
          <div v-for="group in landmarkGroups" :key="group.category" class="space-y-1.5">
            <div class="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
              <span>{{ group.label }}</span>
              <span class="tabular-nums">{{ formatLandmarkCount(group.totalCount) }}</span>
            </div>
            <ul class="space-y-1">
              <li
                v-for="item in group.entries"
                :key="item.key"
                class="flex items-center gap-2 rounded-md px-1.5 py-1 transition"
                :class="!legacyMode && !isKeyChecked(item.key) ? 'opacity-50' : 'bg-muted/30'"
              >
                <NCheckbox
                  v-if="!legacyMode"
                  size="small"
                  :checked="isKeyChecked(item.key)"
                  :aria-label="`显示${item.label}`"
                  @update:checked="emit('toggle-key', rawLandmarkKey(item.key))"
                />
                <DstMapIcon v-if="!legacyMode" :icon-key="item.key" :size="16" />
                <span
                  v-else
                  class="inline-block size-3 shrink-0 border border-black/10"
                  :class="legendShapeClass(item.shape)"
                  :style="{ backgroundColor: item.color }"
                />
                <span class="min-w-0 flex-1 truncate" :title="item.label">{{ item.label }}</span>
                <span class="shrink-0 tabular-nums text-muted-foreground">{{ item.count }}</span>
              </li>
            </ul>
          </div>
        </template>
        <NEmpty v-else size="small" description="暂无地标数据" class="py-10" />
      </div>

      <!-- 页签 2：世界入口定位 -->
      <div v-else-if="activeTab === 'portals'" class="space-y-2">
        <template v-if="portalLandmarks.length">
          <button
            v-for="portal in portalLandmarks"
            :key="portal.id"
            type="button"
            class="w-full rounded-lg border border-border bg-muted/20 p-2.5 text-left transition hover:border-primary/60"
            @mouseenter="emit('hover-portal', portal.portalId ?? null)"
            @mouseleave="emit('hover-portal', null)"
            @click="emit('focus-portal', portal)"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="inline-flex min-w-0 items-center gap-1.5 font-medium">
                <DstMapIcon :icon-key="portal.key" :prefab="portal.prefab" :size="16" />
                <span class="truncate">{{ portal.portalId ? `${worldName ? `${worldName} ` : ''}#${portal.portalId}` : portal.label }}</span>
              </span>
              <NTag
                v-if="portal.portalInfo"
                size="tiny"
                round
                :bordered="false"
                :type="portalTagType(portal.portalInfo.tone)"
              >
                {{ portal.portalInfo.state }}
              </NTag>
            </div>
            <div class="mt-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <span class="truncate">
                {{ portal.portalInfo?.peerWorldName ? `↔ ${portal.portalInfo.peerWorldName} #${portal.portalInfo.peerPortalId ?? '?'}` : portal.label }}
              </span>
              <span class="shrink-0 font-mono tabular-nums">({{ portal.x }}, {{ portal.z }})</span>
            </div>
          </button>
        </template>
        <NEmpty v-else size="small" description="未识别到世界入口或洞口" class="py-8" />

        <NButton
          v-if="canOpenPortals"
          size="small"
          secondary
          type="primary"
          block
          class="mt-2"
          @click="emit('open-portals')"
        >
          打开多世界入口配对
        </NButton>
      </div>

      <!-- 页签 3：地形占比 -->
      <div v-else class="space-y-1.5">
        <div
          v-if="unknownTerrainEntries.length"
          class="flex items-center justify-between gap-2 rounded-md bg-muted/40 px-2 py-1.5 text-[11px]"
        >
          <span class="text-muted-foreground">{{ unknownTerrainEntries.length }} 种扩展地块已自动配色</span>
          <NButton size="tiny" text type="primary" @click="copyUnknownTerrain">
            复制清单
          </NButton>
        </div>
        <ul v-if="groups.terrain.length" class="space-y-1.5">
          <li
            v-for="item in groups.terrain"
            :key="item.key"
            class="flex items-center gap-2"
          >
            <span
              class="inline-block size-3 shrink-0 rounded-sm border border-black/15"
              :style="{ backgroundColor: item.color }"
            />
            <span
              class="min-w-0 flex-1 truncate"
              :class="item.known ? '' : 'font-medium text-amber-600 dark:text-amber-400'"
              :title="item.label"
            >
              {{ item.label }}
            </span>
            <span class="shrink-0 tabular-nums text-muted-foreground">{{ formatLegendRatio(item.ratio) }}</span>
          </li>
        </ul>
        <NEmpty v-else size="small" description="暂无地形统计" class="py-10" />
      </div>
    </div>
  </aside>
</template>

<style scoped>
.map-sidebar-tabs :deep(.n-tabs-pane-wrapper) {
  display: none;
}
</style>
