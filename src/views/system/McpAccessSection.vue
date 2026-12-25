<script setup lang="ts">
import {
  NButton,
  NCollapse,
  NCollapseItem,
  NInput,
  NSelect,
  NSpin,
  NTabPane,
  NTabs,
  NTag,
  useDialog,
  useMessage,
} from 'naive-ui'
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import apiInstance, { type InstanceItem } from '@/api/modules/instance'
import apiMcp, {
  type ApiTokenInstanceScope,
  type ApiTokenItem,
  type McpConnectionInfo,
  type McpProfile,
} from '@/api/modules/mcp'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import { keyboardTabProps } from '@/utils/keyboardTab'

defineOptions({
  name: 'McpAccessSection',
})

const props = withDefaults(defineProps<{
  variant?: 'web' | 'desktop'
}>(), {
  variant: 'web',
})

type SnippetTabKey = 'http' | 'deepseek' | 'workbuddy' | 'claude' | 'cursor'

const isDesktop = computed(() => props.variant === 'desktop')
const { auth: hasPermission } = useAppAuth()
const message = useMessage()
const dialog = useDialog()

const loading = ref(false)
const creating = ref(false)
const revokingId = ref('')
const loadError = ref<string | null>(null)
const tokens = ref<ApiTokenItem[]>([])
const mcpInfo = ref<McpConnectionInfo | null>(null)
const instances = ref<InstanceItem[]>([])

const createOpen = ref(false)
const newlyCreatedToken = ref<string | null>(null)
const newlyCreatedName = ref('')
const snippetTab = ref<SnippetTabKey>('http')
const copiedTab = ref<SnippetTabKey | null>(null)
let copyResetTimer: ReturnType<typeof setTimeout> | null = null

const form = reactive({
  name: '',
  mcpProfile: 'readonly' as McpProfile,
  instanceScope: 'all' as ApiTokenInstanceScope,
  instanceIds: [] as string[],
  expiresInDays: 90 as number | null,
})

const profileOptions = [
  { label: '只读诊断（推荐：仅查日志、配置与体检，强制脱敏）', value: 'readonly' },
  { label: '安全运维（追加启停重启、发公告、手动备份、开关 Mod、踢人）', value: 'safe-ops' },
]

const instanceScopeOptions = [
  { label: '全部已授权实例', value: 'all' },
  { label: '仅指定实例', value: 'selected' },
]

const expiryOptions = [
  { label: '30 天', value: 30 },
  { label: '90 天（推荐）', value: 90 },
  { label: '365 天', value: 365 },
  { label: '永不过期', value: 0 },
]

const instanceSelectOptions = computed(() =>
  instances.value.map(item => ({
    label: item.name ? `${item.name} (${item.id})` : item.id,
    value: item.id,
  })),
)

const mcpEndpointUrl = computed(() => {
  if (typeof window === 'undefined') {
    return 'http://127.0.0.1:9527/mcp'
  }
  return `${window.location.origin}/mcp`
})

const snippetTokenPlaceholder = computed(() => newlyCreatedToken.value || '<你的_PAT_令牌>')

const httpConfigSnippet = computed(() => JSON.stringify({
  mcpServers: {
    bubblesharkpanel: {
      url: mcpEndpointUrl.value,
      headers: {
        Authorization: `Bearer ${snippetTokenPlaceholder.value}`,
      },
    },
  },
}, null, 2))

const deepseekConfigSnippet = computed(() => [
  '- insert:',
  '  - id: mcp-bubblesharkpanel',
  '    name: \'@deepseek-ai/dsh-mcp-client\'',
  '    config:',
  '      serverName: bubblesharkpanel',
  '      transport: streamable-http',
  `      url: ${mcpEndpointUrl.value}`,
  '      headers:',
  `        Authorization: Bearer ${snippetTokenPlaceholder.value}`,
].join('\n'))

