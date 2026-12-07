<script setup lang="ts">
import type { InstanceItem } from '@/api/modules/instance'
import type { ShardId } from '@/api/modules/shard'
import type { InstanceWorldOverview } from '@/api/modules/world-config'
import apiShard from '@/api/modules/shard'
import apiSystem from '@/api/modules/system'
import { NButton, NCard, NEmpty, NSpin, NTag } from 'naive-ui'
import { computed, onMounted, ref } from 'vue'
import { routeToDstWorldSettings } from '@/navigation/game-routes'
import { resolveShardDisplayStatus, statusTagType } from '@/constants/statusDictionary'
import { dstSeasonLabel } from '../../instanceCommandShortcuts'
import { isInstanceWorldReady, isStartupActive } from '../../startupPresentation'
import { trackStartupAccepted } from '../../composables/useInstanceStartup'

/** 世界运行时状态（P1：指令注入查询，实例未运行时 available=false） */
export interface InstanceWorldState {
  available: boolean
  cycles: number | null
  season: string | null
  daysInSeason: number | null
  message?: string
}

defineOptions({
  name: 'InstanceDetailWorldOverviewCard',
})

const props = defineProps<{
  instance: InstanceItem | null
  overview: InstanceWorldOverview | null
  error?: string
  worldState?: InstanceWorldState | null
  loading?: boolean
}>()

const emit = defineEmits<{
  refreshed: []
}>()

const router = useRouter()
const initCavesLoading = ref(false)
const startingShard = ref<ShardId | null>(null)
const isEmbeddedRuntime = ref(false)

onMounted(() => {
  void apiSystem.getRuntimeMeta().then((res) => {
    isEmbeddedRuntime.value = res.data.runtimeMode === 'embedded'
  }).catch(() => {})
})

/** 当前账号的权限判定；按钮级隐藏用，后端仍是唯一的安全边界 */
const { auth: hasPermission } = useAppAuth()
const canViewWorld = computed(() => hasPermission('world:read'))

const legacyShards = computed(() => props.overview?.source === 'legacy' ? props.overview.data : null)
const cavesShard = computed(() => legacyShards.value?.shards.find(shard => shard.id === 'caves') ?? null)

const cavesEnabled = computed(() => legacyShards.value?.clusterShardEnabled === true)
const masterReady = computed(() => !!props.instance && isInstanceWorldReady(props.instance))

function startDisabled(shard: ShardId) {
  const instance = props.instance
  const info = legacyShards.value?.shards.find(item => item.id === shard)
  return !instance || !info || !!startingShard.value || isStartupActive(instance.startup)
    || instance.status === 'installing' || instance.status === 'pending_install'
    || info?.containerStatus === 'running' || (shard === 'caves' && (!cavesEnabled.value || !masterReady.value))
}

async function startShard(shard: ShardId) {
  if (!props.instance || startDisabled(shard)) return
  startingShard.value = shard
  const startedAfter = Date.now() - 1000
  try {
    const response = await apiShard.startShard(props.instance.id, shard)
    trackStartupAccepted(props.instance.id, startedAfter, response.data.taskId)
    faToast.success(shard === 'master' ? '正在启动主世界' : '正在启动洞穴')
    emit('refreshed')
  }
  catch (error) { faToast.error(error instanceof Error ? error.message : '分片启动失败，请重试') }
  finally { startingShard.value = null }
}

const worldStateText = computed(() => {
  const ws = props.worldState
  if (!ws || !ws.available || ws.cycles === null) {
    return null
  }
  const dayText = `第 ${ws.cycles + 1} 天`
  const seasonText = ws.season
    ? `${dstSeasonLabel(ws.season)}${ws.daysInSeason !== null ? `（第 ${ws.daysInSeason + 1} 天）` : ''}`
    : ''
  return seasonText ? `${dayText} · ${seasonText}` : dayText
})

const worldCards = computed(() => {
  const startup = props.instance?.startup
  if (props.overview?.source === 'manifest') {
    return props.overview.data.worlds.map(world => {
      const snapshot = startup?.worlds?.[world.id]
      const descriptor = resolveShardDisplayStatus(world, snapshot)
      const connecting = snapshot?.state === 'loading' && startup?.phase === 'connecting' && startup.activeWorldId === world.id
      return {
        world, name: world.displayName,
        label: !world.enabled ? '已停用' : connecting ? (snapshot.masterConfirmation === 'unknown' ? '连接状态待确认' : '验证连接中') : descriptor.label,
        tone: world.enabled ? descriptor.tone : 'neutral' as const,
        legacyId: null,
        diagnosis: world.enabled ? snapshot?.diagnosis?.message : undefined,
      }
    })
  }
  return (legacyShards.value?.shards ?? []).map(world => {
    const snapshot = startup?.[world.id]
    const descriptor = resolveShardDisplayStatus(world, snapshot)
    return { world, name: world.isMaster ? '地上' : '洞穴', label: descriptor.label, tone: descriptor.tone,
      legacyId: world.id, diagnosis: snapshot?.diagnosis?.message }
  })
})

