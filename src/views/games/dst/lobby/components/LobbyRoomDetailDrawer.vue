<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  NButton,
  NDrawer,
  NDrawerContent,
  NEmpty,
  NInput,
  NModal,
  NSpace,
  NSpin,
  NTag,
  useMessage,
} from 'naive-ui'
import apiLobby, {
  type LobbyPlatform,
  type LobbyRoomDetailResponse,
  type LobbyRoomSummaryDto,
} from '@/api/modules/lobby'
import { routeToInstanceDetail } from '@/navigation/game-routes'
import { apiErrorMessage } from '@/utils/apiErrorMessage'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import {
  formatDstCharacterName,
  formatLobbyMode,
  formatLobbyRegionShort,
  formatLobbySeason,
  normalizeLobbyDisplayTags,
} from '../lobbyPresentation'

defineOptions({
  name: 'LobbyRoomDetailDrawer',
})

const props = defineProps<{
  show: boolean
  room: LobbyRoomSummaryDto | null
  platform: LobbyPlatform
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  tokenUpdated: []
}>()

const router = useRouter()
const message = useMessage()
const { auth: hasPermission } = useAppAuth()

const loading = ref(false)
const loadError = ref('')
const detailData = ref<LobbyRoomDetailResponse | null>(null)

// 快捷配置大厅查询令牌弹窗
const tokenModalOpen = ref(false)
const tokenInput = ref('')
const savingToken = ref(false)

const displayRoom = computed(() => detailData.value?.room ?? props.room)
const detail = computed(() => detailData.value?.detail ?? null)
const displayTags = computed(() => displayRoom.value ? normalizeLobbyDisplayTags(displayRoom.value.tags, displayRoom.value) : [])

const effectiveConnectCmd = computed(() =>
  detail.value?.connectCommandWithPasswordHint
  ?? detail.value?.connectCommand
  ?? displayRoom.value?.connectCommand
  ?? null,
)

const seasonProgressText = computed(() => {
  const d = detail.value
  const room = displayRoom.value
  const parts: string[] = []
  const day = d?.day ?? room?.day
  if (day !== null && day !== undefined) {
    parts.push(`第 ${day} 天`)
  }
  if (room?.season) {
    parts.push(formatLobbySeason(room.season))
  }
  if (d?.daysElapsedInSeason !== null && d?.daysElapsedInSeason !== undefined
    && d?.daysLeftInSeason !== null && d?.daysLeftInSeason !== undefined) {
    const total = d.daysElapsedInSeason + d.daysLeftInSeason
    if (total > 0) {
      parts.push(`本季 ${d.daysElapsedInSeason}/${total} 天`)
    }
  }
  return parts.join(' · ') || '未知'
})

let requestSeq = 0

async function loadDetail() {
  const target = props.room
  if (!props.show || !target) return
  const seq = ++requestSeq
  loading.value = true
  loadError.value = ''
  detailData.value = null
  try {
    const { data } = await apiLobby.getLobbyRoomDetail({
      region: target.region,
      rowId: target.rowId,
      platform: props.platform,
    })
    if (seq !== requestSeq) return
    detailData.value = data
  }
  catch (error) {
    if (seq !== requestSeq) return
    loadError.value = apiErrorMessage(error, '拉取房间详情失败')
  }
  finally {
    if (seq === requestSeq) {
      loading.value = false
    }
  }
}

watch(
  () => [props.show, props.room?.rowId, props.room?.region, props.platform] as const,
  ([visible, rowId]) => {
    if (visible && rowId) {
      void loadDetail()
    }
  },
  { immediate: true },
)

async function copyConnectCommand() {
  const cmd = effectiveConnectCmd.value
  if (!cmd) return
  try {
    await copyTextToClipboard(cmd)
    message.success('已复制直连指令，在游戏主界面按 ~ 粘贴回车即可连接')
  }
  catch {
    message.error('复制失败，请手动选中复制')
  }
}

function goOwnInstance() {
  const id = displayRoom.value?.ownInstance?.instanceId
  if (!id) return
  emit('update:show', false)
  void router.push(routeToInstanceDetail(id))
}

function openTokenQuickModal() {
  tokenInput.value = ''
  tokenModalOpen.value = true
}