const workbuddyConfigSnippet = computed(() => JSON.stringify({
  mcpServers: {
    bubblesharkpanel: {
      type: 'streamableHttp',
      url: mcpEndpointUrl.value,
      headers: {
        Authorization: `Bearer ${snippetTokenPlaceholder.value}`,
      },
    },
  },
}, null, 2))

const claudeConfigSnippet = computed(() => JSON.stringify({
  mcpServers: {
    bubblesharkpanel: {
      url: mcpEndpointUrl.value,
      headers: {
        Authorization: `Bearer ${snippetTokenPlaceholder.value}`,
      },
    },
  },
}, null, 2))

const cursorConfigSnippet = computed(() => JSON.stringify({
  mcpServers: {
    bubblesharkpanel: {
      type: 'http',
      url: mcpEndpointUrl.value,
      headers: {
        Authorization: `Bearer ${snippetTokenPlaceholder.value}`,
      },
    },
  },
}, null, 2))

const snippetItems = computed<Array<{
  key: SnippetTabKey
  tab: string
  hint?: string
  code: string
  copyLabel: string
}>>(() => [
  {
    key: 'http',
    tab: 'Antigravity / 通用 HTTP',
    code: httpConfigSnippet.value,
    copyLabel: '通用 HTTP MCP 配置',
  },
  {
    key: 'deepseek',
    tab: 'DeepSeek Harness',
    hint: '写入 ~/.dsh/profiles/web/cordis.patch.yml，保存后重启 dsh',
    code: deepseekConfigSnippet.value,
    copyLabel: 'DeepSeek Harness 配置',
  },
  {
    key: 'workbuddy',
    tab: 'WorkBuddy',
    hint: '写入 ~/.workbuddy/mcp.json，保存后在连接器管理中启用',
    code: workbuddyConfigSnippet.value,
    copyLabel: 'WorkBuddy 配置',
  },
  {
    key: 'claude',
    tab: 'Claude Desktop',
    code: claudeConfigSnippet.value,
    copyLabel: 'Claude Desktop 配置',
  },
  {
    key: 'cursor',
    tab: 'Cursor',
    hint: '写入项目或全局 .cursor/mcp.json',
    code: cursorConfigSnippet.value,
    copyLabel: 'Cursor 配置',
  },
])

const toolsSummaryLabel = computed(() => {
  if (!mcpInfo.value) return ''
  return `只读 ${mcpInfo.value.readonlyTools.length} · 运维 ${mcpInfo.value.safeOpsTools.length} · 禁用 ${mcpInfo.value.forbiddenActions.length}`
})

function tokenStatus(item: ApiTokenItem): { label: string, type: 'success' | 'warning' | 'default' } {
  if (item.revokedAt) return { label: '已吊销', type: 'default' }
  if (item.expiresAt && Date.parse(item.expiresAt) <= Date.now()) return { label: '已过期', type: 'warning' }
  return { label: '生效中', type: 'success' }
}

function formatDateTime(iso: string | null): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date)
}

async function copyText(text: string, label: string) {
  const ok = await copyTextToClipboard(text)
  if (ok) message.success(`${label}已复制`)
  else message.error('复制失败，请手动选中文本复制')
  return ok
}

async function copySnippet(key: SnippetTabKey, code: string, label: string) {
  const ok = await copyText(code, label)
  if (!ok) return
  if (copyResetTimer) {
    clearTimeout(copyResetTimer)
  }
  copiedTab.value = key
  copyResetTimer = setTimeout(() => {
    copiedTab.value = null
    copyResetTimer = null
  }, 1800)
}

async function loadAll() {
  if (!hasPermission('settings:read')) return
  loading.value = true
  loadError.value = null
  try {
    const [infoRes, tokenRes, instRes] = await Promise.all([
      apiMcp.getMcpInfo(),
      apiMcp.listTokens(),
      hasPermission('instance:read') ? apiInstance.getInstanceList().catch(() => null) : Promise.resolve(null),
    ])
    mcpInfo.value = infoRes.data
    tokens.value = tokenRes.data.tokens
    if (Array.isArray(instRes?.data)) {
      instances.value = instRes.data as InstanceItem[]
    }
  }
  catch (err) {
    const reason = err instanceof Error ? err.message : '加载 AI 连接配置失败'
    loadError.value = reason
    message.error(reason)
  }
  finally {
    loading.value = false
  }
}