function presetLabel(preset: string | null | undefined) {
  if (!preset) {
    return '—'
  }
  const map: Record<string, string> = {
    SURVIVAL_TOGETHER: '标准生存',
    DST_CAVE: '洞穴',
    DST_CAVE_PLUS: '加强洞穴',
    COMPLETE_DARKNESS: '永久黑暗',
  }
  return map[preset] ?? preset
}

async function initCaves() {
  if (!props.instance || !legacyShards.value || initCavesLoading.value) {
    return
  }
  initCavesLoading.value = true
  try {
    await apiShard.initCaves(props.instance.id)
    faToast.success('洞穴已准备好')
    emit('refreshed')
  }
  catch (error) {
    faToast.error(error instanceof Error ? error.message : '洞穴初始化失败，请稍后重试')
  }
  finally {
    initCavesLoading.value = false
  }
}

function goWorldSettings() {
  if (props.instance) {
    router.push(routeToDstWorldSettings(props.instance.id))
  }
}
</script>

<template>
  <NCard size="small">
    <h2 class="mb-4 text-base font-medium">世界概览</h2>
    <NSpin v-if="loading && !overview" class="block mx-auto my-6" />
    <template v-else-if="instance && overview">
      <!--
        这一行始终占位：读数在刷新与轮询之间会短暂为空（实例未运行、查询失败或还没回来），
        用 v-if 把整行收掉会让卡片高度塌一下再弹回来。
      -->
      <p class="mb-3 text-sm text-muted-foreground">
        游戏进度：<span class="text-foreground">{{ worldStateText ?? '—' }}</span>
        <span v-if="worldState && !worldState.available && worldState.message" class="ml-1">{{ worldState.message }}</span>
      </p>

      <div class="world-overview-grid">
        <div
          v-for="view in worldCards"
          :key="view.world.id"
          class="rounded-lg border border-border p-3 space-y-2"
        >
          <div class="flex items-center justify-between gap-2">
            <h3 class="min-w-0 break-words text-sm font-medium">{{ view.name }}</h3>
            <div class="flex flex-wrap items-center justify-end gap-2">
              <NTag size="small" :bordered="false" :type="statusTagType(view.tone)" :title="view.diagnosis">
                {{ view.label }}
              </NTag>
              <NButton v-if="view.legacyId && hasPermission('instance:lifecycle')" size="tiny" secondary
                :loading="startingShard === view.legacyId" :disabled="startDisabled(view.legacyId)"
                :title="view.legacyId === 'caves' && !masterReady ? '请先启动主世界并等待就绪' : undefined"
                @click="startShard(view.legacyId)">
                启动{{ view.name }}
              </NButton>
            </div>
          </div>
          <dl class="text-sm text-muted-foreground space-y-1">
            <div class="flex justify-between gap-2">
              <dt>世界生成</dt>
              <dd>{{ view.world.worldGenerated ? '已生成' : '未生成' }}</dd>
            </div>
            <div class="flex justify-between gap-2">
              <dt>地图预设</dt>
              <dd class="min-w-0 break-words text-right">{{ presetLabel(view.world.worldgenPreset) }}</dd>
            </div>
            <div class="flex justify-between gap-2">
              <dt>游戏端口</dt>
              <dd>{{ view.world.serverPort ?? '—' }}</dd>
            </div>
          </dl>
        </div>
      </div>

      <p v-if="isEmbeddedRuntime && worldCards.some(v => v.world.serverPort != null)" class="mt-2 text-xs text-muted-foreground">
        单容器 bridge 模式需在 NAS 容器设置中映射以上 UDP 游戏端口（host 模式无需配置）。
      </p>

      <div v-if="overview.source === 'manifest'" class="mt-3 flex justify-end">
        <NButton size="tiny" secondary @click="goWorldSettings">世界设置</NButton>
      </div>
      <div v-else-if="!cavesEnabled" class="mt-3 rounded-md bg-muted/50 px-3 py-2.5 flex flex-wrap items-center justify-between gap-2">
        <span class="text-xs text-muted-foreground">未开启洞穴</span>
        <NButton v-if="canViewWorld" size="tiny" secondary @click="goWorldSettings">
          世界设置
        </NButton>
      </div>
      <div
        v-else-if="cavesEnabled && cavesShard && !cavesShard.configured"
        class="mt-3 rounded-md bg-muted/50 px-3 py-2.5 flex flex-wrap items-center justify-between gap-2"
      >
        <span class="text-sm text-muted-foreground">洞穴尚未准备好</span>
        <NButton size="tiny" type="primary" secondary :loading="initCavesLoading" @click="initCaves" v-if="hasPermission('world:write')">
          准备洞穴
        </NButton>
      </div>
    </template>
    <template v-else-if="instance">
      <!--
        「读取失败」与「没有权限」必须分开说：详情页只在有 world:read 时才去拉分片列表，
        没有权限时这里必然是空的——写成"请稍后重试"会让人一直点刷新。
      -->
      <NEmpty
        :description="canViewWorld ? error || '世界配置读取失败，请重试' : '无权查看世界配置'"
        size="small"
      />
    </template>
    <NEmpty v-else description="未找到实例" size="small" />
  </NCard>
</template>

<style scoped>
.world-overview-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr));
  gap: 12px;
}
</style>
