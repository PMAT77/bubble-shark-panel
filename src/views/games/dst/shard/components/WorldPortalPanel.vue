<script setup lang="ts">
import { computed, h, onActivated, onMounted, ref } from 'vue'
import { NAlert, NButton, NEmpty, NFormItem, NModal, NPopconfirm, NSelect, NSpin, NTag, useMessage } from 'naive-ui'
import type { SelectRenderLabel } from 'naive-ui'
import { ErrorCode } from '../../../../../../shared/constants/error-code'
import type { PortalUnpair, WorldPortalList } from '../../../../../../shared/contracts/world-management'
import apiWorld from '@/api/modules/world-config'
import { ROUTE_NAMES } from '@/navigation/game-routes'
import { apiErrorMessage } from '@/utils/apiErrorMessage'
import { describeWorldPortals } from '../worldPortalPresentation'

const props = defineProps<{ instanceId: string }>()
const emit = defineEmits<{ observed: [list: WorldPortalList] }>()
const router = useRouter()
const { auth: hasPermission } = useAppAuth()
const message = useMessage()
const inventory = ref<WorldPortalList>()
const reading = ref(false)
const saving = ref(false)
const editing = ref(false)
const error = ref('')
const pairError = ref('')
const unpairError = ref('')
const pendingUnpair = ref<{ body: PortalUnpair, label: string } | null>(null)
const left = ref<string | null>(null)
const right = ref<string | null>(null)
const view = computed(() => describeWorldPortals(inventory.value ?? { worlds: [] }))
const liveEntries = computed(() => view.value.entries.filter(entry => entry.live))
const canWrite = computed(() => hasPermission('world:write'))
const canPair = computed(() => canWrite.value && new Set(liveEntries.value.map(entry => entry.worldId)).size >= 2)
const first = computed(() => liveEntries.value.find(entry => entry.value === left.value))
const second = computed(() => liveEntries.value.find(entry => entry.value === right.value))
const returnOptions = computed(() => liveEntries.value.filter(entry => entry.worldId !== first.value?.worldId))

const renderPortalLabel: SelectRenderLabel = (option, selected) => {
  const label = typeof option.label === 'string' ? option.label : ''
  if (selected || !option.route || typeof option.state !== 'string') return label
  const paired = option.reciprocal === true
  const status = paired ? '已配对' : option.state
  return h('span', { class: 'flex min-w-0 items-center justify-between gap-2' }, [
    h('span', { class: 'truncate', title: label }, label),
    h(NTag, { size: 'tiny', round: true, bordered: false, type: paired ? 'success' : 'warning', class: 'shrink-0' }, () => status),
  ])
}

function observe(list: WorldPortalList) {
  inventory.value = list
  emit('observed', list)
}
async function refresh(clearPendingUnpair = false) {
  if (reading.value) return
  if (clearPendingUnpair) {
    pendingUnpair.value = null
    unpairError.value = ''
  }
  reading.value = true
  error.value = ''
  try { observe((await apiWorld.portals(props.instanceId)).data) }
  catch (cause) {
    inventory.value = undefined
    error.value = apiErrorMessage(cause, '读取入口失败')
  } finally { reading.value = false }
}

function refreshOnEntry() {
  const route = router.currentRoute.value
  if (route.name === ROUTE_NAMES.dstWorldSettings && route.params.instanceId === props.instanceId && !saving.value) {
    void refresh()
  }
}
onMounted(refreshOnEntry)
onActivated(refreshOnEntry)

function selectDeparture(value: string) {
  left.value = value
  if (first.value?.worldId === second.value?.worldId) right.value = null
}
function openPair(from: string | null = null) {
  if (!canPair.value || reading.value || saving.value) return
  left.value = from
  right.value = null
  pairError.value = ''
  editing.value = true
}
async function savePair() {
  const from = first.value
  const to = second.value
  if (!canPair.value || saving.value || !from || !to || from.worldId === to.worldId) return
  saving.value = true
  pairError.value = ''
  try {
    observe((await apiWorld.pair({ instanceId: props.instanceId, from: from.endpoint, to: to.endpoint })).data)
    editing.value = false
    message.success('双向入口已确认并保存')
  } catch (cause) {
    pairError.value = apiErrorMessage(cause, '配对未确认')
    if (cause && typeof cause === 'object' && 'code' in cause
      && (cause.code === ErrorCode.INSTANCE_CONTENT_BUSY || cause.code === ErrorCode.WORLD_PORTAL_PERSISTENCE_FAILED)) return
    await refresh()
    left.value = null
    right.value = null
  } finally { saving.value = false }
}

async function executeUnpair() {
  const pending = pendingUnpair.value
  if (!pending || !canWrite.value || saving.value) return
  saving.value = true
  unpairError.value = ''
  try {
    observe((await apiWorld.unpair(pending.body)).data)
    pendingUnpair.value = null
    message.success('入口配对已取消并保存')
  } catch (cause) {
    unpairError.value = apiErrorMessage(cause, '取消配对失败')
    await refresh()
  } finally { saving.value = false }
}

function requestUnpair(route: (typeof view.value.routes)[number]) {
  if (!canWrite.value || saving.value || !route.bothLive || !route.peerEndpoint) return
  pendingUnpair.value = {
    body: { instanceId: props.instanceId, from: route.endpoint, to: route.peerEndpoint },
    label: `${route.label} ↔ ${route.route}`,
  }
  void executeUnpair()
}
</script>

