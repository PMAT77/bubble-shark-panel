<script setup lang="ts">
import type { CommercialSupport, PluginAuditResult, PluginListItem, PluginListResult } from '@/api/modules/system'
import type { PluginCardActionView, PluginCardView } from './pluginStorePresentation'
import { h } from 'vue'
import { NButton, NCheckbox, NInput, NModal, NSpin, NSwitch, NTabPane, NTabs, NTag, useDialog, useMessage } from 'naive-ui'
import { computed, onMounted, ref } from 'vue'
import apiPlugin from '@/api/modules/plugin'
import apiSystem from '@/api/modules/system'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import { getDesktopBridge } from '@/utils/desktop-bridge'
import FrpWorkbench from '@/components/tunnel/FrpWorkbench.vue'
import TunnelWorkbench from '@/components/tunnel/TunnelWorkbench.vue'
import { DESKTOP_PATHS } from '@/views/desktop/desktop-routes'
import { AUDIT_OUTCOME_META, formatAuditParams, formatAuditTime } from './auditDisplay'
import PluginConfigForm from './components/PluginConfigForm.vue'
import PluginDetailDialog from './components/PluginDetailDialog.vue'
import PluginImportDialog from './components/PluginImportDialog.vue'
import PluginLicenseDialog from './components/PluginLicenseDialog.vue'
import PluginLogsModal from './components/PluginLogsModal.vue'
import {
  buildPluginCard,
  capabilityLabel,
  dangerousCapabilityLabels,
  filterPluginCards,
  groupPluginCards,
  isDangerousCapability,
  resolveCardAction,
  summarizePlugins,
} from './pluginStorePresentation'

const props = withDefaults(defineProps<{
  variant?: 'web' | 'desktop'
}>(), {
  variant: 'web',
})

const isDesktop = computed(() => props.variant === 'desktop')
const desktopBridge = getDesktopBridge()
const canOpenPluginsDir = computed(() => isDesktop.value && Boolean(desktopBridge?.openPathInExplorer))
const { auth: hasPermission } = useAppAuth()
const router = useRouter()
const tunnelModalVisible = ref(false)
const activeTunnelSlot = ref<'tunnel' | 'tunnel-frp'>('tunnel')

function openTunnelPanel(uiSlot: 'tunnel' | 'tunnel-frp' = 'tunnel') {
  const tab = uiSlot === 'tunnel-frp' ? 'frp' : 'easytier'
  if (isDesktop.value) {
    void router.push({ path: DESKTOP_PATHS.tunnel, query: { tab } })
    return
  }
  activeTunnelSlot.value = uiSlot
  tunnelModalVisible.value = true
}

defineOptions({
  name: 'SystemPluginsSection',
})

interface CardEntry {
  item: PluginListItem
  card: PluginCardView
  action: PluginCardActionView
}

const message = useMessage()
const dialog = useDialog()

const loading = ref(false)
const toggling = ref<string | null>(null)
const restartingId = ref<string | null>(null)
const list = ref<PluginListResult | null>(null)
const audit = ref<PluginAuditResult | null>(null)
const loadFailed = ref(false)
const keyword = ref('')
const activeTab = ref<'installed' | 'obtainable' | 'audit'>('installed')

const detailVisible = ref(false)
const detailItem = ref<PluginListItem | null>(null)
const importVisible = ref(false)
const licenseVisible = ref(false)

const configVisible = ref(false)
const configItem = ref<PluginListItem | null>(null)

const logsVisible = ref(false)
const logsItem = ref<PluginListItem | null>(null)

const support = ref<CommercialSupport | null>(null)
const supportLoading = ref(false)
const contactVisible = ref(false)

function toEntry(item: PluginListItem): CardEntry {
  return {
    item,
    card: buildPluginCard(item),
    action: resolveCardAction(item),
  }
}

function hasConfigOrActions(item: PluginListItem): boolean {
  return Boolean((item.configSchema && item.configSchema.fields.length > 0) || (item.actions && item.actions.length > 0))
}