function openCreate() {
  form.name = ''
  form.mcpProfile = 'readonly'
  form.instanceScope = 'all'
  form.instanceIds = []
  form.expiresInDays = 90
  createOpen.value = true
}

async function handleCreateToken() {
  if (!hasPermission('settings:write')) return
  const name = form.name.trim()
  if (!name) {
    message.warning('请填写令牌名称')
    return
  }
  if (form.instanceScope === 'selected' && form.instanceIds.length === 0) {
    message.warning('请选择至少一个允许访问的实例')
    return
  }
  creating.value = true
  try {
    const expiresInDays = form.expiresInDays && form.expiresInDays > 0 ? form.expiresInDays : null
    const res = await apiMcp.createToken({
      name,
      mcpProfile: form.mcpProfile,
      instanceScope: form.instanceScope,
      instanceIds: form.instanceScope === 'selected' ? form.instanceIds : [],
      expiresInDays,
    })
    newlyCreatedToken.value = res.data.rawToken
    newlyCreatedName.value = res.data.token.name
    createOpen.value = false
    message.success('访问令牌已生成，请立即复制保存')
    await loadAll()
  }
  finally {
    creating.value = false
  }
}

function confirmRevoke(item: ApiTokenItem) {
  dialog.warning({
    title: '吊销访问令牌',
    content: `确定吊销「${item.name}」吗？吊销后使用该令牌的本地 Agent 将立即无法连接。`,
    positiveText: '确认吊销',
    negativeText: '取消',
    onPositiveClick: () => {
      void handleRevokeToken(item.id)
    },
  })
}

async function handleRevokeToken(tokenId: string) {
  if (!hasPermission('settings:write')) return
  revokingId.value = tokenId
  try {
    await apiMcp.revokeToken(tokenId)
    message.success('令牌已吊销')
    await loadAll()
  }
  finally {
    revokingId.value = ''
  }
}

function dismissNewToken() {
  newlyCreatedToken.value = null
  newlyCreatedName.value = ''
}

onMounted(() => {
  void loadAll()
})

onBeforeUnmount(() => {
  if (copyResetTimer) {
    clearTimeout(copyResetTimer)
    copyResetTimer = null
  }
})
</script>