<template>
  <section class="portal-panel space-y-3">
    <header class="flex flex-wrap items-center justify-between gap-2">
      <h3 class="text-base font-medium">游戏内入口</h3>
      <div class="flex items-center gap-2">
        <NButton size="small" :loading="reading" :disabled="reading || saving" @click="refresh(true)">
          <template #icon><FaIcon name="i-lucide:refresh-cw" /></template>
          刷新入口
        </NButton>
        <NButton v-if="canPair" type="primary" size="small" :disabled="reading || saving" @click="openPair()">
          <template #icon><FaIcon name="i-lucide:link-2" /></template>
          配对入口
        </NButton>
      </div>
    </header>
    <NAlert v-if="pendingUnpair && unpairError" type="error" :title="`取消配对失败：${pendingUnpair.label}`">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span>{{ unpairError }}</span>
        <NButton size="small" type="error" secondary :loading="saving" :disabled="reading || saving" @click="executeUnpair">重试取消</NButton>
      </div>
    </NAlert>
    <NAlert v-if="error" type="warning">{{ error }}</NAlert>
    <div v-else-if="reading && !view.worlds.length" class="flex min-h-28 flex-col items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
      <NSpin size="small" />
      正在读取入口…
    </div>
    <NEmpty v-else-if="!view.worlds.length" size="small" description="暂无入口数据" class="min-h-28 justify-center" />
    <template v-else>
      <ul v-if="view.routes.length" aria-label="已设定的入口路线" class="portal-routes">
        <li v-for="route in view.routes" :key="route.value" class="portal-route flex flex-wrap items-center justify-between gap-x-2 gap-y-2 rounded-lg border border-border bg-muted/30 px-3 py-2">
          <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
            <span class="break-all">{{ route.label }}</span>
            <span class="text-muted-foreground" :aria-label="route.reciprocal ? '双向' : '前往'">{{ route.reciprocal ? '↔' : '→' }}</span>
            <span class="break-all">{{ route.route }}</span>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <NTag size="small" round :bordered="false" :type="route.state.includes('离线') ? 'warning' : 'success'">{{ route.state }}</NTag>
            <NPopconfirm v-if="canWrite" :disabled="!route.bothLive || reading || saving" @positive-click="requestUnpair(route)">
              <template #trigger>
                <NButton size="tiny" secondary :loading="saving && pendingUnpair?.body.from.id === route.endpoint.id && pendingUnpair?.body.from.worldId === route.endpoint.worldId"
                  :disabled="!route.bothLive || reading || saving">取消配对</NButton>
              </template>
              <span>确定取消 {{ route.label }} ↔ {{ route.route }} 的配对？地图中的入口会保留。</span>
            </NPopconfirm>
            <span v-if="canWrite && !route.bothLive" class="text-xs text-muted-foreground">两端运行后可取消</span>
          </div>
        </li>
      </ul>
      <NEmpty v-else size="small" description="暂无已配对的双向入口" class="min-h-20 justify-center" />
    </template>
    <NModal v-model:show="editing" preset="card" title="配对入口" class="max-w-[calc(100vw-2rem)]" style="width: 32rem" :closable="!saving" :mask-closable="!saving" :close-on-esc="!saving">
      <form @submit.prevent="savePair">
        <div class="grid gap-x-3 sm:grid-cols-2">
          <NFormItem label="出发入口">
            <NSelect :value="left" aria-label="出发入口" placeholder="选择出发入口" filterable :options="liveEntries" :render-label="renderPortalLabel" :disabled="saving" @update:value="selectDeparture" />
          </NFormItem>
          <NFormItem label="返回入口">
            <NSelect v-model:value="right" aria-label="返回入口" placeholder="选择返回入口" filterable :options="returnOptions" :render-label="renderPortalLabel" :disabled="saving || !first" />
          </NFormItem>
        </div>
        <NAlert v-if="first?.route || second?.route" type="warning" title="将重新配对已有入口" class="mb-3">
          <p v-if="first?.route">{{ first.label }} 目前通往 {{ first.route }}</p>
          <p v-if="second?.route">{{ second.label }} 目前通往 {{ second.route }}</p>
        </NAlert>
        <NAlert v-if="pairError" type="error" class="mb-3">{{ pairError }}</NAlert>
        <div class="flex justify-end gap-2">
          <NButton :disabled="saving" @click="editing = false">取消</NButton>
          <NButton attr-type="submit" type="primary" :loading="saving" :disabled="!first || !second || !canPair">配对并保存</NButton>
        </div>
      </form>
    </NModal>
  </section>
</template>

<style scoped>
.portal-panel {
  container-name: portal-panel;
  container-type: inline-size;
}

.portal-routes {
  display: grid;
  gap: 0.5rem;
}

.portal-routes {
  grid-template-columns: minmax(0, 1fr);
}

.portal-route {
  min-width: 0;
}

@container portal-panel (min-width: 40rem) {
  .portal-routes { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

@container portal-panel (min-width: 62rem) {
  .portal-routes { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}

@container portal-panel (min-width: 84rem) {
  .portal-routes { grid-template-columns: repeat(4, minmax(0, 1fr)); }
}

@container portal-panel (min-width: 106rem) {
  .portal-routes { grid-template-columns: repeat(5, minmax(0, 1fr)); }
}
</style>