function formatPublisher(publisher: string | null | undefined): string {
  if (!publisher) return '第三方'
  if (publisher === 'gsh-official' || publisher === 'bsp-official') return '官方'
  return publisher
}

function shelfSubtitle(entry: CardEntry): string {
  const parts = [formatPublisher(entry.item.publisher)]
  if (entry.item.kind === 'commercial') {
    parts.push('商业插件')
  }
  else if (entry.item.store?.access.state === 'bundled') {
    parts.push('随面板附带')
  }
  return parts.join(' · ')
}

function groupSimpleDesc(key: 'installed' | 'obtainable' | 'planned'): string {
  if (key === 'obtainable') {
    return '官方插件，导入插件包并配置授权后即可启用'
  }
  if (key === 'planned') {
    return '规划中功能，暂未开放获取'
  }
  return ''
}

function hasShelfPrimaryAction(entry: CardEntry): boolean {
  return hasPermission('plugin:manage') && (entry.action.action === 'subscribe' || entry.action.action === 'import')
}

const filtered = computed(() => filterPluginCards(list.value?.items ?? [], keyword.value))
const groups = computed(() => groupPluginCards(filtered.value).map(group => ({
  ...group,
  entries: group.items.map(toEntry),
})))
const installedEntries = computed(() => groups.value.find(group => group.key === 'installed')?.entries ?? [])
const shelfGroups = computed(() => groups.value.filter(group => group.key !== 'installed' && group.key !== 'planned'))
const summary = computed(() => summarizePlugins(list.value?.items ?? []))
const installedCount = computed(() => installedEntries.value.length)
const shelfCount = computed(() => shelfGroups.value.reduce((total, group) => total + group.entries.length, 0))

async function loadPlugins() {
  loading.value = true
  loadFailed.value = false
  try {
    const [listResponse, auditResponse] = await Promise.all([
      apiPlugin.listPlugins(),
      apiSystem.getPluginAudit({ limit: 30 }).catch(() => ({ data: null as PluginAuditResult | null })),
    ])
    list.value = listResponse.data
    audit.value = auditResponse.data
  }
  catch {
    list.value = null
    loadFailed.value = true
    message.warning('暂时读不到插件列表，不影响面板的其他功能')
  }
  finally {
    loading.value = false
  }
}

async function copyPluginsRoot() {
  const root = list.value?.pluginsRoot
  if (!root) return
  const ok = await copyTextToClipboard(root)
  if (ok) message.success('插件目录路径已复制')
  else message.error('复制失败，请手动复制')
}

async function handlePluginsRootClick() {
  const root = list.value?.pluginsRoot
  if (!root) return
  if (canOpenPluginsDir.value && desktopBridge?.openPathInExplorer) {
    try {
      await desktopBridge.openPathInExplorer(root)
      return
    }
    catch (err) {
      message.error(err instanceof Error ? err.message : '无法打开插件目录')
      const copied = await copyTextToClipboard(root)
      if (copied) message.info('已改为复制插件目录路径')
      return
    }
  }
  await copyPluginsRoot()
}

async function copyContactValue(value: string, label: string) {
  const ok = await copyTextToClipboard(value)
  if (ok) message.success(`${label}已复制`)
  else message.error('复制失败，请手动选中复制')
}

async function applyToggle(item: PluginListItem, enabled: boolean, acknowledgeDangerous?: boolean) {
  toggling.value = item.id
  try {
    const { data } = await apiPlugin.toggle(item.id, enabled, acknowledgeDangerous)
    message.success(data.message)
    await loadPlugins()
  }
  catch (error) {
    if (!(error && typeof error === 'object' && 'error' in error)) {
      message.error('操作失败：插件可能装载失败或缺少授权。')
    }
  }
  finally {
    toggling.value = null
  }
}

