<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { NAlert, NButton, NCard, NEmpty, NPopconfirm, NSelect, NSpin, NTag, useMessage } from 'naive-ui'
import { ErrorCode } from '../../../../../../shared/constants/error-code'
import type { PortalUnpair, WorldPortalList } from '../../../../../../shared/contracts/world-management'
import type { WorldRegistryDto } from '../../../../../../shared/contracts/world'
import type { MapDto } from '@/api/modules/map'
import apiMap, { buildMapImageUrl } from '@/api/modules/map'
import apiWorld from '@/api/modules/world-config'
import { apiErrorMessage } from '@/utils/apiErrorMessage'
import { enrichMapLandmarksWithPortals, type EnrichedMapLandmark } from '../map/mapViewport'
import { describeWorldPortals } from '../worldPortalPresentation'
import { worldNameLabel } from '../worldNameLabel'
import { shouldPoll } from './shardMapPresentation'
import DstMapIcon from './DstMapIcon.vue'
import InteractiveWorldMap from './InteractiveWorldMap.vue'

defineOptions({
  name: 'WorldPortalWorkspace',
})

const props = withDefaults(defineProps<{
  instanceId: string
  registry: WorldRegistryDto
  portalList: WorldPortalList | null
  reading: boolean
  error: string
  initialFocus?: { worldId?: string, portalId?: string } | null
}>(), {
  initialFocus: null,
})

const emit = defineEmits<{
  refresh: [clearPending?: boolean]
  observed: [list: WorldPortalList]
  modeChange: [mode: 'maps' | 'topo']
}>()

const { auth: hasPermission } = useAppAuth()
const appAccountStore = useAppAccountStore()
const message = useMessage()

const mode = ref<'maps' | 'topo'>('maps')
watch(mode, value => emit('modeChange', value), { immediate: true })
const saving = ref(false)
const pairError = ref('')
const unpairError = ref('')
const pendingUnpair = ref<{ body: PortalUnpair, label: string } | null>(null)

const leftWorldId = ref('')
const rightWorldId = ref('')
const selectedLeftKey = ref<string | null>(null)
const selectedRightKey = ref<string | null>(null)
const hoveredRouteValue = ref<string | null>(null)
const hoveredEndpointKey = ref<string | null>(null)
const topoFilter = ref<'all' | 'reciprocal' | 'oneway'>('all')

const worldMaps = ref<Record<string, MapDto>>({})
const mapImageVersions = ref<Record<string, number>>({})
const mapGenerating = ref<Record<string, boolean>>({})
let pollTimer: ReturnType<typeof setInterval> | null = null
let disposed = false

const canWrite = computed(() => hasPermission('world:write'))
const canViewMap = computed(() => hasPermission('world.map:read'))
const canGenerateMap = computed(() => hasPermission('world.map:generate'))

const view = computed(() => describeWorldPortals(props.portalList ?? { worlds: [] }))
const liveEntries = computed(() => view.value.entries.filter(entry => entry.live))
const canPair = computed(() => canWrite.value && new Set(liveEntries.value.map(entry => entry.worldId)).size >= 2)

const availableWorlds = computed(() => {
  if (view.value.worlds.length) {
    return view.value.worlds.map((world) => {
      const reg = props.registry.worlds.find(w => w.id === world.worldId)
      return {
        worldId: world.worldId,
        displayName: world.displayName,
        kind: reg?.kind ?? 'surface',
        live: world.live,
        message: world.message,
        entries: world.entries,
      }
    })
  }
  return props.registry.worlds.filter(w => w.configured).map(w => ({
    worldId: w.id,
    displayName: worldNameLabel(w),
    kind: w.kind,
    live: false,
    message: null,
    entries: [],
  }))
})

const worldSelectOptions = computed(() =>
  availableWorlds.value.map(world => ({
    label: `${world.displayName}${world.live ? '' : '（离线）'}`,
    value: world.worldId,
  })),
)

const leftWorld = computed(() => availableWorlds.value.find(w => w.worldId === leftWorldId.value))
const rightWorld = computed(() => availableWorlds.value.find(w => w.worldId === rightWorldId.value))

const selectedLeftEntry = computed(() => view.value.entries.find(e => e.value === selectedLeftKey.value) ?? null)
const selectedRightEntry = computed(() => view.value.entries.find(e => e.value === selectedRightKey.value) ?? null)

const canSubmitPair = computed(() => {
  const from = selectedLeftEntry.value
  const to = selectedRightEntry.value
  return Boolean(
    canPair.value
    && !saving.value
    && from
    && to
    && from.live
    && to.live
    && from.worldId !== to.worldId,
  )
})

const pairOverwriteText = computed(() => {
  const parts: string[] = []
  if (selectedLeftEntry.value?.route) {
    parts.push(`${selectedLeftEntry.value.label} 原通往 ${selectedLeftEntry.value.route}`)
  }
  if (selectedRightEntry.value?.route) {
    parts.push(`${selectedRightEntry.value.label} 原通往 ${selectedRightEntry.value.route}`)
  }
  return parts.length ? `${parts.join('；')}，确认覆盖为新双向路线？` : ''
})

function ensureWorldSelection() {
  const ids = availableWorlds.value.map(w => w.worldId)
  if (!ids.length) {
    leftWorldId.value = ''
    rightWorldId.value = ''
    return
  }
  if (!ids.includes(leftWorldId.value)) {
    leftWorldId.value = ids[0]!
  }
  if (!ids.includes(rightWorldId.value) || rightWorldId.value === leftWorldId.value) {
    rightWorldId.value = ids.find(id => id !== leftWorldId.value) ?? ids[0]!
  }
}

