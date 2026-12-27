<script setup lang="ts">
import { computed, h, onMounted, reactive, ref } from 'vue'
import {
  NButton,
  NCard,
  NCheckbox,
  NDataTable,
  NEmpty,
  NInput,
  NPagination,
  NSelect,
  NSpace,
  NTag,
  useMessage,
} from 'naive-ui'
import type { DataTableColumns } from 'naive-ui'
import apiLobby, {
  type LobbyOwnInstanceStatusDto,
  type LobbyPlatform,
  type LobbyRegionItem,
  type LobbyRoomSummaryDto,
  type LobbySortBy,
  type LobbyTokenStatusDto,
  type LobbyTriFilter,
} from '@/api/modules/lobby'
import { isDesktopRouteName } from '@/views/desktop/desktop-routes'
import { apiErrorMessage } from '@/utils/apiErrorMessage'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import LobbyRoomDetailDrawer from './components/LobbyRoomDetailDrawer.vue'
import {
  formatLobbyCacheTime,
  formatLobbyMode,
  formatLobbyRegionShort,
  formatLobbySeason,
  LOBBY_MODE_OPTIONS,
  LOBBY_PLATFORM_OPTIONS,
  LOBBY_SEASON_OPTIONS,
  LOBBY_SORT_OPTIONS,
  normalizeLobbyDisplayTags,
} from './lobbyPresentation'

defineOptions({
  name: 'DstLobbyBrowser',
})

const route = useRoute()
const message = useMessage()
const isDesktopEmbedded = computed(() => isDesktopRouteName(route.name))

const regionsLoading = ref(false)
const roomsLoading = ref(false)
const regions = ref<LobbyRegionItem[]>([])
const loadError = ref('')

const filters = reactive({
  region: 'ap-east-1',
  platform: 'Steam' as LobbyPlatform,
  keyword: '',
  gameMode: 'all',
  season: 'all' as 'all' | 'autumn' | 'winter' | 'spring' | 'summer',
  hasPassword: 'all' as LobbyTriFilter,
  hasMods: 'all' as LobbyTriFilter,
  hasVacancy: false,
  hideEmpty: false,
  dedicatedOnly: false,
  onlyMine: false,
  sortBy: 'players_desc' as LobbySortBy,
  page: 1,
  pageSize: 20,
})

const items = ref<LobbyRoomSummaryDto[]>([])
const ownInstances = ref<LobbyOwnInstanceStatusDto[]>([])
const tokenStatus = ref<LobbyTokenStatusDto | null>(null)
const totalInRegion = ref(0)
const filteredTotal = ref(0)
const cachedAt = ref('')
const warnings = ref<string[]>([])

const drawerOpen = ref(false)
const selectedRoom = ref<LobbyRoomSummaryDto | null>(null)

const regionOptions = computed(() => [
  ...regions.value.map(item => ({ label: item.label, value: item.id })),
  { label: '全部常用大区（聚合）', value: 'all' },
])

let searchSeq = 0

async function loadRegions() {
  regionsLoading.value = true
  try {
    const { data } = await apiLobby.getLobbyRegions()
    regions.value = data.regions
    tokenStatus.value = data.tokenStatus
    if (data.defaultRegion && !regions.value.some(r => r.id === filters.region)) {
      filters.region = data.defaultRegion
    }
  }
  catch {
    // 大区列表兜底留空时仍可直接用默认 ap-east-1
  }
  finally {
    regionsLoading.value = false
  }
}

async function fetchRooms(options: { resetPage?: boolean, refresh?: boolean } = {}) {
  if (options.resetPage) {
    filters.page = 1
  }
  const seq = ++searchSeq
  roomsLoading.value = true
  loadError.value = ''
  try {
    const { data } = await apiLobby.searchLobbyRooms({
      region: filters.region,
      platform: filters.platform,
      keyword: filters.keyword.trim() || undefined,
      gameMode: filters.gameMode,
      season: filters.season,
      hasPassword: filters.hasPassword,
      hasMods: filters.hasMods,
      hasVacancy: filters.hasVacancy,
      hideEmpty: filters.hideEmpty,
      dedicatedOnly: filters.dedicatedOnly,
      onlyMine: filters.onlyMine,
      pinOwnFirst: true,
      sortBy: filters.sortBy,
      page: filters.page,
      pageSize: filters.pageSize,
      refresh: Boolean(options.refresh),
    })
    if (seq !== searchSeq) return
    items.value = data.items
    ownInstances.value = data.ownInstances
    tokenStatus.value = data.tokenStatus
    totalInRegion.value = data.totalInRegion
    filteredTotal.value = data.filteredTotal
    cachedAt.value = data.cachedAt
    warnings.value = data.warnings
    if (options.refresh && data.fromCache && data.refreshCooldownSec > 0) {
      message.info(`刚刷新过列表，请 ${data.refreshCooldownSec} 秒后再强刷`)
    }
  }
  catch (error) {
    if (seq !== searchSeq) return
    loadError.value = apiErrorMessage(error, '拉取 Klei 联机大厅失败，请检查网络或代理设置')
  }
  finally {
    if (seq === searchSeq) {
      roomsLoading.value = false
    }
  }
}