function handleToggle(item: PluginListItem, enabled: boolean) {
  if (!enabled || !item.hasDangerousCapabilities) {
    void applyToggle(item, enabled)
    return
  }
  const dangerous = dangerousCapabilityLabels(item.capabilities)
  dialog.warning({
    title: `启用「${item.name}」？`,
    content: `该插件申请了会影响实例或对外联网的能力：${dangerous.join('、')}。请确认插件来源可信。`,
    positiveText: '确认启用',
    negativeText: '取消',
    onPositiveClick: () => {
      void applyToggle(item, true, true)
    },
  })
}

async function handleRestart(item: PluginListItem) {
  if (!hasPermission('plugin:manage')) return
  restartingId.value = item.id
  try {
    await apiPlugin.restart(item.id)
    message.success(`已重启「${item.name}」`)
    await loadPlugins()
  }
  catch (error) {
    message.error((error as { error?: string })?.error ?? '重启插件失败')
  }
  finally {
    restartingId.value = null
  }
}

function handleUninstall(item: PluginListItem) {
  if (!hasPermission('plugin:manage')) return
  const purgeData = ref(false)
  dialog.error({
    title: `卸载「${item.name}」？`,
    content: () => h('div', { class: 'space-y-3 text-sm' }, [
      h('p', '卸载会停止插件进程并移除代码与日志。'),
      h(NCheckbox, {
        checked: purgeData.value,
        'onUpdate:checked': (val: boolean) => { purgeData.value = val },
      }, { default: () => '同时清除插件配置与数据（plugin-data）' }),
    ]),
    positiveText: '确认卸载',
    negativeText: '取消',
    onPositiveClick: () => {
      void apiPlugin.uninstall(item.id, purgeData.value)
        .then(async () => {
          message.success(`已卸载「${item.name}」`)
          await loadPlugins()
        })
        .catch((error) => {
          message.error((error as { error?: string })?.error ?? '卸载失败')
        })
    },
  })
}

function openDetail(item: PluginListItem) {
  detailItem.value = item
  detailVisible.value = true
}

function openConfig(item: PluginListItem) {
  configItem.value = item
  configVisible.value = true
}

function openLogs(item: PluginListItem) {
  logsItem.value = item
  logsVisible.value = true
}

async function handleSubscribe() {
  supportLoading.value = true
  try {
    if (!support.value) {
      if (!hasPermission('license:read')) {
        contactVisible.value = true
        return
      }
      const { data } = await apiSystem.getCommercialSupport()
      support.value = data
    }
    const feishu = support.value.contact.feishu?.trim()
    if (feishu) {
      window.open(feishu, '_blank', 'noopener,noreferrer')
      return
    }
    contactVisible.value = true
  }
  catch {
    message.error('暂时读不到联系方式，请稍后重试')
  }
  finally {
    supportLoading.value = false
  }
}

function openRepository() {
  const repository = support.value?.contact.repository
  if (repository) {
    window.open(repository, '_blank', 'noopener,noreferrer')
  }
}

function openLicenseFromContact() {
  contactVisible.value = false
  licenseVisible.value = true
}

function handleImported(text: string) {
  message.success(text)
  void loadPlugins()
}

onMounted(loadPlugins)
</script>