async function submitQuickToken() {
  if (!tokenInput.value.trim() || savingToken.value) return
  savingToken.value = true
  try {
    await apiLobby.saveLobbyToken({ lobbyToken: tokenInput.value.trim() })
    tokenModalOpen.value = false
    message.success('已保存 Klei 大厅查询令牌，正在重新读取详情')
    emit('tokenUpdated')
    await loadDetail()
  }
  catch (error) {
    message.error(apiErrorMessage(error, '保存令牌失败'))
  }
  finally {
    savingToken.value = false
  }
}
</script>

<template>
  <NDrawer
    :show="props.show"
    :width="520"
    class="max-w-full"
    @update:show="emit('update:show', $event)"
  >
    <NDrawerContent :title="displayRoom?.name || '房间详情'" closable>
      <div v-if="displayRoom" class="space-y-5">
        <!-- 核心元数据 -->
        <section class="space-y-2.5">
          <div class="flex flex-wrap items-center gap-1.5">
            <NTag v-if="displayRoom.ownInstance" size="small" type="warning" :bordered="false">
              本面板实例：{{ displayRoom.ownInstance.instanceName }}
            </NTag>
            <NTag size="small" :bordered="false" type="info">
              {{ formatLobbyMode(displayRoom.mode, displayRoom.intent) }}
            </NTag>
            <NTag size="small" :bordered="false">
              {{ seasonProgressText }}
            </NTag>
            <NTag size="small" :bordered="false" :type="displayRoom.connected >= displayRoom.maxConnections && displayRoom.maxConnections > 0 ? 'error' : 'success'">
              {{ displayRoom.connected }} / {{ displayRoom.maxConnections }} 人
            </NTag>
            <NTag v-if="displayRoom.hasPassword" size="small" :bordered="false" type="warning">
              需密码
            </NTag>
            <NTag v-if="displayRoom.pvp" size="small" :bordered="false" type="error">
              PvP
            </NTag>
            <NTag v-if="displayRoom.dedicated" size="small" :bordered="false">
              专用服
            </NTag>
            <NTag v-if="displayRoom.hasMods" size="small" :bordered="false" type="primary">
              含 Mod
            </NTag>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              大区：{{ formatLobbyRegionShort(displayRoom.region) }}（{{ displayRoom.region }}）
              <template v-if="displayRoom.host"> · 房主：{{ displayRoom.host }}</template>
              <template v-if="displayRoom.version"> · 版本：{{ displayRoom.version }}</template>
            </span>
            <NButton
              v-if="displayRoom.ownInstance && hasPermission('instance:read')"
              size="tiny"
              type="primary"
              secondary
              @click="goOwnInstance"
            >
              进入实例详情
            </NButton>
          </div>

          <div v-if="displayTags.length > 0" class="flex flex-wrap gap-1">
            <NTag v-for="tag in displayTags" :key="tag" size="tiny" :bordered="false">
              {{ tag }}
            </NTag>
          </div>
        </section>

        <!-- 直连指令 -->
        <section v-if="effectiveConnectCmd" class="space-y-1.5 rounded-lg border border-border bg-card p-3">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-medium text-muted-foreground">控制台直连指令</span>
            <NButton size="tiny" type="primary" secondary @click="copyConnectCommand">
              复制直连
            </NButton>
          </div>
          <code class="block overflow-x-auto rounded bg-muted/40 px-2.5 py-1.5 font-mono text-xs text-foreground">
            {{ effectiveConnectCmd }}
          </code>
        </section>

        <!-- 深度详情加载区 -->
        <NSpin :show="loading">
          <div v-if="loadError" class="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400">
            {{ loadError }}
          </div>

          <div
            v-else-if="detailData && !detailData.detailAvailable"
            class="space-y-3 rounded-lg border border-border bg-muted/20 p-4 text-xs"
          >
            <p class="leading-relaxed text-muted-foreground">
              {{ detailData.unavailableMessage || '暂无法读取房间深度详情。' }}
            </p>
            <NSpace size="small">
              <NButton
                v-if="(detailData.unavailableReason === 'TOKEN_REQUIRED' || detailData.unavailableReason === 'TOKEN_INVALID') && hasPermission('settings:write')"
                size="small"
                type="primary"
                secondary
                @click="openTokenQuickModal"
              >
                配置 Klei 大厅查询令牌
              </NButton>
              <NButton size="small" secondary @click="loadDetail">
                重试
              </NButton>
            </NSpace>
          </div>

          <div v-else-if="detail" class="space-y-5">
            <!-- 房间描述 -->
            <section v-if="detail.description" class="space-y-1.5">
              <h4 class="text-xs font-medium text-muted-foreground">房间描述</h4>
              <p class="whitespace-pre-wrap break-words rounded-lg border border-border bg-card p-3 text-xs leading-relaxed text-foreground">
                {{ detail.description }}
              </p>
            </section>

            <!-- 在线玩家 -->
            <section class="space-y-2">
              <div class="flex items-center justify-between">
                <h4 class="text-xs font-medium text-muted-foreground">
                  在线玩家（{{ detail.players.length }}）
                </h4>
                <span v-if="detail.secondariesCount > 0" class="text-xs text-muted-foreground">
                  多层世界（含 {{ detail.secondariesCount }} 个从世界）
                </span>
              </div>

              <NEmpty v-if="detail.players.length === 0" size="small" description="当前房间暂无在线玩家" class="py-4" />
              <div v-else class="grid gap-2 sm:grid-cols-2">
                <div
                  v-for="(player, idx) in detail.players"
                  :key="`${player.netId ?? player.name}-${idx}`"
                  class="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs"
                >
                  <div class="flex min-w-0 items-center gap-2">
                    <span
                      class="size-2.5 shrink-0 rounded-full border border-white/20"
                      :style="{ backgroundColor: player.colour || '#e2913e' }"
                    />
                    <span class="truncate font-medium text-foreground">{{ player.name }}</span>
                  </div>
                  <NTag size="tiny" :bordered="false" class="shrink-0">
                    {{ formatDstCharacterName(player.prefab) }}
                  </NTag>
                </div>
              </div>
            </section>

            <!-- Mod 清单 -->
            <section class="space-y-2">
              <h4 class="text-xs font-medium text-muted-foreground">
                已启用 Mod（{{ detail.mods.length }}）
              </h4>
              <NEmpty v-if="detail.mods.length === 0" size="small" description="原版纯净房间（未启用服务端 Mod）" class="py-4" />
              <div v-else class="max-h-72 space-y-1.5 overflow-y-auto pr-1">
                <div
                  v-for="(mod, idx) in detail.mods"
                  :key="`${mod.workshopId}-${idx}`"
                  class="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs"
                >
                  <div class="min-w-0 flex-1">
                    <div class="truncate font-medium text-foreground">
                      {{ mod.name }}
                    </div>
                    <div class="mt-0.5 text-[11px] text-muted-foreground">
                      ID: {{ mod.workshopId }}<template v-if="mod.version"> · v{{ mod.version }}</template>
                    </div>
                  </div>
                  <a
                    v-if="/^\d+$/.test(mod.workshopId)"
                    :href="`https://steamcommunity.com/sharedfiles/filedetails/?id=${mod.workshopId}`"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="shrink-0 text-xs text-primary hover:underline"
                  >
                    工坊
                  </a>
                </div>
              </div>
            </section>
          </div>
        </NSpin>
      </div>
    </NDrawerContent>
  </NDrawer>

  <!-- 快捷配置大厅查询令牌弹窗 -->
  <NModal
    v-model:show="tokenModalOpen"
    preset="card"
    title="配置 Klei 大厅查询令牌"
    class="max-w-[calc(100vw-2rem)]"
    style="width: 30rem"
  >
    <div class="space-y-3 text-xs">
      <p class="leading-relaxed text-muted-foreground">
        在 Klei 官网（accounts.klei.com）生成的任意有效集群令牌（以 <code>pds-</code> 开头）均可只读查询大厅房间详情；令牌将使用 AES-256-GCM 加密保存，绝不下发给前端。
      </p>
      <NInput
        v-model:value="tokenInput"
        type="password"
        show-password-on="click"
        placeholder="粘贴 pds-g^... 令牌"
      />
      <div class="flex justify-end gap-2 pt-2">
        <NButton size="small" @click="tokenModalOpen = false">
          取消
        </NButton>
        <NButton size="small" type="primary" :loading="savingToken" :disabled="!tokenInput.trim()" @click="submitQuickToken">
          保存并重读详情
        </NButton>
      </div>
    </div>
  </NModal>
</template>