watch(availableWorlds, ensureWorldSelection, { immediate: true })

watch(() => props.initialFocus, (focus) => {
  if (!focus?.worldId) return
  const ids = availableWorlds.value.map(w => w.worldId)
  if (!ids.includes(focus.worldId)) return
  if (focus.worldId === rightWorldId.value) {
    if (focus.portalId) selectedRightKey.value = `${focus.worldId}/${focus.portalId}`
  }
  else {
    leftWorldId.value = focus.worldId
    if (rightWorldId.value === focus.worldId) {
      rightWorldId.value = ids.find(id => id !== focus.worldId) ?? focus.worldId
    }
    if (focus.portalId) selectedLeftKey.value = `${focus.worldId}/${focus.portalId}`
  }
}, { immediate: true })

function changeSideWorld(side: 'left' | 'right', nextWorldId: string) {
  if (side === 'left') {
    if (nextWorldId === rightWorldId.value) {
      rightWorldId.value = leftWorldId.value
      selectedRightKey.value = null
    }
    leftWorldId.value = nextWorldId
    selectedLeftKey.value = null
  }
  else {
    if (nextWorldId === leftWorldId.value) {
      leftWorldId.value = rightWorldId.value
      selectedLeftKey.value = null
    }
    rightWorldId.value = nextWorldId
    selectedRightKey.value = null
  }
}

function mapUrlFor(worldId: string): string {
  const dto = worldMaps.value[worldId]
  if (!dto?.imagePath) return ''
  const token = appAccountStore.token ?? ''
  const ver = mapImageVersions.value[worldId] ?? 1
  return `${buildMapImageUrl(dto.imagePath, token)}&v=${ver}`
}

function flipXFor(worldId: string): boolean {
  return (worldMaps.value[worldId]?.renderVersion ?? 1) >= 3
}

function enrichedLandmarksFor(worldId: string) {
  const dto = worldMaps.value[worldId]
  if (!dto?.width || !dto?.height) return []
  return enrichMapLandmarksWithPortals({
    landmarks: dto.landmarks ?? [],
    mapWidth: dto.width,
    mapHeight: dto.height,
    worldId,
    portalList: props.portalList,
    flipX: flipXFor(worldId),
  })
}

/** 计算某个世界地图上需要高亮脉动的入口 ID（包含对侧悬浮与路线条悬浮联动） */
function highlightedPortalIdFor(worldId: string): string | null {
  if (hoveredRouteValue.value) {
    const route = view.value.routes.find(r => r.value === hoveredRouteValue.value)
    if (route) {
      if (route.worldId === worldId) return route.endpoint.id
      if (route.peerEndpoint?.worldId === worldId) return route.peerEndpoint.id
    }
  }
  if (hoveredEndpointKey.value) {
    const [hw, hp] = hoveredEndpointKey.value.split('/')
    if (hw === worldId) return hp ?? null
    // 若悬浮在另一侧的已配对入口上，同步高亮本侧对应出口
    const entry = view.value.entries.find(e => e.value === hoveredEndpointKey.value)
    if (entry?.reverseKey) {
      const [rw, rp] = entry.reverseKey.split('/')
      if (rw === worldId) return rp ?? null
    }
  }
  return null
}

function selectedPortalIdFor(side: 'left' | 'right'): string | null {
  const key = side === 'left' ? selectedLeftKey.value : selectedRightKey.value
  const wid = side === 'left' ? leftWorldId.value : rightWorldId.value
  if (!key || !key.startsWith(`${wid}/`)) return null
  return key.slice(wid.length + 1)
}

function selectEndpoint(side: 'left' | 'right', worldId: string, portalId: string) {
  const entry = view.value.entries.find(e => e.worldId === worldId && e.endpoint.id === portalId)
  if (!entry || !entry.live) {
    message.warning('该入口所属世界未运行，需两端同时运行后再配对')
    return
  }
  const key = entry.value
  if (side === 'left') {
    selectedLeftKey.value = selectedLeftKey.value === key ? null : key
    if (selectedRightEntry.value?.worldId === worldId) selectedRightKey.value = null
  }
  else {
    selectedRightKey.value = selectedRightKey.value === key ? null : key
    if (selectedLeftEntry.value?.worldId === worldId) selectedLeftKey.value = null
  }
  pairError.value = ''
}

function selectEndpointInTopo(worldId: string, portalId: string) {
  const entry = view.value.entries.find(e => e.worldId === worldId && e.endpoint.id === portalId)
  if (!entry || !entry.live) {
    message.warning('该入口所属世界未运行，需两端同时运行后再配对')
    return
  }
  if (selectedLeftKey.value === entry.value) {
    selectedLeftKey.value = null
    return
  }
  if (selectedRightKey.value === entry.value) {
    selectedRightKey.value = null
    return
  }
  if (!selectedLeftEntry.value || selectedLeftEntry.value.worldId === worldId) {
    selectedLeftKey.value = entry.value
    if (selectedRightEntry.value?.worldId === worldId) selectedRightKey.value = null
  }
  else {
    selectedRightKey.value = entry.value
  }
  pairError.value = ''
}

function handleMapSelectPortal(side: 'left' | 'right', worldId: string, landmark: EnrichedMapLandmark) {
  if (!landmark.portalId) return
  selectEndpoint(side, worldId, landmark.portalId)
}

