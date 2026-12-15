<script setup lang="ts">
/** 当前账号的权限判定；按钮级隐藏用，后端仍是唯一的安全边界 */
const { auth: hasPermission } = useAppAuth()

import type { ShardId } from '@/api/modules/shard'
import type { MapDto } from '@/api/modules/map'
import type { WorldPortalList } from '../../../../../../shared/contracts/world-management'
import {
  NAlert,
  NButton,
  NEmpty,
  NSpin,
  NTag,
  useMessage,
} from 'naive-ui'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import apiMap, { buildMapImageUrl } from '@/api/modules/map'
import type { EnrichedMapLandmark } from '../map/mapViewport'
import { defaultVisibleLandmarkKeys, enrichMapLandmarksWithPortals } from '../map/mapViewport'
import InteractiveWorldMap from './InteractiveWorldMap.vue'
import ShardMapLegend from './ShardMapLegend.vue'
import {
  describePrimaryAction,
  describeStatus,
  formatAge,
  formatExportedAt,
  formatFilledRatio,
  formatLandmarkSummary,
  formatMapSize,
  shouldPoll,
} from './shardMapPresentation'

const props = defineProps<{
  instanceId: string
  shard: ShardId
  worldId?: string
  displayName?: string
  portalList?: WorldPortalList | null
  canOpenPortals?: boolean
}>()

const emit = defineEmits<{
  'open-portals': [payload: { worldId?: string, portalId?: string }]
}>()

defineOptions({
  name: 'DstShardMapPanel',
})

const message = useMessage()
const appAccountStore = useAppAccountStore()

const loading = ref(false)
const busy = ref(false)
const state = ref<MapDto | null>(null)
const imageVersion = ref(Date.now())
const sidebarOpen = ref(true)
const visibleKeys = ref<Set<string>>(new Set())
const highlightedPortalId = ref<string | null>(null)
const mapCanvasRef = ref<InstanceType<typeof InteractiveWorldMap> | null>(null)

let pollTimer: ReturnType<typeof setInterval> | null = null
let targetVersion = 0
let disposed = false

const shardLabel = computed(() => props.displayName ?? (props.shard === 'master' ? '地上世界' : '洞穴世界'))
const worldKind = computed<'surface' | 'caves'>(() => (props.shard === 'caves' ? 'caves' : 'surface'))
const isCurrent = (version: number) => !disposed && version === targetVersion
const generating = computed(() => state.value?.status === 'generating')
const hasImage = computed(() => Boolean(state.value?.imagePath))
const canViewMap = computed(() => hasPermission('world.map:read'))
const isLegacyMap = computed(() => hasImage.value && (state.value?.renderVersion ?? 1) < 2)
const mapFlipX = computed(() => (state.value?.renderVersion ?? 1) >= 3)
const isOrientationLegacyMap = computed(() => hasImage.value && !isLegacyMap.value && !mapFlipX.value)

const imageUrl = computed(() => {
  const path = state.value?.imagePath
  if (!path) return ''
  const token = appAccountStore.token ?? ''
  return `${buildMapImageUrl(path, token)}&v=${imageVersion.value}`
})

const statusInfo = computed(() => describeStatus(state.value?.status))
const primaryActionText = computed(() => describePrimaryAction(hasImage.value))
const exportedAtText = computed(() => formatExportedAt(state.value?.exportedAt))
const ageText = computed(() => formatAge(state.value?.ageSeconds))
const mapSizeText = computed(() => formatMapSize(state.value?.width, state.value?.height))
const filledText = computed(() => formatFilledRatio(state.value?.filledRatio))
const landmarkText = computed(() => formatLandmarkSummary(state.value?.landmarkCount))
const legendEntries = computed(() => state.value?.legend ?? [])

const enrichedLandmarks = computed(() => enrichMapLandmarksWithPortals({
  landmarks: state.value?.landmarks ?? [],
  mapWidth: state.value?.width ?? 0,
  mapHeight: state.value?.height ?? 0,
  worldId: props.worldId ?? props.shard,
  portalList: props.portalList,
  flipX: mapFlipX.value,
}))

const denseKeys = computed(() => {
  const keys = new Set<string>()
  for (const entry of legendEntries.value) {
    if (entry.kind === 'landmark' && entry.tier === 'dense') {
      keys.add(entry.key.startsWith('landmark:') ? entry.key.slice('landmark:'.length) : entry.key)
    }
  }
  for (const lm of enrichedLandmarks.value) {
    if (lm.tier === 'dense') keys.add(lm.key)
  }
  return keys
})