<template>
  <div class="space-y-4">
    <!-- 端点与一次性令牌提示 -->
    <section
      class="rounded-xl border p-4 space-y-3 text-xs"
      :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
    >
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="space-y-0.5 min-w-0">
          <div class="text-sm font-medium" :class="isDesktop ? 'text-[#F6EFE8]' : 'text-foreground'">
            内置 MCP 服务地址
          </div>
          <div class="font-mono text-xs break-all" :class="isDesktop ? 'text-[#E8923A]' : 'text-primary'">
            {{ mcpEndpointUrl }}
          </div>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <NButton size="small" secondary @click="copyText(mcpEndpointUrl, 'MCP 地址')">
            复制地址
          </NButton>
          <NButton
            v-if="hasPermission('settings:write')"
            size="small"
            type="primary"
            @click="openCreate"
          >
            创建访问令牌
          </NButton>
        </div>
      </div>

      <div
        v-if="newlyCreatedToken"
        class="rounded-lg border p-3 space-y-2 text-xs"
        :class="isDesktop ? 'border-[#634321] bg-[#241A10] text-[#F6EFE8]' : 'border-amber-500/40 bg-amber-500/10 text-foreground'"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="font-medium">请立即保存新令牌「{{ newlyCreatedName }}」（仅展示这一次）</span>
          <NButton size="tiny" quaternary @click="dismissNewToken">
            我已保存
          </NButton>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <code class="rounded bg-black/20 px-2.5 py-1 font-mono break-all select-all">{{ newlyCreatedToken }}</code>
          <NButton size="tiny" type="primary" @click="copyText(newlyCreatedToken, '访问令牌')">
            复制令牌
          </NButton>
        </div>
      </div>
    </section>

    <!-- 创建令牌表单 -->
    <section
      v-if="createOpen && hasPermission('settings:write')"
      class="rounded-xl border p-4 space-y-3 text-xs"
      :class="isDesktop ? 'border-[#362E26] bg-[#14110E]' : 'border-border bg-background'"
    >
      <div class="text-sm font-medium" :class="isDesktop ? 'text-[#F6EFE8]' : 'text-foreground'">
        创建个人访问令牌（PAT）
      </div>
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div class="space-y-1">
          <label class="block font-medium">令牌名称</label>
          <NInput v-model:value="form.name" size="small" maxlength="64" placeholder="例如：本机 Cursor 排障" />
        </div>
        <div class="space-y-1">
          <label class="block font-medium">有效期</label>
          <NSelect v-model:value="form.expiresInDays" size="small" :options="expiryOptions" />
        </div>
      </div>
      <div class="space-y-1">
        <label class="block font-medium">权限档位</label>
        <NSelect v-model:value="form.mcpProfile" size="small" :options="profileOptions" />
      </div>
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div class="space-y-1">
          <label class="block font-medium">实例范围</label>
          <NSelect v-model:value="form.instanceScope" size="small" :options="instanceScopeOptions" />
        </div>
        <div v-if="form.instanceScope === 'selected'" class="space-y-1">
          <label class="block font-medium">允许访问的实例</label>
          <NSelect
            v-model:value="form.instanceIds"
            size="small"
            multiple
            filterable
            :options="instanceSelectOptions"
            placeholder="请选择一个或多个实例"
          />
        </div>
      </div>
      <div class="flex justify-end gap-2 pt-2 border-t" :class="isDesktop ? 'border-[#29231D]' : 'border-border/70'">
        <NButton size="small" @click="createOpen = false">
          取消
        </NButton>
        <NButton size="small" type="primary" :loading="creating" @click="handleCreateToken">
          生成令牌
        </NButton>
      </div>
    </section>

    <!-- 令牌列表 -->
    <section
      class="rounded-xl border p-4 space-y-3 text-xs"
      :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
    >
      <div class="flex items-center justify-between gap-2">
        <div class="text-sm font-medium" :class="isDesktop ? 'text-[#F6EFE8]' : 'text-foreground'">
          已签发令牌
        </div>
        <NButton size="tiny" quaternary :loading="loading" @click="loadAll">
          刷新
        </NButton>
      </div>

      <NSpin v-if="loading && tokens.length === 0" size="small" class="block py-4 mx-auto" />
      <div v-else-if="loadError && tokens.length === 0" class="flex items-center justify-between gap-3 py-2">
        <span :class="isDesktop ? 'text-[#9E9388]' : 'text-muted-foreground'">暂时无法加载访问令牌列表。</span>
        <NButton size="tiny" secondary @click="loadAll">
          重试
        </NButton>
      </div>
      <div v-else-if="tokens.length === 0" class="py-2" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
        暂无访问令牌。创建后可填入 Antigravity、DeepSeek Harness、WorkBuddy、Claude Desktop 或 Cursor。
      </div>
      <div v-else class="space-y-2">
        <div
          v-for="item in tokens"
          :key="item.id"
          class="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5"
          :class="isDesktop ? 'border-[#322B24] bg-[#14110E]' : 'border-border bg-background'"
        >
          <div class="space-y-1 min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-sm font-medium">{{ item.name }}</span>
              <code class="text-[11px] font-mono opacity-80">{{ item.tokenPrefix }}…</code>
              <NTag size="tiny" :type="item.mcpProfile === 'safe-ops' ? 'warning' : 'info'" :bordered="false">
                {{ item.mcpProfile === 'safe-ops' ? '安全运维' : '只读诊断' }}
              </NTag>
              <NTag size="tiny" :type="tokenStatus(item).type" :bordered="false">
                {{ tokenStatus(item).label }}
              </NTag>
              <NTag size="tiny" :bordered="false">
                {{ item.instanceScope === 'selected' ? `指定 ${item.instanceIds.length} 个实例` : '全部实例' }}
              </NTag>
            </div>
            <div class="flex flex-wrap gap-x-4 gap-y-0.5 text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
              <span>创建：{{ formatDateTime(item.createdAt) }}</span>
              <span>到期：{{ item.expiresAt ? formatDateTime(item.expiresAt) : '永不过期' }}</span>
              <span>最近使用：{{ formatDateTime(item.lastUsedAt) }}</span>
            </div>
          </div>

          <NButton
            v-if="hasPermission('settings:write') && !item.revokedAt"
            size="tiny"
            type="error"
            secondary
            :loading="revokingId === item.id"
            @click="confirmRevoke(item)"
          >
            吊销
          </NButton>
        </div>
      </div>
    </section>

    <!-- 一键复制客户端配置 -->
    <section
      class="rounded-xl border p-4 space-y-4 text-xs"
      :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
    >
      <div class="text-sm font-medium" :class="isDesktop ? 'text-[#F6EFE8]' : 'text-foreground'">
        客户端连接配置
      </div>

      <NTabs v-model:value="snippetTab" type="line" size="small">
        <NTabPane
          v-for="snippet in snippetItems"
          :key="snippet.key"
          :name="snippet.key"
          :tab="snippet.tab"
          :tab-props="keyboardTabProps(snippetTab === snippet.key)"
        >
          <div class="space-y-2 pt-1">
            <div class="relative">
              <pre
                tabindex="0"
                class="overflow-x-auto rounded-lg border p-3.5 pr-12 font-mono text-[11px] leading-relaxed"
                :class="isDesktop ? 'border-[#2A231C] bg-[#0F0C0A] text-[#EAE2D8]' : 'border-border/80 bg-black/5 dark:bg-black/30 text-foreground'"
              >{{ snippet.code }}</pre>
              <button
                type="button"
                class="absolute top-2.5 right-2.5 inline-flex min-h-7 min-w-7 cursor-pointer items-center justify-center rounded-md border transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
                :class="isDesktop
                  ? 'border-[#3A3027] bg-[#1E1914]/95 text-[#C7BBAE] hover:border-[#E8923A]/60 hover:text-[#F6EFE8] focus-visible:outline-[#E8923A]'
                  : 'border-border bg-background/95 text-muted-foreground hover:text-foreground focus-visible:outline-primary'"
                :aria-label="`复制${snippet.copyLabel}`"
                :title="copiedTab === snippet.key ? '已复制' : `复制${snippet.copyLabel}`"
                @click="copySnippet(snippet.key, snippet.code, snippet.copyLabel)"
              >
                <FaIcon
                  :name="copiedTab === snippet.key ? 'ri:check-line' : 'ri:file-copy-line'"
                  class="size-3.5"
                  :class="copiedTab === snippet.key ? 'text-emerald-500' : ''"
                  aria-hidden="true"
                />
              </button>
            </div>
            <p v-if="snippet.hint" class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
              {{ snippet.hint }}
            </p>
          </div>
        </NTabPane>
      </NTabs>

      <div class="border-t pt-3" :class="isDesktop ? 'border-[#2B241D]' : 'border-border/70'">
        <NCollapse v-if="mcpInfo">
          <NCollapseItem name="tools">
            <template #header>
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-xs font-medium" :class="isDesktop ? 'text-[#E5DCD2]' : 'text-foreground'">
                  可用工具与永久禁用清单
                </span>
                <span class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
                  {{ toolsSummaryLabel }}
                </span>
              </div>
            </template>

            <div class="space-y-4 pt-2">
              <!-- 只读诊断工具 -->
              <div class="space-y-2">
                <div class="flex flex-wrap items-baseline justify-between gap-2">
                  <div class="flex items-center gap-2">
                    <span class="size-2 rounded-full bg-sky-500 shrink-0" />
                    <span class="text-xs font-medium" :class="isDesktop ? 'text-[#F6EFE8]' : 'text-foreground'">
                      只读诊断工具（{{ mcpInfo.readonlyTools.length }} 项）
                    </span>
                  </div>
                  <span class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
                    默认开放，输出自动脱敏
                  </span>
                </div>
                <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div
                    v-for="tool in mcpInfo.readonlyTools"
                    :key="tool.name"
                    class="rounded-lg border px-3 py-2 space-y-0.5"
                    :class="isDesktop ? 'border-[#2D261F] bg-[#14110E]' : 'border-border/80 bg-background'"
                  >
                    <div class="font-mono text-xs font-medium break-all" :class="isDesktop ? 'text-[#D6E8F7]' : 'text-foreground'">
                      {{ tool.name }}
                    </div>
                    <div class="text-[11px] leading-relaxed" :class="isDesktop ? 'text-[#9E9388]' : 'text-muted-foreground'">
                      {{ tool.description }}
                    </div>
                  </div>
                </div>
              </div>

              <!-- 安全运维工具 -->
              <div class="space-y-2">
                <div class="flex flex-wrap items-baseline justify-between gap-2">
                  <div class="flex items-center gap-2">
                    <span class="size-2 rounded-full bg-amber-500 shrink-0" />
                    <span class="text-xs font-medium" :class="isDesktop ? 'text-[#F6EFE8]' : 'text-foreground'">
                      安全运维工具（{{ mcpInfo.safeOpsTools.length }} 项）
                    </span>
                  </div>
                  <span class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
                    仅 safe-ops 档位开放，操作均记入审计
                  </span>
                </div>
                <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div
                    v-for="tool in mcpInfo.safeOpsTools"
                    :key="tool.name"
                    class="rounded-lg border border-l-2 px-3 py-2 space-y-0.5"
                    :class="isDesktop ? 'border-[#332A1F] border-l-amber-500/70 bg-[#14110E]' : 'border-border/80 border-l-amber-500/70 bg-background'"
                  >
                    <div class="font-mono text-xs font-medium break-all" :class="isDesktop ? 'text-[#F3D19E]' : 'text-foreground'">
                      {{ tool.name }}
                    </div>
                    <div class="text-[11px] leading-relaxed" :class="isDesktop ? 'text-[#9E9388]' : 'text-muted-foreground'">
                      {{ tool.description }}
                    </div>
                  </div>
                </div>
              </div>

              <!-- 永久禁用操作 -->
              <div class="space-y-2">
                <div class="flex flex-wrap items-baseline justify-between gap-2">
                  <div class="flex items-center gap-2">
                    <span class="size-2 rounded-full bg-rose-500 shrink-0" />
                    <span class="text-xs font-medium" :class="isDesktop ? 'text-[#F6EFE8]' : 'text-foreground'">
                      永久禁用操作（{{ mcpInfo.forbiddenActions.length }} 项）
                    </span>
                  </div>
                  <span class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
                    任何令牌均不可调用
                  </span>
                </div>
                <div class="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  <div
                    v-for="item in mcpInfo.forbiddenActions"
                    :key="item"
                    class="flex items-center gap-2 rounded-lg border px-3 py-2 text-xs"
                    :class="isDesktop ? 'border-[#3A2422] bg-[#1A1211] text-[#E6A2A0]' : 'border-rose-500/20 bg-rose-500/5 text-rose-700 dark:text-rose-300'"
                  >
                    <FaIcon name="ri:forbid-2-line" class="size-3.5 shrink-0 opacity-85" aria-hidden="true" />
                    <span>{{ item }}</span>
                  </div>
                </div>
              </div>
            </div>
          </NCollapseItem>
        </NCollapse>
      </div>
    </section>
  </div>
</template>