async function fetchWorldMap(worldId: string) {
  if (disposed || !props.instanceId || !worldId || !canViewMap.value) return
  try {
    const { data } = await apiMap.getWorldMap(props.instanceId, worldId)
    if (disposed) return
    const prev = worldMaps.value[worldId]?.exportedAt
    worldMaps.value = { ...worldMaps.value, [worldId]: data }
    if (data.status === 'ready' && (!prev || prev !== data.exportedAt)) {
      mapImageVersions.value = { ...mapImageVersions.value, [worldId]: Date.now() }
    }
    syncMapPolling()
  }
  catch {
    // 单个世界地图加载失败时自然降级为入口卡片列表
  }
}

function syncMapPolling() {
  const needPoll = Object.values(worldMaps.value).some(item => shouldPoll(item.status))
  if (needPoll && !pollTimer) {
    pollTimer = setInterval(() => {
      for (const [wid, dto] of Object.entries(worldMaps.value)) {
        if (shouldPoll(dto.status)) void fetchWorldMap(wid)
      }
    }, 1500)
  }
  else if (!needPoll && pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

async function triggerMapGenerate(worldId: string) {
  if (!canGenerateMap.value || mapGenerating.value[worldId]) return
  mapGenerating.value = { ...mapGenerating.value, [worldId]: true }
  try {
    const { data } = await apiMap.refreshWorldMap({ instanceId: props.instanceId, worldId, force: false })
    worldMaps.value = { ...worldMaps.value, [worldId]: data }
    syncMapPolling()
    message.success('已开始生成地形图，生成期间仍可直接点击下方入口配对')
  }
  catch (cause) {
    message.error(apiErrorMessage(cause, '生成地形图失败，请确认目标世界正在运行'))
  }
  finally {
    mapGenerating.value = { ...mapGenerating.value, [worldId]: false }
  }
}

watch([() => props.instanceId, leftWorldId, rightWorldId, canViewMap], () => {
  if (!canViewMap.value) return
  if (leftWorldId.value) void fetchWorldMap(leftWorldId.value)
  if (rightWorldId.value && rightWorldId.value !== leftWorldId.value) void fetchWorldMap(rightWorldId.value)
}, { immediate: true })

async function savePair() {
  const from = selectedLeftEntry.value
  const to = selectedRightEntry.value
  if (!canSubmitPair.value || !from || !to) return
  saving.value = true
  pairError.value = ''
  try {
    const { data } = await apiWorld.pair({ instanceId: props.instanceId, from: from.endpoint, to: to.endpoint })
    emit('observed', data)
    selectedLeftKey.value = null
    selectedRightKey.value = null
    message.success(`双向入口已确认并保存：${from.label} ↔ ${to.label}`)
  }
  catch (cause) {
    pairError.value = apiErrorMessage(cause, '配对未确认')
    if (cause && typeof cause === 'object' && 'code' in cause
      && (cause.code === ErrorCode.INSTANCE_CONTENT_BUSY || cause.code === ErrorCode.WORLD_PORTAL_PERSISTENCE_FAILED)) {
      return
    }
    emit('refresh')
    selectedLeftKey.value = null
    selectedRightKey.value = null
  }
  finally {
    saving.value = false
  }
}

async function executeUnpair() {
  const pending = pendingUnpair.value
  if (!pending || !canWrite.value || saving.value) return
  saving.value = true
  unpairError.value = ''
  try {
    const { data } = await apiWorld.unpair(pending.body)
    emit('observed', data)
    pendingUnpair.value = null
    message.success('入口配对已取消并保存')
  }
  catch (cause) {
    unpairError.value = apiErrorMessage(cause, '取消配对失败')
    emit('refresh')
  }
  finally {
    saving.value = false
  }
}

function requestUnpair(route: (typeof view.value.routes)[number]) {
  if (!canWrite.value || saving.value || !route.bothLive || !route.peerEndpoint) return
  pendingUnpair.value = {
    body: { instanceId: props.instanceId, from: route.endpoint, to: route.peerEndpoint },
    label: `${route.label} ↔ ${route.route}`,
  }
  void executeUnpair()
}

function entryTagType(entry: (typeof view.value.entries)[number]): 'success' | 'warning' | 'default' {
  if (entry.state.includes('离线') || entry.state === '上次记录') return 'default'
  if (entry.reciprocal) return 'success'
  return 'warning'
}

// ==================== 分列连线拓扑几何计算 ====================
const TOPO_COL_WIDTH = 220
const TOPO_COL_GAP = 108
const TOPO_HEADER_H = 40
const TOPO_HEADER_GAP = 10
const TOPO_CARD_H = 54
const TOPO_CARD_GAP = 10
const TOPO_PAD_X = 20
const TOPO_PAD_BOTTOM = 20

interface TopoNodeItem {
  entry: (typeof view.value.entries)[number]
  x: number
  y: number
  colIndex: number
  leftAnchor: { x: number, y: number }
  rightAnchor: { x: number, y: number }
}

interface TopoEdgeItem {
  id: string
  kind: 'reciprocal' | 'oneway'
  fromKey: string
  toKey: string
  label: string
  color: string
  dashed: boolean
  isCross: boolean
  path: string
  midX: number
  midY: number
}

function buildTopoEdgeGeometry(
  a: TopoNodeItem,
  b: TopoNodeItem,
  crossIndex: number,
  crossCount: number,
  colTop: number,
): { isCross: boolean, path: string, midX: number, midY: number } {
  const colSpan = Math.abs(b.colIndex - a.colIndex)
  const fromToRight = a.colIndex <= b.colIndex
  const start = fromToRight ? a.rightAnchor : a.leftAnchor
  const end = fromToRight ? b.leftAnchor : b.rightAnchor

  // 相邻列（或同列异常）：使用列间通道三次贝塞尔曲线
  if (colSpan <= 1) {
    if (colSpan === 0) {
      const rx = start.x + 36
      const midY = (start.y + end.y) / 2
      return {
        isCross: false,
        path: `M${start.x},${start.y} C${rx},${start.y} ${rx},${end.y} ${end.x},${end.y}`,
        midX: rx,
        midY,
      }
    }
    const span = Math.abs(end.x - start.x)
    const bend = Math.max(40, span * 0.44)
    const c1x = fromToRight ? start.x + bend : start.x - bend
    const c2x = fromToRight ? end.x - bend : end.x + bend
    return {
      isCross: false,
      path: `M${start.x},${start.y} C${c1x},${start.y} ${c2x},${end.y} ${end.x},${end.y}`,
      midX: (start.x + end.x) / 2,
      midY: (start.y + end.y) / 2,
    }
  }

  // 跨列（跨越 2+ 列）：走顶部专用走廊，绝不穿堂压盖中间列标题或卡片
  const dir = fromToRight ? 1 : -1
  const lane = 20 + (crossIndex % 4) * 11
  const x1 = start.x + dir * lane
  const x2 = end.x - dir * lane
  const usableTop = Math.max(12, colTop - 10)
  const step = crossCount > 1 ? Math.min(14, (usableTop - 12) / (crossCount - 1)) : 0
  const arcY = Math.round((12 + crossIndex * step) * 10) / 10
  const r = 8

  const path = [
    `M${start.x},${start.y}`,
    `L${x1 - dir * r},${start.y}`,
    `Q${x1},${start.y} ${x1},${start.y - r}`,
    `L${x1},${arcY + r}`,
    `Q${x1},${arcY} ${x1 + dir * r},${arcY}`,
    `L${x2 - dir * r},${arcY}`,
    `Q${x2},${arcY} ${x2},${arcY + r}`,
    `L${x2},${end.y - r}`,
    `Q${x2},${end.y} ${x2 + dir * r},${end.y}`,
    `L${end.x},${end.y}`,
  ].join(' ')

  return {
    isCross: true,
    path,
    midX: (x1 + x2) / 2,
    midY: arcY,
  }
}

const topoLayout = computed(() => {
  const indexMap = new Map<string, { colIndex: number, rowIndex: number }>()
  view.value.worlds.forEach((world, colIndex) => {
    world.entries.forEach((entry, rowIndex) => {
      indexMap.set(entry.value, { colIndex, rowIndex })
    })
  })

  const rawRelations: Array<{
    id: string
    kind: 'reciprocal' | 'oneway'
    fromKey: string
    toKey: string
    label: string
    color: string
    dashed: boolean
  }> = []

  if (topoFilter.value !== 'oneway') {
    for (const route of view.value.routes) {
      if (!route.reverseKey || !indexMap.has(route.value) || !indexMap.has(route.reverseKey)) continue
      const offline = route.state.includes('离线')
      rawRelations.push({
        id: route.value,
        kind: 'reciprocal',
        fromKey: route.value,
        toKey: route.reverseKey,
        label: route.state,
        color: offline ? '#94a3b8' : '#10b981',
        dashed: offline,
      })
    }
  }

  if (topoFilter.value !== 'reciprocal') {
    for (const entry of view.value.oneWayRoutes) {
      if (!entry.peerWorldId || !entry.peerPortalId) continue
      const toKey = `${entry.peerWorldId}/${entry.peerPortalId}`
      if (!indexMap.has(entry.value) || !indexMap.has(toKey)) continue
      rawRelations.push({
        id: `oneway:${entry.value}`,
        kind: 'oneway',
        fromKey: entry.value,
        toKey,
        label: `${entry.state}（单向）`,
        color: '#f97316',
        dashed: true,
      })
    }
  }

  const hasDraft = Boolean(
    selectedLeftKey.value
    && selectedRightKey.value
    && indexMap.has(selectedLeftKey.value)
    && indexMap.has(selectedRightKey.value),
  )

  let crossCount = rawRelations.filter((rel) => {
    const a = indexMap.get(rel.fromKey)!
    const b = indexMap.get(rel.toKey)!
    return Math.abs(b.colIndex - a.colIndex) > 1
  }).length
  if (hasDraft) {
    const a = indexMap.get(selectedLeftKey.value!)!
    const b = indexMap.get(selectedRightKey.value!)!
    if (Math.abs(b.colIndex - a.colIndex) > 1) crossCount += 1
  }

  const colTop = crossCount > 0 ? Math.min(140, 26 + crossCount * 15) : 16

  const cols = view.value.worlds.map((world, colIndex) => {
    const x = TOPO_PAD_X + colIndex * (TOPO_COL_WIDTH + TOPO_COL_GAP)
    const nodes: TopoNodeItem[] = world.entries.map((entry, rowIndex) => {
      const y = colTop + TOPO_HEADER_H + TOPO_HEADER_GAP + rowIndex * (TOPO_CARD_H + TOPO_CARD_GAP)
      return {
        entry,
        x,
        y,
        colIndex,
        leftAnchor: { x, y: y + TOPO_CARD_H / 2 },
        rightAnchor: { x: x + TOPO_COL_WIDTH, y: y + TOPO_CARD_H / 2 },
      }
    })
    return { world, x, colIndex, nodes }
  })

  const nodeMap = new Map(cols.flatMap(col => col.nodes.map(node => [node.entry.value, node] as const)))
  const maxRows = Math.max(1, ...cols.map(col => col.nodes.length))
  const width = Math.max(
    520,
    TOPO_PAD_X * 2 + cols.length * TOPO_COL_WIDTH + Math.max(0, cols.length - 1) * TOPO_COL_GAP,
  )
  const height = colTop + TOPO_HEADER_H + TOPO_HEADER_GAP + maxRows * TOPO_CARD_H + Math.max(0, maxRows - 1) * TOPO_CARD_GAP + TOPO_PAD_BOTTOM

  let crossIdx = 0
  const edges: TopoEdgeItem[] = rawRelations.map((rel) => {
    const a = nodeMap.get(rel.fromKey)!
    const b = nodeMap.get(rel.toKey)!
    const isCross = Math.abs(b.colIndex - a.colIndex) > 1
    const geom = buildTopoEdgeGeometry(a, b, isCross ? crossIdx++ : 0, crossCount, colTop)
    return {
      ...rel,
      ...geom,
    }
  })

  let draftEdge: { path: string, midX: number, midY: number } | null = null
  if (hasDraft) {
    const a = nodeMap.get(selectedLeftKey.value!)!
    const b = nodeMap.get(selectedRightKey.value!)!
    const isCross = Math.abs(b.colIndex - a.colIndex) > 1
    draftEdge = buildTopoEdgeGeometry(a, b, isCross ? crossIdx : 0, crossCount, colTop)
  }

  return { cols, colTop, width, height, edges, draftEdge }
})

const hasTopoFocus = computed(() =>
  Boolean(hoveredRouteValue.value || hoveredEndpointKey.value || selectedLeftKey.value || selectedRightKey.value),
)

function isEdgeHighlighted(edge: TopoEdgeItem): boolean {
  if (hoveredRouteValue.value === edge.id) return true
  const keys = [hoveredEndpointKey.value, selectedLeftKey.value, selectedRightKey.value]
  return keys.some(key => key && (edge.fromKey === key || edge.toKey === key))
}

const activeHoveredEdge = computed(() =>
  hoveredRouteValue.value ? topoLayout.value.edges.find(e => e.id === hoveredRouteValue.value) ?? null : null,
)

onBeforeUnmount(() => {
  disposed = true
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
})
</script>

<template>
  <div :class="mode === 'maps' ? 'flex flex-col gap-3 lg:min-h-0 lg:flex-1' : 'space-y-3'">
    <!-- 顶部路线总览卡片 -->
    <NCard size="small" class="shrink-0">
      <div class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2">
            <h2 class="text-base font-medium">
              跨世界入口配对
            </h2>
            <NTag size="small" :bordered="false" type="success">
              {{ view.routes.length }} 组双向已配对
            </NTag>
            <NTag v-if="view.unpairedCount" size="small" :bordered="false" type="warning">
              {{ view.unpairedCount }} 个待配对
            </NTag>
            <NTag v-if="view.oneWayRoutes.length" size="small" :bordered="false" type="error">
              {{ view.oneWayRoutes.length }} 个单向异常
            </NTag>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <div class="inline-flex rounded-md border border-border bg-muted/30 p-0.5">
              <NButton size="tiny" :type="mode === 'maps' ? 'primary' : 'default'" :quaternary="mode !== 'maps'" @click="mode = 'maps'">
                双地图并排配对
              </NButton>
              <NButton size="tiny" :type="mode === 'topo' ? 'primary' : 'default'" :quaternary="mode !== 'topo'" @click="mode = 'topo'">
                分列连线拓扑
              </NButton>
            </div>
            <NButton size="small" :loading="reading" :disabled="reading || saving" @click="emit('refresh', true)">
              <template #icon><FaIcon name="i-lucide:refresh-cw" /></template>
              刷新入口
            </NButton>
          </div>
        </div>

        <NAlert v-if="pendingUnpair && unpairError" type="error" :title="`取消配对失败：${pendingUnpair.label}`">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span>{{ unpairError }}</span>
            <NButton size="small" type="error" secondary :loading="saving" :disabled="reading || saving" @click="executeUnpair">
              重试取消
            </NButton>
          </div>
        </NAlert>

        <NAlert v-if="error" type="warning" :bordered="false">
          {{ error }}
        </NAlert>

        <div v-if="reading && !view.worlds.length" class="flex min-h-24 items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
          <NSpin size="small" />
          正在读取各世界入口…
        </div>

        <!-- 已配对双向路线胶囊 -->
        <div v-else-if="view.routes.length" class="flex max-h-24 flex-wrap gap-2 overflow-y-auto pr-1" aria-label="已设定的入口路线">
          <div
            v-for="route in view.routes"
            :key="route.value"
            class="inline-flex flex-wrap items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition"
            :class="hoveredRouteValue === route.value ? 'border-primary bg-primary/10' : 'border-border bg-muted/20'"
            @mouseenter="hoveredRouteValue = route.value"
            @mouseleave="hoveredRouteValue = null"
          >
            <span class="font-medium">{{ route.label }}</span>
            <span class="text-muted-foreground" aria-label="双向">↔</span>
            <span class="font-medium">{{ route.route }}</span>
            <NTag size="tiny" round :bordered="false" :type="route.state.includes('离线') ? 'warning' : 'success'">
              {{ route.state }}
            </NTag>
            <NPopconfirm
              v-if="canWrite"
              :disabled="!route.bothLive || reading || saving"
              @positive-click="requestUnpair(route)"
            >
              <template #trigger>
                <NButton
                  size="tiny"
                  secondary
                  :loading="saving && pendingUnpair?.body.from.id === route.endpoint.id && pendingUnpair?.body.from.worldId === route.endpoint.worldId"
                  :disabled="!route.bothLive || reading || saving"
                >
                  取消配对
                </NButton>
              </template>
              <span>确定取消 {{ route.label }} ↔ {{ route.route }} 的配对？地图中的入口会保留。</span>
            </NPopconfirm>
            <span v-if="canWrite && !route.bothLive" class="text-[11px] text-muted-foreground">两端运行后可取消</span>
          </div>
        </div>

        <p v-else-if="view.worlds.length" class="text-xs text-muted-foreground">
          暂无已配对的双向入口，请在下方点选两个不同世界的入口建立配对。
        </p>
      </div>
    </NCard>

    <!-- 配对暂存与确认操作条（写入权限可见） -->
    <NCard v-if="canWrite && view.worlds.length" size="small" class="shrink-0">
      <div class="space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-3 text-xs">
          <div class="flex flex-wrap items-center gap-2">
            <span
              class="rounded-md border px-2.5 py-1"
              :class="selectedLeftEntry ? 'border-primary bg-primary/10 font-medium' : 'border-dashed border-border text-muted-foreground'"
            >
              {{ selectedLeftEntry ? selectedLeftEntry.label : '1. 点选出发入口' }}
            </span>
            <span class="font-semibold text-muted-foreground">↔</span>
            <span
              class="rounded-md border px-2.5 py-1"
              :class="selectedRightEntry ? 'border-amber-500 bg-amber-500/10 font-medium' : 'border-dashed border-border text-muted-foreground'"
            >
              {{ selectedRightEntry ? selectedRightEntry.label : '2. 点选返回入口' }}
            </span>
            <span v-if="!canPair" class="text-muted-foreground">
              至少需要两个运行中的世界同时存在入口才可配对
            </span>
          </div>

          <div class="flex items-center gap-2">
            <NButton
              v-if="selectedLeftKey || selectedRightKey"
              size="small"
              :disabled="saving"
              @click="selectedLeftKey = null; selectedRightKey = null; pairError = ''"
            >
              清空选择
            </NButton>
            <NPopconfirm v-if="pairOverwriteText && canSubmitPair" @positive-click="savePair">
              <template #trigger>
                <NButton
                  type="primary"
                  size="small"
                  :loading="saving"
                >
                  确认双向配对并保存
                </NButton>
              </template>
              <span>{{ pairOverwriteText }}</span>
            </NPopconfirm>
            <NButton
              v-else
              type="primary"
              size="small"
              :loading="saving"
              :disabled="!canSubmitPair"
              @click="savePair"
            >
              确认双向配对并保存
            </NButton>
          </div>
        </div>

        <NAlert v-if="pairError" type="error" :bordered="false">
          {{ pairError }}
        </NAlert>
      </div>
    </NCard>

    <NEmpty v-if="!reading && !view.worlds.length" size="small" description="暂无入口数据" class="py-12" />

    <!-- 模式 1：双地图并排点选配对 -->
    <div v-else-if="mode === 'maps'" class="grid grid-cols-1 gap-3 lg:min-h-0 lg:flex-1 lg:grid-cols-2 lg:auto-rows-fr">
      <NCard
        v-for="panel in ([
          { side: 'left' as const, label: '出发世界', worldId: leftWorldId, world: leftWorld, accent: 'bg-primary' },
          { side: 'right' as const, label: '目标世界', worldId: rightWorldId, world: rightWorld, accent: 'bg-amber-500' },
        ])"
        :key="panel.side"
        size="small"
        class="flex flex-col"
        content-class="flex min-h-0 flex-1 flex-col"
      >
        <div class="flex min-h-0 flex-1 flex-col gap-2.5">
          <!-- 世界选择器 + 入口快捷编号芯片 -->
          <div class="flex shrink-0 flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <span class="size-2 shrink-0 rounded-full" :class="panel.accent" />
              <NSelect
                :value="panel.worldId"
                size="small"
                :aria-label="panel.label"
                :options="worldSelectOptions"
                class="w-40"
                @update:value="changeSideWorld(panel.side, $event)"
              />
            </div>

            <div class="flex flex-wrap items-center gap-1">
              <NButton
                v-for="entry in panel.world?.entries ?? []"
                :key="entry.value"
                size="tiny"
                :type="selectedPortalIdFor(panel.side) === entry.endpoint.id ? 'primary' : entry.reciprocal ? 'success' : 'warning'"
                :secondary="selectedPortalIdFor(panel.side) !== entry.endpoint.id"
                :disabled="!entry.live"
                @mouseenter="hoveredEndpointKey = entry.value"
                @mouseleave="hoveredEndpointKey = null"
                @click="selectEndpoint(panel.side, panel.worldId, entry.endpoint.id)"
              >
                #{{ entry.endpoint.id }}
              </NButton>
            </div>
          </div>

          <!-- 有可用地图：直接交互点选洞口 -->
          <InteractiveWorldMap
            v-if="canViewMap && worldMaps[panel.worldId]?.imagePath && worldMaps[panel.worldId]?.width && worldMaps[panel.worldId]?.height"
            mode="pair-pick"
            height-class="h-[min(56vh,460px)] min-h-[360px] lg:h-auto lg:min-h-[420px] lg:flex-1"
            :image-url="mapUrlFor(panel.worldId)"
            :map-width="worldMaps[panel.worldId]!.width!"
            :map-height="worldMaps[panel.worldId]!.height!"
            :world-kind="panel.world?.kind === 'caves' ? 'caves' : 'surface'"
            :world-name="panel.world?.displayName"
            :landmarks="enrichedLandmarksFor(panel.worldId)"
            :legacy-mode="(worldMaps[panel.worldId]?.renderVersion ?? 1) < 2"
            :flip-x="flipXFor(panel.worldId)"
            :selected-portal-id="selectedPortalIdFor(panel.side)"
            :highlighted-portal-id="highlightedPortalIdFor(panel.worldId)"
            @select-portal="handleMapSelectPortal(panel.side, panel.worldId, $event)"
            @hover-portal="hoveredEndpointKey = $event ? `${panel.worldId}/${$event}` : null"
          />

          <!-- 无地图或地图生成中：清爽的入口卡片列表 + 一键生成地图引导 -->
          <div v-else class="flex min-h-[260px] flex-1 flex-col justify-between gap-3 rounded-lg border border-dashed border-border bg-muted/15 p-3 lg:min-h-[420px]">
            <div v-if="panel.world?.entries.length" class="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                v-for="entry in panel.world.entries"
                :key="entry.value"
                type="button"
                :disabled="!entry.live"
                class="flex items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left text-xs transition disabled:cursor-not-allowed disabled:opacity-50"
                :class="selectedPortalIdFor(panel.side) === entry.endpoint.id
                  ? 'border-primary bg-primary/10'
                  : 'border-border bg-card hover:border-primary/50'"
                @mouseenter="hoveredEndpointKey = entry.value"
                @mouseleave="hoveredEndpointKey = null"
                @click="selectEndpoint(panel.side, panel.worldId, entry.endpoint.id)"
              >
                <DstMapIcon :icon-key="entry.prefab === 'cave_exit' ? 'cave_exit' : 'cave_entrance'" :prefab="entry.prefab" :size="20" />
                <div class="min-w-0 flex-1">
                  <div class="flex items-center justify-between gap-1 font-medium">
                    <span class="truncate">{{ entry.label }}</span>
                    <NTag size="tiny" round :bordered="false" :type="entryTagType(entry)">
                      {{ entry.state }}
                    </NTag>
                  </div>
                  <div class="mt-0.5 truncate text-[11px] text-muted-foreground">
                    {{ entry.route ? `↔ ${entry.route}` : entry.prefabLabel }}
                  </div>
                </div>
              </button>
            </div>
            <NEmpty v-else size="small" :description="panel.world?.message || '该世界暂无入口记录'" class="my-auto" />

            <div v-if="canViewMap && canGenerateMap && panel.world?.live" class="flex items-center justify-between gap-2 border-t border-border pt-2 text-xs text-muted-foreground">
              <span>{{ worldMaps[panel.worldId]?.status === 'generating' ? '地形图生成中…' : '未生成该世界地形图，可直接点选上方入口配对' }}</span>
              <NButton
                size="tiny"
                secondary
                type="primary"
                :loading="Boolean(mapGenerating[panel.worldId]) || worldMaps[panel.worldId]?.status === 'generating'"
                @click="triggerMapGenerate(panel.worldId)"
              >
                生成地形图
              </NButton>
            </div>
          </div>
        </div>
      </NCard>
    </div>

    <!-- 模式 2：原生 HTML 卡片列 + 精准对齐底层 SVG 连线拓扑 -->
    <NCard v-else size="small">
      <div class="space-y-3">
        <!-- 顶部极简图例与路线过滤 -->
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="flex flex-wrap items-center gap-3 text-muted-foreground">
            <span class="inline-flex items-center gap-1.5">
              <span class="inline-block h-0.5 w-4 rounded bg-emerald-500" />
              双向配对
            </span>
            <span class="inline-flex items-center gap-1.5">
              <span class="inline-block h-0.5 w-4 border-t-2 border-dashed border-orange-500" />
              单向异常
            </span>
            <span class="inline-flex items-center gap-1.5">
              <span class="inline-block h-0.5 w-4 border-t-2 border-dashed border-slate-400" />
              离线
            </span>
            <span class="inline-flex items-center gap-1.5">
              <span class="inline-block h-0.5 w-4 border-t-2 border-dashed border-sky-400" />
              待确认
            </span>
          </div>

          <div class="inline-flex rounded-md border border-border bg-muted/30 p-0.5">
            <NButton size="tiny" :type="topoFilter === 'all' ? 'primary' : 'default'" :quaternary="topoFilter !== 'all'" @click="topoFilter = 'all'">
              全部
            </NButton>
            <NButton size="tiny" :type="topoFilter === 'reciprocal' ? 'primary' : 'default'" :quaternary="topoFilter !== 'reciprocal'" @click="topoFilter = 'reciprocal'">
              仅双向 ({{ view.routes.length }})
            </NButton>
            <NButton size="tiny" :type="topoFilter === 'oneway' ? 'primary' : 'default'" :quaternary="topoFilter !== 'oneway'" @click="topoFilter = 'oneway'">
              仅单向异常 ({{ view.oneWayRoutes.length }})
            </NButton>
          </div>
        </div>

        <div class="overflow-x-auto">
          <div
            class="relative mx-auto select-none"
            :style="{ width: `${topoLayout.width}px`, height: `${topoLayout.height}px` }"
            role="region"
            aria-label="多世界入口连线拓扑图"
          >
            <!-- 底层纯连线 SVG（仅画路线与箭头，不含暗色易失效的卡片文本） -->
            <svg
              :width="topoLayout.width"
              :height="topoLayout.height"
              :viewBox="`0 0 ${topoLayout.width} ${topoLayout.height}`"
              class="pointer-events-none absolute inset-0"
              aria-hidden="true"
            >
              <defs>
                <marker
                  id="topo-oneway-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 1 1 L 9 5 L 1 9 z" fill="#f97316" />
                </marker>
              </defs>

              <g
                v-for="edge in topoLayout.edges"
                :key="edge.id"
                class="pointer-events-auto cursor-pointer"
                @mouseenter="hoveredRouteValue = edge.id"
                @mouseleave="hoveredRouteValue = null"
              >
                <path :d="edge.path" fill="none" stroke="transparent" stroke-width="14" />
                <path
                  :d="edge.path"
                  fill="none"
                  :stroke="edge.color"
                  :stroke-width="isEdgeHighlighted(edge) ? 2.8 : 1.7"
                  :stroke-dasharray="edge.dashed ? '6 4' : undefined"
                  :stroke-linecap="'round'"
                  :marker-end="edge.kind === 'oneway' ? 'url(#topo-oneway-arrow)' : undefined"
                  :opacity="hasTopoFocus ? (isEdgeHighlighted(edge) ? 1 : 0.14) : 0.78"
                />
              </g>

              <!-- 待确认预配对虚线 -->
              <path
                v-if="topoLayout.draftEdge"
                :d="topoLayout.draftEdge.path"
                fill="none"
                stroke="#38bdf8"
                stroke-width="2.6"
                stroke-dasharray="7 5"
                stroke-linecap="round"
              />
            </svg>

            <!-- 仅在悬浮连线时显示唯一状态胶囊（避免堆满字块） -->
            <div
              v-if="activeHoveredEdge"
              class="pointer-events-none absolute z-20 -translate-x-1/2 -translate-y-1/2 rounded-full border border-border bg-card px-2.5 py-0.5 text-[11px] font-medium text-foreground shadow-sm"
              :style="{ left: `${activeHoveredEdge.midX}px`, top: `${activeHoveredEdge.midY}px` }"
            >
              {{ activeHoveredEdge.label }}
            </div>

            <!-- 上层原生 HTML 世界列与入口节点卡片 -->
            <template v-for="col in topoLayout.cols" :key="col.world.worldId">
              <div
                class="absolute flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3"
                :style="{
                  left: `${col.x}px`,
                  top: `${topoLayout.colTop}px`,
                  width: `${TOPO_COL_WIDTH}px`,
                  height: `${TOPO_HEADER_H}px`,
                }"
              >
                <span class="truncate text-xs font-semibold text-foreground">{{ col.world.displayName }}</span>
                <span class="shrink-0 text-[11px] text-muted-foreground">
                  {{ col.world.live ? `${col.world.totalCount} 入口` : (col.world.message || '离线') }}
                </span>
              </div>

              <button
                v-for="node in col.nodes"
                :key="node.entry.value"
                type="button"
                class="absolute z-10 flex items-center gap-2 rounded-lg border bg-card px-2.5 text-left transition"
                :class="[
                  !node.entry.live ? 'opacity-65' : '',
                  selectedLeftKey === node.entry.value || selectedRightKey === node.entry.value
                    ? 'border-sky-500 ring-1 ring-sky-500/40'
                    : hoveredEndpointKey === node.entry.value || highlightedPortalIdFor(node.entry.worldId) === node.entry.endpoint.id
                      ? 'border-emerald-500'
                      : 'border-border hover:border-primary/60',
                ]"
                :style="{
                  left: `${node.x}px`,
                  top: `${node.y}px`,
                  width: `${TOPO_COL_WIDTH}px`,
                  height: `${TOPO_CARD_H}px`,
                }"
                @mouseenter="hoveredEndpointKey = node.entry.value"
                @mouseleave="hoveredEndpointKey = null"
                @click="selectEndpointInTopo(node.entry.worldId, node.entry.endpoint.id)"
              >
                <DstMapIcon
                  :icon-key="node.entry.prefab === 'cave_exit' ? 'cave_exit' : 'cave_entrance'"
                  :prefab="node.entry.prefab"
                  :size="20"
                />
                <div class="min-w-0 flex-1">
                  <div class="flex items-center justify-between gap-1">
                    <span class="truncate text-xs font-medium text-foreground">{{ node.entry.label }}</span>
                    <NTag size="tiny" round :bordered="false" :type="entryTagType(node.entry)" class="shrink-0">
                      {{ node.entry.state }}
                    </NTag>
                  </div>
                  <div class="mt-0.5 truncate text-[11px] text-muted-foreground">
                    {{ node.entry.route ? `→ ${node.entry.route}` : node.entry.prefabLabel }}
                    <template v-if="node.entry.x !== undefined && node.entry.z !== undefined">
                      · ({{ node.entry.x }}, {{ node.entry.z }})
                    </template>
                  </div>
                </div>

                <span
                  v-if="col.colIndex > 0"
                  class="pointer-events-none absolute -left-1.5 top-1/2 size-2.5 -translate-y-1/2 rounded-full border-2 border-card"
                  :class="selectedLeftKey === node.entry.value || selectedRightKey === node.entry.value
                    ? 'bg-sky-400'
                    : node.entry.reciprocal ? 'bg-emerald-500' : node.entry.route ? 'bg-orange-500' : 'bg-amber-400'"
                />
                <span
                  v-if="col.colIndex < topoLayout.cols.length - 1"
                  class="pointer-events-none absolute -right-1.5 top-1/2 size-2.5 -translate-y-1/2 rounded-full border-2 border-card"
                  :class="selectedLeftKey === node.entry.value || selectedRightKey === node.entry.value
                    ? 'bg-sky-400'
                    : node.entry.reciprocal ? 'bg-emerald-500' : node.entry.route ? 'bg-orange-500' : 'bg-amber-400'"
                />
              </button>
            </template>
          </div>
        </div>
      </div>
    </NCard>
  </div>
</template>