const hasDenseLandmarks = computed(() => denseKeys.value.size > 0)
const denseVisible = computed(() => {
  for (const key of denseKeys.value) {
    if (visibleKeys.value.has(key)) return true
  }
  return false
})

function resetVisibleKeys(data: MapDto | null) {
  visibleKeys.value = data
    ? defaultVisibleLandmarkKeys(data.legend, data.landmarks ?? [])
    : new Set()
}

function toggleKey(rawKey: string) {
  const next = new Set(visibleKeys.value)
  if (next.has(rawKey)) next.delete(rawKey)
  else next.add(rawKey)
  visibleKeys.value = next
}

function toggleDense() {
  const next = new Set(visibleKeys.value)
  const turnOn = !denseVisible.value
  for (const key of denseKeys.value) {
    if (turnOn) next.add(key)
    else next.delete(key)
  }
  visibleKeys.value = next
}

function applyPreset(preset: 'core' | 'portals' | 'all') {
  const next = new Set<string>()
  if (preset === 'core') {
    for (const key of defaultVisibleLandmarkKeys(legendEntries.value, state.value?.landmarks ?? [])) {
      next.add(key)
    }
  }
  else if (preset === 'portals') {
    for (const lm of enrichedLandmarks.value) {
      if (lm.category === 'world_portal' || lm.category === 'passage') {
        next.add(lm.key)
      }
    }
  }
  else {
    for (const entry of legendEntries.value) {
      if (entry.kind === 'landmark') {
        next.add(entry.key.startsWith('landmark:') ? entry.key.slice('landmark:'.length) : entry.key)
      }
    }
    for (const lm of enrichedLandmarks.value) {
      next.add(lm.key)
    }
  }
  visibleKeys.value = next
}

function focusPortal(portal: EnrichedMapLandmark) {
  highlightedPortalId.value = portal.portalId ?? null
  mapCanvasRef.value?.focusWorldPoint(portal.x, portal.z, 2.2)
}