<template>
  <div class="space-y-4">
    <!-- 顶部单行工具栏：左状态与目录，右搜索、刷新与导入 -->
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-2">
        <NTag size="small" :bordered="false">
          已安装 {{ summary.installed }}
        </NTag>
        <NTag size="small" :bordered="false" :type="summary.running > 0 ? 'success' : 'default'">
          运行中 {{ summary.running }}
        </NTag>
        <NTag v-if="summary.missingLicense > 0" size="small" :bordered="false" type="warning">
          缺授权 {{ summary.missingLicense }}
        </NTag>
        <NButton
          v-if="list?.pluginsRoot"
          size="small"
          quaternary
          :title="canOpenPluginsDir ? `点击打开插件目录：${list.pluginsRoot}` : `点击复制插件目录：${list.pluginsRoot}`"
          @click="handlePluginsRootClick"
        >
          <template #icon>
            <FaIcon name="ri:folder-open-line" class="size-3.5" aria-hidden="true" />
          </template>
          目录
        </NButton>
      </div>

      <div class="flex min-w-0 max-w-full flex-1 flex-wrap items-center justify-end gap-2 sm:flex-initial sm:flex-nowrap">
        <div class="min-w-0 flex-1 sm:w-44 sm:flex-none">
          <NInput
            v-model:value="keyword"
            size="small"
            placeholder="搜索插件..."
            clearable
          >
            <template #prefix>
              <FaIcon name="ri:search-line" class="size-3.5 opacity-60" aria-hidden="true" />
            </template>
          </NInput>
        </div>
        <NButton
          size="small"
          secondary
          class="shrink-0"
          :loading="loading"
          aria-label="刷新插件列表"
          title="刷新"
          @click="loadPlugins"
        >
          <template #icon>
            <FaIcon name="ri:refresh-line" class="size-3.5" aria-hidden="true" />
          </template>
        </NButton>
        <NButton
          v-if="hasPermission('plugin:manage')"
          size="small"
          secondary
          class="shrink-0"
          @click="licenseVisible = true"
        >
          <template #icon>
            <FaIcon name="ri:key-2-line" class="size-3.5" aria-hidden="true" />
          </template>
          激活授权
        </NButton>
        <NButton
          v-if="hasPermission('plugin:manage')"
          size="small"
          type="primary"
          class="shrink-0"
          @click="importVisible = true"
        >
          <template #icon>
            <FaIcon name="ri:upload-2-line" class="size-3.5" aria-hidden="true" />
          </template>
          导入插件包
        </NButton>
      </div>
    </div>

    <NTabs v-model:value="activeTab" type="line" animated>
      <!-- 已安装 -->
      <NTabPane name="installed" :tab="`已安装 (${installedCount})`">
        <NSpin :show="loading">
          <div v-if="loadFailed && !list" class="flex flex-col items-center justify-center gap-3 py-12 text-center">
            <p class="text-sm" :class="isDesktop ? 'text-[#9E9388]' : 'text-muted-foreground'">
              暂时读不到插件列表，不影响面板其他功能
            </p>
            <NButton size="small" secondary @click="loadPlugins">
              重新加载
            </NButton>
          </div>

          <div v-else-if="installedEntries.length === 0" class="flex flex-col items-center justify-center gap-3 py-12 text-center">
            <p class="text-sm" :class="isDesktop ? 'text-[#9E9388]' : 'text-muted-foreground'">
              {{ keyword ? '没有匹配的已安装插件' : '暂未安装插件，可前往「可获取」了解官方插件或直接导入插件包' }}
            </p>
            <div v-if="!keyword" class="flex items-center gap-2">
              <NButton size="small" secondary @click="activeTab = 'obtainable'">
                浏览可获取
              </NButton>
              <NButton v-if="hasPermission('plugin:manage')" size="small" type="primary" @click="importVisible = true">
                导入插件包
              </NButton>
            </div>
          </div>

          <div v-else class="grid grid-cols-1 gap-4 pt-2 lg:grid-cols-2">
            <div
              v-for="entry in installedEntries"
              :key="entry.item.id"
              class="flex min-w-0 flex-col rounded-xl border p-4 transition-colors"
              :class="isDesktop
                ? 'border-[#2E2720] bg-[#181512] hover:border-[#3E352B]'
                : 'border-border bg-card hover:border-border/80'"
            >
              <!-- 标题行 -->
              <div class="flex items-start justify-between gap-3">
                <div class="min-w-0 space-y-1">
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="text-[15px] font-semibold leading-snug" :class="isDesktop ? 'text-[#F6EFE8]' : 'text-foreground'">
                      {{ entry.item.name }}
                    </span>
                    <NTag size="small" :bordered="false" :type="entry.card.type">
                      {{ entry.card.label }}
                    </NTag>
                  </div>
                  <div class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
                    {{ entry.item.id }} · v{{ entry.item.version }} · {{ entry.item.signed ? `已签名（${formatPublisher(entry.item.publisher)}）` : '未签名' }}
                  </div>
                </div>
                <div class="shrink-0 pt-0.5">
                  <NSwitch
                    v-if="hasPermission('plugin:manage')"
                    size="small"
                    :value="entry.item.enabled"
                    :disabled="entry.item.state === 'invalid' || toggling === entry.item.id"
                    @update:value="value => handleToggle(entry.item, value)"
                  />
                  <NTag v-else size="small" :bordered="false">
                    {{ entry.item.enabled ? '已启用' : '已停用' }}
                  </NTag>
                </div>
              </div>

              <!-- 简介 -->
              <p v-if="entry.card.summary" class="mt-2.5 text-xs leading-relaxed" :class="isDesktop ? 'text-[#B5A99D]' : 'text-muted-foreground'">
                {{ entry.card.summary }}
              </p>

              <!-- 能力标签 -->
              <div v-if="entry.item.capabilities.length > 0" class="mt-3.5 flex flex-wrap items-center gap-1.5">
                <NTag
                  v-for="capability in entry.item.capabilities"
                  :key="capability"
                  size="tiny"
                  :bordered="false"
                  :type="isDangerousCapability(capability) ? 'warning' : 'default'"
                >
                  {{ capabilityLabel(capability) }}
                </NTag>
              </div>

              <!-- 状态提示 / 异常信息 -->
              <p v-if="entry.item.message" class="mt-2.5 text-xs leading-relaxed" :class="isDesktop ? 'text-[#C89F72]' : 'text-amber-600 dark:text-amber-400'">
                {{ entry.item.message }}
              </p>
              <p
                v-if="entry.item.runtime.state === 'crashed' || entry.item.runtime.restarts > 0"
                class="mt-1.5 text-xs text-rose-600 dark:text-rose-400"
              >
                <span v-if="entry.item.runtime.pid">进程 {{ entry.item.runtime.pid }} · </span>
                <span v-if="entry.item.runtime.restarts > 0">已尝试重启 {{ entry.item.runtime.restarts }} 次</span>
              </p>

              <!-- 底部操作栏 -->
              <div class="mt-auto pt-4">
                <div
                  class="flex flex-wrap items-center gap-2 border-t pt-3.5"
                  :class="isDesktop ? 'border-[#2B241D]' : 'border-border/70'"
                >
                  <NButton size="tiny" secondary @click="openDetail(entry.item)">
                    详情
                  </NButton>
                  <NButton
                    v-if="entry.item.enabled && (entry.item.uiSlot === 'tunnel' || entry.item.uiSlot === 'tunnel-frp') && hasPermission('tunnel:read')"
                    size="tiny"
                    type="primary"
                    @click="openTunnelPanel(entry.item.uiSlot)"
                  >
                    {{ entry.item.uiSlot === 'tunnel-frp' ? '穿透面板' : '联机面板' }}
                  </NButton>
                  <NButton v-if="hasConfigOrActions(entry.item)" size="tiny" secondary @click="openConfig(entry.item)">
                    配置
                  </NButton>
                  <NButton size="tiny" secondary @click="openLogs(entry.item)">
                    日志
                  </NButton>
                  <NButton
                    v-if="hasPermission('plugin:manage') && entry.item.enabled"
                    size="tiny"
                    secondary
                    :loading="restartingId === entry.item.id"
                    @click="handleRestart(entry.item)"
                  >
                    重启
                  </NButton>
                  <NButton
                    v-if="hasPermission('plugin:manage') && entry.item.state === 'missing_license'"
                    size="tiny"
                    secondary
                    @click="licenseVisible = true"
                  >
                    激活授权
                  </NButton>
                  <NButton
                    v-if="hasPermission('plugin:manage') && entry.action.action === 'subscribe'"
                    size="tiny"
                    type="primary"
                    :loading="supportLoading"
                    @click="handleSubscribe"
                  >
                    {{ entry.action.label }}
                  </NButton>
                  <NButton
                    v-if="hasPermission('plugin:manage')"
                    size="tiny"
                    type="error"
                    quaternary
                    class="ml-auto"
                    @click="handleUninstall(entry.item)"
                  >
                    卸载
                  </NButton>
                </div>
              </div>
            </div>
          </div>
        </NSpin>
      </NTabPane>

      <!-- 可获取 -->
      <NTabPane name="obtainable" :tab="`可获取 (${shelfCount})`">
        <NSpin :show="loading">
          <div v-if="loadFailed && !list" class="flex flex-col items-center justify-center gap-3 py-12 text-center">
            <p class="text-sm" :class="isDesktop ? 'text-[#9E9388]' : 'text-muted-foreground'">
              暂时读不到插件列表，不影响面板其他功能
            </p>
            <NButton size="small" secondary @click="loadPlugins">
              重新加载
            </NButton>
          </div>

          <p v-else-if="shelfCount === 0" class="py-12 text-center text-sm" :class="isDesktop ? 'text-[#9E9388]' : 'text-muted-foreground'">
            {{ keyword ? '没有匹配的插件，换个关键词试试' : '暂时没有可获取的插件' }}
          </p>

          <div v-else class="space-y-6 pt-2">
            <section v-for="group in shelfGroups" :key="group.key" class="space-y-3">
              <div class="space-y-0.5">
                <h3 class="text-sm font-semibold" :class="isDesktop ? 'text-[#F6EFE8]' : 'text-foreground'">
                  {{ group.title }}
                </h3>
                <p class="text-xs" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
                  {{ groupSimpleDesc(group.key) }}
                </p>
              </div>

              <div class="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <div
                  v-for="entry in group.entries"
                  :key="entry.item.id"
                  class="flex min-w-0 flex-col rounded-xl border p-4 transition-colors"
                  :class="isDesktop
                    ? 'border-[#2E2720] bg-[#181512] hover:border-[#3E352B]'
                    : 'border-border bg-card hover:border-border/80'"
                >
                  <!-- 标题行：左主标题 + 次要来源，右状态标签 -->
                  <div class="flex items-start justify-between gap-3">
                    <div class="min-w-0 space-y-1">
                      <div class="text-[15px] font-semibold leading-snug" :class="isDesktop ? 'text-[#F6EFE8]' : 'text-foreground'">
                        {{ entry.item.name }}
                      </div>
                      <div class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
                        {{ shelfSubtitle(entry) }}
                      </div>
                    </div>
                    <NTag size="small" :bordered="false" :type="entry.card.type" class="shrink-0">
                      {{ entry.card.label }}
                    </NTag>
                  </div>

                  <!-- 简介 -->
                  <p class="mt-2.5 text-xs leading-relaxed" :class="isDesktop ? 'text-[#B5A99D]' : 'text-muted-foreground'">
                    {{ entry.card.summary }}
                  </p>

                  <!-- 能力标签 -->
                  <div v-if="entry.item.capabilities.length > 0" class="mt-3.5 flex flex-wrap items-center gap-1.5">
                    <NTag
                      v-for="capability in entry.item.capabilities"
                      :key="capability"
                      size="tiny"
                      :bordered="false"
                      :type="isDangerousCapability(capability) ? 'warning' : 'default'"
                    >
                      {{ capabilityLabel(capability) }}
                    </NTag>
                  </div>

                  <!-- 底部操作按钮：严格左右占满整行宽度 -->
                  <div class="mt-auto pt-4">
                    <div
                      class="border-t pt-3.5"
                      :class="isDesktop ? 'border-[#2B241D]' : 'border-border/70'"
                    >
                      <div v-if="hasShelfPrimaryAction(entry)" class="grid grid-cols-2 gap-2.5">
                        <NButton block size="small" secondary @click="openDetail(entry.item)">
                          详情
                        </NButton>
                        <NButton
                          v-if="entry.action.action === 'subscribe'"
                          block
                          size="small"
                          type="primary"
                          :loading="supportLoading"
                          @click="handleSubscribe"
                        >
                          {{ entry.action.label }}
                        </NButton>
                        <NButton
                          v-else
                          block
                          size="small"
                          type="primary"
                          @click="importVisible = true"
                        >
                          {{ entry.action.label }}
                        </NButton>
                      </div>
                      <NButton v-else block size="small" secondary @click="openDetail(entry.item)">
                        详情
                      </NButton>
                    </div>
                  </div>
                </div>
              </div>
            </section>
          </div>
        </NSpin>
      </NTabPane>

      <!-- 调用记录 -->
      <NTabPane name="audit" tab="调用记录">
        <NSpin :show="loading">
          <div class="space-y-3 pt-2">
            <div class="flex flex-wrap items-baseline justify-between gap-2">
              <span class="text-sm font-semibold" :class="isDesktop ? 'text-[#F6EFE8]' : 'text-foreground'">
                调用记录
              </span>
              <span class="text-xs" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
                由面板统一记录，插件无法篡改；越权调用也会留痕
              </span>
            </div>

            <p v-if="!audit || audit.records.length === 0" class="py-8 text-center text-xs" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
              还没有插件调用记录
            </p>

            <template v-else>
              <ul class="space-y-2">
                <li
                  v-for="record in audit.records"
                  :key="`${record.at}-${record.id}`"
                  class="rounded-xl border px-3.5 py-2.5 text-xs space-y-1"
                  :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
                >
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="font-medium" :class="isDesktop ? 'text-[#F6EFE8]' : 'text-foreground'">{{ record.pluginId }}</span>
                    <code class="text-[11px] opacity-85">{{ record.action }}</code>
                    <NTag size="tiny" :bordered="false" :type="AUDIT_OUTCOME_META[record.outcome]?.type ?? 'default'">
                      {{ AUDIT_OUTCOME_META[record.outcome]?.label ?? record.outcome }}
                    </NTag>
                    <span class="ml-auto text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
                      {{ formatAuditTime(record.at) }} · {{ record.durationMs }} ms
                    </span>
                  </div>
                  <div v-if="formatAuditParams(record.params)" class="text-[11px] break-all" :class="isDesktop ? 'text-[#9E9388]' : 'text-muted-foreground'">
                    {{ formatAuditParams(record.params) }}
                  </div>
                  <div v-if="record.message" class="text-[11px]" :class="isDesktop ? 'text-[#C89F72]' : 'text-amber-600 dark:text-amber-400'">
                    {{ record.message }}
                  </div>
                </li>
              </ul>
              <p class="text-[11px] break-all" :class="isDesktop ? 'text-[#7F7469]' : 'text-muted-foreground'">
                原始记录目录：{{ audit.auditRoot }}
              </p>
            </template>
          </div>
        </NSpin>
      </NTabPane>
    </NTabs>

    <!-- 商业插件离线获取弹窗（替代页面横幅） -->
    <NModal
      v-model:show="contactVisible"
      preset="card"
      class="max-w-md"
      title="获取商业插件与授权"
    >
      <div v-if="support" class="space-y-4 text-sm">
        <p class="text-xs leading-relaxed" :class="isDesktop ? 'text-[#B5A99D]' : 'text-muted-foreground'">
          面板暂不支持在线下单支付，请联系以下渠道获取插件包与授权文件。
        </p>

        <div class="space-y-2">
          <div
            v-if="support.contact.wechat"
            class="flex items-center justify-between gap-3 rounded-lg border px-3 py-2"
            :class="isDesktop ? 'border-[#322B24] bg-[#14110E]' : 'border-border bg-background'"
          >
            <div class="min-w-0">
              <div class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
                微信
              </div>
              <div class="font-mono text-sm font-medium select-all">
                {{ support.contact.wechat }}
              </div>
            </div>
            <NButton size="tiny" secondary @click="copyContactValue(support.contact.wechat, '微信号')">
              复制
            </NButton>
          </div>

          <div
            v-if="support.contact.qqGroup"
            class="flex items-center justify-between gap-3 rounded-lg border px-3 py-2"
            :class="isDesktop ? 'border-[#322B24] bg-[#14110E]' : 'border-border bg-background'"
          >
            <div class="min-w-0">
              <div class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
                QQ 群
              </div>
              <div class="font-mono text-sm font-medium select-all">
                {{ support.contact.qqGroup }}
              </div>
            </div>
            <NButton size="tiny" secondary @click="copyContactValue(support.contact.qqGroup, 'QQ 群号')">
              复制
            </NButton>
          </div>

          <div
            v-if="support.contact.feishu"
            class="flex items-center justify-between gap-3 rounded-lg border px-3 py-2"
            :class="isDesktop ? 'border-[#322B24] bg-[#14110E]' : 'border-border bg-background'"
          >
            <div class="min-w-0">
              <div class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
                飞书
              </div>
              <div class="text-xs break-all">
                {{ support.contact.feishu }}
              </div>
            </div>
            <NButton size="tiny" secondary @click="copyContactValue(support.contact.feishu, '飞书链接')">
              复制
            </NButton>
          </div>
        </div>

        <p v-if="support.contact.noteHint" class="text-xs" :class="isDesktop ? 'text-[#9E9388]' : 'text-muted-foreground'">
          {{ support.contact.noteHint }}
        </p>

        <div
          class="flex items-center justify-between gap-2 border-t pt-3"
          :class="isDesktop ? 'border-[#2B241D]' : 'border-border/70'"
        >
          <span class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
            拿到激活码与包后激活并导入即可
          </span>
          <div class="flex items-center gap-2 shrink-0">
            <NButton v-if="hasPermission('plugin:manage')" size="small" secondary @click="openLicenseFromContact">
              已有激活码？去激活
            </NButton>
            <NButton v-if="support.contact.repository" size="small" quaternary @click="openRepository">
              项目文档
            </NButton>
            <NButton size="small" type="primary" @click="contactVisible = false">
              知道了
            </NButton>
          </div>
        </div>
      </div>

      <div v-else class="space-y-3 text-sm">
        <p class="text-xs leading-relaxed" :class="isDesktop ? 'text-[#B5A99D]' : 'text-muted-foreground'">
          当前账号无权查看授权联系方式，请联系面板管理员获取商业插件包与授权文件。
        </p>
        <div class="flex justify-end">
          <NButton size="small" type="primary" @click="contactVisible = false">
            知道了
          </NButton>
        </div>
      </div>
    </NModal>

    <PluginDetailDialog v-model:show="detailVisible" :item="detailItem" />
    <PluginImportDialog v-model:show="importVisible" @imported="handleImported" />
    <PluginLicenseDialog
      v-model:show="licenseVisible"
      :variant="variant"
      @activated="loadPlugins"
    />

    <NModal
      v-model:show="configVisible"
      preset="card"
      class="max-w-xl"
      :title="configItem ? `${configItem.configSchema?.title || '插件配置'} · ${configItem.name}` : '插件配置'"
    >
      <PluginConfigForm
        v-if="configItem"
        :plugin-id="configItem.id"
        :schema="configItem.configSchema"
        :actions="configItem.actions"
        :enabled="configItem.enabled"
        @saved="loadPlugins"
      />
    </NModal>

    <PluginLogsModal
      v-model:show="logsVisible"
      :plugin-id="logsItem?.id ?? null"
      :plugin-name="logsItem?.name"
    />

    <NModal
      v-model:show="tunnelModalVisible"
      preset="card"
      :title="activeTunnelSlot === 'tunnel-frp' ? '内网穿透（FRP）' : '异地组网（EasyTier）'"
      style="width: 960px; max-width: 95vw;"
    >
      <FrpWorkbench v-if="activeTunnelSlot === 'tunnel-frp'" variant="web" />
      <TunnelWorkbench v-else variant="web" />
    </NModal>
  </div>
</template>