function openRoomDetail(room: LobbyRoomSummaryDto) {
  selectedRoom.value = room
  drawerOpen.value = true
}

function focusOwnInstance(entry: LobbyOwnInstanceStatusDto) {
  if (entry.foundInLobby && entry.matchedRowId) {
    const found = items.value.find(item => item.rowId === entry.matchedRowId)
    if (found) {
      openRoomDetail(found)
      return
    }
    filters.keyword = entry.clusterName
    filters.onlyMine = true
    void fetchRooms({ resetPage: true })
    return
  }
  message.info(`「${entry.clusterName}」暂未在当前大区搜到，可尝试切换至「全部常用大区」或检查实例日志中的大厅注册状态`)
}

async function handleCopyDirect(room: LobbyRoomSummaryDto) {
  if (!room.connectCommand) {
    message.warning('该房间未公布直连地址')
    return
  }
  try {
    await copyTextToClipboard(room.connectCommand)
    message.success(room.hasPassword
      ? '已复制直连指令（该房需密码，连接时请补充密码）'
      : '已复制直连指令')
  }
  catch {
    message.error('复制失败')
  }
}

function resetFilters() {
  filters.keyword = ''
  filters.gameMode = 'all'
  filters.season = 'all'
  filters.hasPassword = 'all'
  filters.hasMods = 'all'
  filters.hasVacancy = false
  filters.hideEmpty = false
  filters.dedicatedOnly = false
  filters.onlyMine = false
  filters.sortBy = 'players_desc'
  void fetchRooms({ resetPage: true })
}

const columns = computed<DataTableColumns<LobbyRoomSummaryDto>>(() => [
  {
    title: '房间名称',
    key: 'name',
    minWidth: 260,
    render(row) {
      const badges = []
      if (row.ownInstance) {
        badges.push(h(NTag, { size: 'tiny', type: 'warning', bordered: false }, { default: () => `我的服 · ${row.ownInstance!.instanceName}` }))
      }
      if (row.hasPassword) {
        badges.push(h(NTag, { size: 'tiny', bordered: false }, { default: () => '密码' }))
      }
      if (row.hasMods) {
        badges.push(h(NTag, { size: 'tiny', type: 'primary', bordered: false }, { default: () => 'Mod' }))
      }
      if (row.pvp) {
        badges.push(h(NTag, { size: 'tiny', type: 'error', bordered: false }, { default: () => 'PvP' }))
      }
      if (row.dedicated) {
        badges.push(h(NTag, { size: 'tiny', bordered: false }, { default: () => '专用服' }))
      }
      const displayTags = normalizeLobbyDisplayTags(row.tags, row)
      return h('div', { class: 'space-y-1 py-0.5' }, [
        h('div', { class: 'flex flex-wrap items-center gap-1.5' }, [
          h('span', { class: 'font-medium text-foreground dst-emoji-text break-all' }, row.name),
          ...badges,
        ]),
        displayTags.length > 0
          ? h('div', { class: 'flex flex-wrap gap-1 text-[11px] text-muted-foreground' },
              displayTags.slice(0, 4).map(tag => h('span', { class: 'rounded bg-muted/40 px-1.5 py-0.5' }, tag)))
          : null,
      ])
    },
  },
  {
    title: '模式 / 季节',
    key: 'mode',
    width: 150,
    render(row) {
      const seasonText = row.season ? formatLobbySeason(row.season) : '未知'
      const dayText = row.day !== null ? `第 ${row.day} 天` : ''
      return h('div', { class: 'text-xs' }, [
        h('div', { class: 'font-medium text-foreground' }, formatLobbyMode(row.mode, row.intent)),
        h('div', { class: 'text-muted-foreground' }, [seasonText, dayText].filter(Boolean).join(' · ')),
      ])
    },
  },
  {
    title: '人数',
    key: 'connected',
    width: 96,
    render(row) {
      const full = row.maxConnections > 0 && row.connected >= row.maxConnections
      return h(
        NTag,
        { size: 'small', bordered: false, type: full ? 'error' : row.connected > 0 ? 'success' : 'default' },
        { default: () => `${row.connected} / ${row.maxConnections}` },
      )
    },
  },
  {
    title: '大区',
    key: 'region',
    width: 96,
    render(row) {
      return h('span', { class: 'text-xs text-muted-foreground', title: row.region }, formatLobbyRegionShort(row.region))
    },
  },
  {
    title: '操作',
    key: 'actions',
    width: 144,
    render(row) {
      return h(NSpace, { size: 'small' }, {
        default: () => [
          h(NButton, {
            size: 'tiny',
            type: 'primary',
            secondary: true,
            onClick: (event: MouseEvent) => {
              event.stopPropagation()
              openRoomDetail(row)
            },
          }, { default: () => '详情' }),
          h(NButton, {
            size: 'tiny',
            secondary: true,
            disabled: !row.connectCommand,
            onClick: (event: MouseEvent) => {
              event.stopPropagation()
              void handleCopyDirect(row)
            },
          }, { default: () => '直连' }),
        ],
      })
    },
  },
])