function handlePortalSelect(portal: EnrichedMapLandmark) {
  if (!props.canOpenPortals) return
  emit('open-portals', {
    worldId: props.worldId ?? props.shard,
    portalId: portal.portalId ?? undefined,
  })
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

function startPolling() {
  stopPolling()
  pollTimer = setInterval(() => {
    void loadMap(false)
  }, 1500)
}

async function loadMap(showSpin = true) {
  if (disposed || !props.instanceId || !canViewMap.value) {
    return
  }
  const version = targetVersion
  if (showSpin) {
    loading.value = true
  }
  try {
    const previousExportedAt = state.value?.exportedAt
    const { data } = await (props.worldId
      ? apiMap.getWorldMap(props.instanceId, props.worldId)
      : apiMap.getMap(props.instanceId, props.shard))
    if (!isCurrent(version)) return
    state.value = data
    if (data.status === 'ready') {
      imageVersion.value = Date.now()
      if (!previousExportedAt || previousExportedAt !== data.exportedAt || visibleKeys.value.size === 0) {
        resetVisibleKeys(data)
      }
    }
    if (shouldPoll(data.status)) {
      startPolling()
    }
    else {
      stopPolling()
    }
  }
  catch {
    if (isCurrent(version)) stopPolling()
  }
  finally {
    if (isCurrent(version)) loading.value = false
  }
}

async function generate(force: boolean) {
  if (disposed || busy.value) return
  const version = targetVersion
  busy.value = true
  try {
    const { data } = await (props.worldId
      ? apiMap.refreshWorldMap({ instanceId: props.instanceId, worldId: props.worldId, force })
      : apiMap.refreshMap({ instanceId: props.instanceId, shard: props.shard, force }))
    if (!isCurrent(version)) return
    state.value = data
    startPolling()
    message.success('已开始导出地形，请稍候')
  }
  catch (error) {
    if (!isCurrent(version)) return
    const reason = (error as { error?: string })?.error
    message.error(reason ?? '导出地形失败，请确认实例正在运行')
  }
  finally {
    if (isCurrent(version)) busy.value = false
  }
}

watch(() => [props.instanceId, props.shard, props.worldId], () => {
  targetVersion += 1
  stopPolling()
  loading.value = false
  busy.value = false
  state.value = null
  visibleKeys.value = new Set()
  highlightedPortalId.value = null
  if (!canViewMap.value) return
  void loadMap()
}, { immediate: true })

onBeforeUnmount(() => {
  disposed = true
  stopPolling()
})
</script>

<template>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col gap-3 pt-2">
    <NEmpty
      v-if="!canViewMap"
      size="small"
      description="当前账号没有「查看地形图」权限，地形图不可用"
    />
    <template v-else>
      <div class="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2">
          <NButton
            v-if="hasPermission('world.map:generate')"
            size="small"
            type="primary"
            :loading="busy || generating"
            @click="generate(hasImage)"
          >
            {{ primaryActionText }}
          </NButton>
          <NButton size="small" :disabled="loading" @click="loadMap()">
            刷新状态
          </NButton>
          <NTag v-if="statusInfo.tone" size="small" :type="statusInfo.tone" :bordered="false">
            {{ statusInfo.text }}
          </NTag>
          <span v-if="hasImage" class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span v-if="mapSizeText">{{ mapSizeText }} 格</span>
            <span v-if="landmarkText">{{ landmarkText }}</span>
            <span v-if="state?.seed">种子 {{ state.seed }}</span>
            <span v-if="ageText">更新于 {{ ageText }}</span>
            <span v-else-if="exportedAtText">{{ exportedAtText }}</span>
            <span v-if="filledText">探索 {{ filledText }}</span>
          </span>
        </div>

        <NButton v-if="hasImage" size="small" secondary @click="sidebarOpen = !sidebarOpen">
          {{ sidebarOpen ? '收起侧栏' : '展开侧栏' }}
        </NButton>
      </div>

      <NAlert v-if="isLegacyMap" type="info" :bordered="false" class="shrink-0">
        当前为旧版静态地图缓存；重新生成即可启用原版手绘质感底图、DST 图标筛选与虫洞/入口交互。
      </NAlert>

      <NAlert v-else-if="isOrientationLegacyMap" type="info" :bordered="false" class="shrink-0">
        当前为旧版缓存底图，重新生成可校准左右方向并补充喷气地板等新地块配色。
      </NAlert>

      <NAlert v-if="state?.message" :type="state.status === 'failed' ? 'error' : 'info'" :bordered="false" class="shrink-0">
        {{ state.message }}
      </NAlert>

      <NSpin :show="loading" class="flex min-h-0 min-w-0 flex-1 flex-col" content-class="flex min-h-0 min-w-0 flex-1 flex-col">
        <div v-if="hasImage && state?.width && state?.height" class="flex min-w-0 flex-col gap-3 xl:min-h-0 xl:flex-1 xl:flex-row xl:items-stretch">
          <div class="flex min-w-0 flex-1 flex-col">
            <InteractiveWorldMap
              ref="mapCanvasRef"
              height-class="h-[min(60vh,520px)] min-h-[360px] xl:h-auto xl:min-h-[420px] xl:flex-1"
              :image-url="imageUrl"
              :map-width="state.width"
              :map-height="state.height"
              :world-kind="worldKind"
              :world-name="shardLabel"
              :landmarks="enrichedLandmarks"
              :visible-keys="visibleKeys"
              :legacy-mode="isLegacyMap"
              :flip-x="mapFlipX"
              :highlighted-portal-id="highlightedPortalId"
              :has-dense-landmarks="hasDenseLandmarks"
              :dense-visible="denseVisible"
              @hover-portal="highlightedPortalId = $event"
              @select-portal="handlePortalSelect"
              @toggle-dense="toggleDense"
            />
          </div>

          <div v-if="sidebarOpen" class="w-full xl:relative xl:w-72 xl:shrink-0">
            <ShardMapLegend
              :entries="legendEntries"
              :landmarks="enrichedLandmarks"
              :visible-keys="visibleKeys"
              :legacy-mode="isLegacyMap"
              :can-open-portals="canOpenPortals"
              :world-name="shardLabel"
              class="h-[min(52vh,440px)] min-h-[320px] xl:absolute xl:inset-0 xl:h-auto xl:min-h-0"
              @toggle-key="toggleKey"
              @apply-preset="applyPreset"
              @hover-portal="highlightedPortalId = $event"
              @focus-portal="focusPortal"
              @open-portals="emit('open-portals', { worldId: worldId ?? shard, portalId: $event })"
            />
          </div>
        </div>

        <NEmpty
          v-else-if="!loading"
          size="small"
          class="py-12"
          :description="`还没有${shardLabel}的地形图`"
        />
      </NSpin>
    </template>
  </div>
</template>