function rowProps(row: LobbyRoomSummaryDto) {
  return {
    style: 'cursor: pointer',
    onClick: () => openRoomDetail(row),
  }
}

onMounted(async () => {
  await loadRegions()
  await fetchRooms()
})
</script>

<template>
  <FaPageMain :class="isDesktopEmbedded ? '!m-0' : ''">
    <template v-if="!isDesktopEmbedded" #title>
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-2">
          <h1 class="text-lg font-semibold">
            Klei 联机大厅
          </h1>
          <NTag v-if="totalInRegion > 0" size="small" :bordered="false">
            共 {{ totalInRegion }} 个房间
          </NTag>
        </div>

        <div class="flex items-center gap-2 text-xs text-muted-foreground">
          <span v-if="cachedAt">更新于 {{ formatLobbyCacheTime(cachedAt) }}</span>
          <NButton size="small" secondary :loading="roomsLoading" @click="fetchRooms({ refresh: true })">
            <template #icon><FaIcon name="i-lucide:refresh-cw" /></template>
            刷新大厅
          </NButton>
        </div>
      </div>
    </template>

    <div class="space-y-4">
      <!-- 桌面端紧凑顶栏 -->
      <div v-if="isDesktopEmbedded" class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <h2 class="text-base font-semibold">
            Klei 联机大厅
          </h2>
          <NTag v-if="totalInRegion > 0" size="small" :bordered="false">
            {{ totalInRegion }} 个房间
          </NTag>
        </div>
        <div class="flex items-center gap-2 text-xs text-muted-foreground">
          <span v-if="cachedAt">更新于 {{ formatLobbyCacheTime(cachedAt) }}</span>
          <NButton size="small" secondary :loading="roomsLoading" @click="fetchRooms({ refresh: true })">
            <template #icon><FaIcon name="i-lucide:refresh-cw" /></template>
            刷新大厅
          </NButton>
        </div>
      </div>

      <!-- 本面板公开服核验胶囊条（仅存在运行中或命中的公开实例时显示） -->
      <div
        v-if="ownInstances.length > 0"
        class="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card/70 px-3 py-2 text-xs"
      >
        <span class="font-medium text-muted-foreground">本面板公开服核验</span>
        <button
          v-for="inst in ownInstances"
          :key="inst.instanceId"
          type="button"
          class="inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 transition-colors"
          :class="inst.foundInLobby
            ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-400 hover:bg-emerald-500/20'
            : 'border-amber-500/35 bg-amber-500/10 text-amber-400 hover:bg-amber-500/20'"
          @click="focusOwnInstance(inst)"
        >
          <span
            class="size-1.5 rounded-full"
            :class="inst.foundInLobby ? 'bg-emerald-400' : 'bg-amber-400'"
          />
          <span class="max-w-44 truncate font-medium">{{ inst.clusterName }}</span>
          <span>{{ inst.foundInLobby ? '已上大厅' : '当前区未搜到' }}</span>
        </button>
      </div>

      <!-- 检索与筛选条 -->
      <NCard size="small">
        <div class="space-y-3">
          <!-- 第一行：搜索主行（关键词 + 大区 + 平台 + 操作按钮） -->
          <div class="flex flex-wrap items-center gap-2.5">
            <NInput
              v-model:value="filters.keyword"
              size="small"
              clearable
              placeholder="搜索房间名、房主、标签或 IP:端口"
              class="min-w-60 flex-1"
              @keyup.enter="fetchRooms({ resetPage: true })"
              @clear="fetchRooms({ resetPage: true })"
            />
            <NSelect
              v-model:value="filters.region"
              size="small"
              class="w-48 shrink-0"
              :loading="regionsLoading"
              :options="regionOptions"
              @update:value="fetchRooms({ resetPage: true })"
            />
            <NSelect
              v-model:value="filters.platform"
              size="small"
              class="w-28 shrink-0"
              :options="LOBBY_PLATFORM_OPTIONS"
              @update:value="fetchRooms({ resetPage: true })"
            />
            <div class="flex shrink-0 items-center gap-2">
              <NButton size="small" type="primary" :loading="roomsLoading" @click="fetchRooms({ resetPage: true })">
                搜索
              </NButton>
              <NButton size="small" secondary @click="resetFilters">
                重置
              </NButton>
            </div>
          </div>

          <!-- 第二行：左筛选条件 + 快捷勾选，右排序 -->
          <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 border-t border-border/60 pt-2.5">
            <div class="flex flex-wrap items-center gap-2">
              <NSelect
                v-model:value="filters.gameMode"
                size="small"
                class="w-28"
                :options="LOBBY_MODE_OPTIONS"
                @update:value="fetchRooms({ resetPage: true })"
              />
              <NSelect
                v-model:value="filters.season"
                size="small"
                class="w-28"
                :options="LOBBY_SEASON_OPTIONS"
                @update:value="fetchRooms({ resetPage: true })"
              />
              <NSelect
                v-model:value="filters.hasPassword"
                size="small"
                class="w-32"
                :options="[
                  { label: '密码：全部', value: 'all' },
                  { label: '仅无密码', value: 'no' },
                  { label: '仅需密码', value: 'yes' },
                ]"
                @update:value="fetchRooms({ resetPage: true })"
              />
              <NSelect
                v-model:value="filters.hasMods"
                size="small"
                class="w-32"
                :options="[
                  { label: 'Mod：全部', value: 'all' },
                  { label: '纯净原版', value: 'no' },
                  { label: '仅含 Mod', value: 'yes' },
                ]"
                @update:value="fetchRooms({ resetPage: true })"
              />

              <span class="mx-1 hidden h-4 w-px bg-border/70 sm:inline-block" aria-hidden="true" />

              <div class="flex flex-wrap items-center gap-x-3.5 gap-y-1.5">
                <NCheckbox v-model:checked="filters.hasVacancy" @update:checked="fetchRooms({ resetPage: true })">
                  有空位
                </NCheckbox>
                <NCheckbox v-model:checked="filters.hideEmpty" @update:checked="fetchRooms({ resetPage: true })">
                  隐藏空房
                </NCheckbox>
                <NCheckbox v-model:checked="filters.dedicatedOnly" @update:checked="fetchRooms({ resetPage: true })">
                  仅专用服
                </NCheckbox>
                <NCheckbox
                  v-if="ownInstances.length > 0"
                  v-model:checked="filters.onlyMine"
                  @update:checked="fetchRooms({ resetPage: true })"
                >
                  仅看我的服
                </NCheckbox>
              </div>
            </div>

            <div class="flex shrink-0 items-center gap-2">
              <span class="text-xs text-muted-foreground">排序</span>
              <NSelect
                v-model:value="filters.sortBy"
                size="small"
                class="w-36"
                :options="LOBBY_SORT_OPTIONS"
                @update:value="fetchRooms({ resetPage: true })"
              />
            </div>
          </div>
        </div>
      </NCard>

      <!-- 局部大区告警 -->
      <div v-if="warnings.length > 0" class="text-xs text-amber-500">
        {{ warnings.join('；') }}
      </div>

      <!-- 列表主体 -->
      <div v-if="loadError" class="rounded-lg border border-red-500/30 bg-red-500/10 p-6 text-center text-sm text-red-400">
        <p>{{ loadError }}</p>
        <NButton size="small" class="mt-3" @click="fetchRooms({ refresh: true })">
          重试连接
        </NButton>
      </div>

      <NCard v-else size="small" :content-style="{ padding: '0' }">
        <NDataTable
          :columns="columns"
          :data="items"
          :loading="roomsLoading"
          :row-key="(row: LobbyRoomSummaryDto) => `${row.region}:${row.rowId}`"
          :row-props="rowProps"
          :bordered="false"
          size="small"
          scroll-x="760"
        >
          <template #empty>
            <NEmpty class="py-12" description="没有符合条件的大厅房间" />
          </template>
        </NDataTable>

        <div
          v-if="filteredTotal > 0"
          class="flex flex-wrap items-center justify-between gap-2 border-t border-border px-3 py-2.5 text-xs text-muted-foreground"
        >
          <span>
            匹配 {{ filteredTotal }} 个房间
            <template v-if="tokenStatus?.source === 'none'"> · 详情需配置 Klei 令牌</template>
          </span>
          <NPagination
            v-model:page="filters.page"
            v-model:page-size="filters.pageSize"
            :item-count="filteredTotal"
            :page-sizes="[20, 50, 100]"
            show-size-picker
            @update:page="fetchRooms()"
            @update:page-size="fetchRooms({ resetPage: true })"
          />
        </div>
      </NCard>
    </div>

    <LobbyRoomDetailDrawer
      v-model:show="drawerOpen"
      :room="selectedRoom"
      :platform="filters.platform"
      @token-updated="fetchRooms()"
    />
  </FaPageMain>
</template>
