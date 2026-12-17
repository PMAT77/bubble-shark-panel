<script setup lang="ts">
import { NAlert, NButton, NCheckbox, NFlex, NInput, NModal, NProgress, NText, NUpload, NUploadDragger, useThemeVars } from 'naive-ui'
import type { UploadFileInfo, UploadInst, UploadOnChange } from 'naive-ui'
import { CloudUpload, FileArchive, Info } from 'lucide-vue-next'
import { computed, ref, watch } from 'vue'
import type { ModImportInspection, ModImportItemInspection, ModImportItemResult, ModImportLimits } from '../../../../../../shared/contracts/mod'
import apiMod from '@/api/modules/mod'
import { validateModImportIds } from '../modImportPresentation'

const props = defineProps<{ show: boolean, instanceId: string, stopped: boolean, existingIds: string[] }>()
const { auth: hasPermission } = useAppAuth()
const emit = defineEmits<{ 'update:show': [value: boolean], imported: [installedIds: string[]] }>()
const themeVars = useThemeVars()
const uploadRef = ref<UploadInst | null>(null)
const preview = ref<ModImportInspection | null>(null)
const rows = ref<Array<Omit<ModImportItemInspection, 'workshopId'> & { workshopId: string }>>([])
const results = ref<ModImportItemResult[]>([])
const retryBlocked = ref(false)
const overwrite = ref(false)
const busy = ref(false)
const submitting = ref(false)
const percent = ref(0)
const error = ref('')
const fileName = ref('')
const fileSize = ref<number | null>(null)
const limits = ref<ModImportLimits | null>(null)
const limitsLoading = ref(false)
const remoteBlacklistMap = ref<Record<string, string>>({})
let controller: AbortController | null = null
let previewInstance = ''
let limitsRequest = 0
let dialogRequest = 0
const emptyFileList: UploadFileInfo[] = []
const uploadDisabled = computed(() => !limits.value || busy.value || submitting.value)
const uploadThemeOverrides = computed(() => ({
  draggerColor: themeVars.value.actionColor,
  draggerBorder: `1px dashed ${themeVars.value.borderColor}`,
  draggerBorderHover: `1px dashed ${themeVars.value.primaryColor}`,
  borderRadius: themeVars.value.borderRadius,
}))
const importThemeStyle = computed(() => ({
  '--import-border': themeVars.value.dividerColor,
  '--import-surface-hover': themeVars.value.hoverColor,
  '--import-text': themeVars.value.textColor1,
  '--import-text-muted': themeVars.value.textColor3,
  '--import-accent': themeVars.value.primaryColor,
  '--import-accent-hover': themeVars.value.primaryColorHover,
  '--import-accent-soft': `color-mix(in srgb, ${themeVars.value.primaryColor} 12%, transparent)`,
  '--import-radius': themeVars.value.borderRadius,
}))
const resultById = computed(() => new Map(results.value.map(item => [item.itemId, item])))
const pendingRows = computed(() => rows.value.filter(item => resultById.value.get(item.itemId)?.status !== 'installed'))
const existingCount = computed(() => pendingRows.value.filter(item => props.existingIds.includes(item.workshopId.trim())).length)
const mergedBlacklistedIds = computed(() => ({
  ...remoteBlacklistMap.value,
  ...preview.value?.blacklistedWorkshopIds,
}))
const idErrors = computed(() => validateModImportIds(rows.value, preview.value?.reservedWorkshopIds ?? [], mergedBlacklistedIds.value))
const summary = computed(() => ({
  installed: results.value.filter(item => item.status === 'installed').length,
  failed: results.value.filter(item => item.status === 'failed').length,
  notProcessed: results.value.filter(item => item.status === 'not_processed').length,
}))
const canCommit = computed(() => hasPermission('mod:install') && !!preview.value && pendingRows.value.length > 0
  && idErrors.value.size === 0 && props.stopped && (!existingCount.value || overwrite.value)
  && !retryBlocked.value && !busy.value && !submitting.value && !!limits.value)
const errorMessage = (value: unknown) => value instanceof Error ? value.message : (value as { error?: string })?.error || '操作失败，请重试'
const formatMiB = (bytes: number) => Math.round(bytes / 1024 ** 2)
const fileSizeLabel = computed(() => fileSize.value === null ? '' : formatFileSize(fileSize.value))

function formatFileSize(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const rounded = unit > 0 && value < 10 ? Math.round(value * 10) / 10 : Math.round(value)
  return `${rounded} ${units[unit]}`
}

function formatLimitSize(bytes: number) {
  const gib = bytes / 1024 ** 3
  return gib >= 1 && Number.isInteger(gib) ? `${gib} GB` : `${formatMiB(bytes)} MiB`
}

function openFilePicker() {
  if (uploadDisabled.value) return
  uploadRef.value?.openOpenFileDialog()
}

const handleUploadChange: UploadOnChange = ({ file }) => {
  if (file.file) void selectFile(file.file)
}

async function discard() {
  const old = preview.value
  preview.value = null
  rows.value = []
  results.value = []
  retryBlocked.value = false
  if (old) await apiMod.discardImport(previewInstance, old.importId).catch(() => {})
}
async function close() {
  if (submitting.value) return
  controller?.abort()
  await discard()
  emit('update:show', false)
}
async function selectFile(file: File) {
  error.value = ''
  if (!/\.zip$/i.test(file.name)) { error.value = '请选择 Mod 的 ZIP 文件'; return }
  if (!limits.value) { error.value = '导入限制尚未加载，请重试'; return }
  if (file.size > limits.value.maxArchiveBytes) { error.value = `文件超过上传上限 ${formatMiB(limits.value.maxArchiveBytes)} MiB`; return }
  await discard()
  busy.value = true
  percent.value = 0
  overwrite.value = false
  fileName.value = file.name
  fileSize.value = file.size
  const upload = new AbortController()
  controller = upload
  const uploadInstance = props.instanceId
  previewInstance = uploadInstance
  try {
    const { data } = await apiMod.inspectImport(uploadInstance, file, upload.signal, value => percent.value = value)
    if (upload.signal.aborted || !props.show || uploadInstance !== props.instanceId) {
      await apiMod.discardImport(uploadInstance, data.importId)
      return
    }
    preview.value = data
    rows.value = data.items.map(item => ({ ...item, workshopId: item.workshopId ?? '' }))
  }
  catch (value) { if (!upload.signal.aborted) error.value = errorMessage(value) }
  finally { if (controller === upload) busy.value = false }
}
async function commit() {
  if (!canCommit.value || !preview.value) return
  submitting.value = true
  error.value = ''
  const instanceId = props.instanceId
  try {
    const { data } = await apiMod.commitImport(instanceId, { importId: preview.value.importId,
      items: pendingRows.value.map(item => ({ itemId: item.itemId, workshopId: item.workshopId.trim() })), overwrite: overwrite.value })
    if (!props.show || instanceId !== props.instanceId) return
    results.value = data.results
    retryBlocked.value = data.retryBlocked
    error.value = data.error ?? ''
    if (data.riskTip) faToast.warning(data.riskTip)
    if (!data.summary.remaining) {
      faToast.success(`已导入 ${data.summary.installed} 个 Mod`)
      preview.value = null
      emit('update:show', false)
    }
    emit('imported', data.results.filter(item => item.status === 'installed').map(item => item.workshopId))
  }
  catch (value) { error.value = errorMessage(value) }
  finally { submitting.value = false }
}
async function loadLimits(instanceId: string) {
  const request = ++limitsRequest
  limits.value = null
  limitsLoading.value = true
  error.value = ''
  try {
    const { data } = await apiMod.getImportLimits(instanceId)
    if (request === limitsRequest && props.show && instanceId === props.instanceId) limits.value = data
  }
  catch (value) {
    if (request === limitsRequest && props.show && instanceId === props.instanceId) error.value = errorMessage(value)
  }
  finally { if (request === limitsRequest) limitsLoading.value = false }
}
watch(() => [props.show, props.instanceId] as const, async ([show]) => {
  const dialog = ++dialogRequest
  ++limitsRequest
  controller?.abort()
  busy.value = false
  limits.value = null
  limitsLoading.value = false
  await discard()
  if (dialog !== dialogRequest || !show) return
  fileName.value = ''
  fileSize.value = null
  error.value = ''
  overwrite.value = false
  const instanceId = props.instanceId
  if (hasPermission('mod:read') || hasPermission('settings:read')) {
    void apiMod.getGlobalModBlacklist()
      .then((res) => {
        if (dialog === dialogRequest && props.show && instanceId === props.instanceId) {
          remoteBlacklistMap.value = Object.fromEntries(res.data.items.map(item => [item.workshopId, item.reason]))
        }
      })
      .catch(() => {})
  }
  await loadLimits(instanceId)
}, { immediate: true })
</script>

<template>
  <NModal :show="show" preset="card" title="从本地导入 Mod" :segmented="{ footer: 'soft' }" style="width: min(480px, 92vw)"
    :mask-closable="!submitting" :close-on-esc="!submitting" @update:show="close">
    <div class="local-import" :style="importThemeStyle">
      <p v-if="results.length" role="status">已安装 {{ summary.installed }} 个 · 失败 {{ summary.failed }} 个<span v-if="summary.notProcessed"> · 未处理 {{ summary.notProcessed }} 个</span>。成功项已保留。</p>
      <div class="min-h-0 flex-1 overflow-y-auto space-y-3">
        <div class="space-y-2">
          <NUpload
            ref="uploadRef"
            class="import-upload"
            :class="{ 'import-upload--busy': busy }"
            :theme-overrides="uploadThemeOverrides"
            :file-list="emptyFileList"
            :max="1"
            accept=".zip"
            :show-file-list="false"
            :default-upload="false"
            :disabled="uploadDisabled"
            @change="handleUploadChange"
          >
            <NUploadDragger
              class="import-dropzone"
              :class="{ 'import-dropzone--selected': !!fileName, 'import-dropzone--interactive': !uploadDisabled }"
            >
              <div v-if="!fileName" class="import-dropzone__empty">
                <span class="import-dropzone__icon" aria-hidden="true"><CloudUpload :size="22" :stroke-width="1.75" /></span>
                <button type="button" class="import-dropzone__title" :disabled="uploadDisabled" @click.stop="openFilePicker">
                  点击选择或拖拽 ZIP 文件到此处
                </button>
                <NText v-if="limits" depth="3" class="import-dropzone__hint">
                  支持单包内含多个 Mod · 压缩包上限 {{ formatLimitSize(limits.maxArchiveBytes) }}，解压后上限 {{ formatLimitSize(limits.maxTotalUncompressedBytes) }}
                </NText>
                <NText v-else-if="limitsLoading" depth="3" class="import-dropzone__hint">正在读取导入限制…</NText>
              </div>
              <template v-else>
                <div class="import-file">
                  <span class="import-file__icon" aria-hidden="true"><FileArchive :size="18" :stroke-width="1.75" /></span>
                  <div class="import-file__meta">
                    <span class="import-file__name" :title="fileName">{{ fileName }}</span>
                    <NText depth="3" class="import-file__size">{{ fileSizeLabel }}</NText>
                  </div>
                  <NButton class="import-file__reselect" size="small" secondary :disabled="uploadDisabled" @click.stop="openFilePicker">
                    重新选择
                  </NButton>
                </div>
                <div v-if="busy" class="import-progress">
                  <div class="import-progress__row">
                    <NProgress class="import-progress__bar" type="line" :percentage="percent" :show-indicator="false" />
                    <span class="import-progress__percent">{{ percent }}%</span>
                  </div>
                  <p class="import-progress__label">{{ percent === 100 ? '正在分析…' : '正在上传…' }}</p>
                </div>
              </template>
            </NUploadDragger>
          </NUpload>
          <p class="import-note">
            <Info class="import-note__icon" :size="13" aria-hidden="true" />
            <NText depth="3" class="import-note__text">导入后的新增 Mod 将默认保持禁用状态</NText>
          </p>
        </div>
        <template v-if="preview">
          <p>{{ rows.length }} 个 Mod · {{ preview.fileCount }} 个文件 · {{ (preview.sizeBytes / 1024 ** 2).toFixed(2) }} MiB</p>
          <NAlert v-for="warning in preview.warnings.filter(value => !rows.some(item => item.warnings.includes(value)))" :key="warning" type="warning">{{ warning }}</NAlert>
          <div class="space-y-2">
            <article v-for="item in rows" :key="item.itemId" class="import-item">
              <div class="flex flex-wrap items-start justify-between gap-2">
                <span class="min-w-0 break-words font-medium">{{ item.name ?? '名称未知' }}</span>
                <span class="text-sm">{{ resultById.get(item.itemId)?.status === 'installed' ? '已安装'
                  : resultById.get(item.itemId)?.status === 'failed' ? '安装失败'
                    : resultById.get(item.itemId)?.status === 'not_processed' ? '未处理'
                      : props.existingIds.includes(item.workshopId.trim()) ? '覆盖已有 Mod' : '新增 Mod（默认禁用）' }}</span>
              </div>
              <p class="break-all text-xs"><NText depth="3">{{ item.directory === '.' ? 'ZIP 根目录' : item.directory }} · {{ item.version ?? '版本未知' }} · {{ item.fileCount }} 个文件</NText></p>
              <NInput v-model:value="item.workshopId" placeholder="填写 Workshop ID" :input-props="{ 'aria-label': `Workshop ID：${item.name ?? item.directory}`,
                'aria-invalid': idErrors.has(item.itemId), 'aria-describedby': idErrors.has(item.itemId) ? `mod-import-error-${item.itemId}` : undefined }"
                :status="idErrors.has(item.itemId) ? 'error' : undefined" :disabled="submitting || resultById.get(item.itemId)?.status === 'installed'" />
              <p v-if="idErrors.has(item.itemId)" :id="`mod-import-error-${item.itemId}`" class="text-sm"><NText type="error">{{ idErrors.get(item.itemId) }}</NText></p>
              <p v-if="resultById.get(item.itemId)?.error" class="break-words text-sm">{{ resultById.get(item.itemId)?.error }}</p>
              <details v-if="item.warnings.length || item.idCandidates.length > 1" class="text-sm">
                <summary class="cursor-pointer">更多信息</summary>
                <p v-if="item.idCandidates.length > 1">ID 候选：{{ item.idCandidates.map(value => `${value.workshopId}（${value.source === 'filename' ? '文件名' : '目录'}）`).join('、') }}</p>
                <p v-for="warning in item.warnings" :key="warning">{{ warning }}</p>
              </details>
            </article>
          </div>
          <p class="text-sm"><NText depth="3">依赖缺失时可在下载队列中手动补齐；本地内容的 Workshop 更新时间为未知。</NText></p>
        </template>
      </div>
      <NCheckbox v-if="preview && existingCount" v-model:checked="overwrite" :disabled="submitting">覆盖已有 Mod（{{ existingCount }} 个），保留启用状态、配置和顺序</NCheckbox>
      <NAlert v-if="preview && !stopped" type="warning">可以上传和预览；请先停止实例，再确认安装。</NAlert>
      <NAlert v-if="error" type="error" class="max-h-32 overflow-y-auto">{{ error }}</NAlert>
      <NButton v-if="!limits && !limitsLoading && error" size="small" class="self-start" @click="loadLimits(instanceId)">重试读取导入限制</NButton>
    </div>
    <template #footer>
      <NFlex justify="end" :size="8">
        <NButton :disabled="submitting" @click="close">{{ results.length ? '关闭' : '取消' }}</NButton>
        <NButton v-if="hasPermission('mod:install')" type="primary" :loading="busy || submitting" :disabled="!canCommit" @click="commit">
          {{ results.length ? '重试失败项' : '确认安装' }}
        </NButton>
      </NFlex>
    </template>
  </NModal>
</template>

<style scoped>
.local-import {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-height: calc(100dvh - 220px);
}

.import-upload--busy :deep(.n-upload-trigger--disabled) {
  opacity: 1;
  cursor: default;
}

.import-upload--busy :deep(.n-upload-dragger--disabled) {
  cursor: progress;
}

.import-dropzone {
  padding: 22px 18px 20px;
}

.import-dropzone--selected {
  padding: 12px 14px;
  text-align: left;
}

.import-dropzone--interactive:hover {
  background-color: var(--import-surface-hover);
}

.import-dropzone__empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.import-dropzone__icon {
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  margin-bottom: 4px;
  border-radius: var(--import-radius);
  background: var(--import-accent-soft);
  color: var(--import-accent);
}

.import-dropzone__title {
  appearance: none;
  margin: 0;
  padding: 2px 4px;
  border: 0;
  border-radius: var(--import-radius);
  background: transparent;
  color: var(--import-text);
  font: inherit;
  font-size: 14px;
  font-weight: 500;
  line-height: 1.5;
  cursor: pointer;
}

.import-dropzone__title:hover:not(:disabled) {
  color: var(--import-accent-hover);
}

.import-dropzone__title:disabled {
  color: var(--import-text-muted);
  cursor: not-allowed;
}

.import-dropzone__title:focus-visible {
  outline: 2px solid var(--import-accent);
  outline-offset: 3px;
}

.import-dropzone__hint {
  display: block;
  max-width: 100%;
  font-size: 12px;
  line-height: 1.65;
  text-wrap: balance;
}

.import-note {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin: 0;
  color: var(--import-text-muted);
}

.import-note__icon {
  flex: none;
  margin-top: 3px;
}

.import-note__text {
  font-size: 12px;
  line-height: 1.6;
}

.import-file {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-width: 0;
}

.import-file__icon {
  display: grid;
  flex: none;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: var(--import-radius);
  background: var(--import-accent-soft);
  color: var(--import-accent);
}

.import-file__meta {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.import-file__name {
  display: block;
  overflow: hidden;
  color: var(--import-text);
  font-size: 14px;
  font-weight: 500;
  line-height: 1.45;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.import-file__size {
  font-size: 12px;
  line-height: 1.4;
}

.import-file__reselect {
  flex: none;
}

.import-progress {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--import-border);
}

.import-progress__row {
  display: flex;
  align-items: center;
  gap: 12px;
}

.import-progress__bar {
  flex: 1;
  min-width: 0;
}

.import-progress__percent {
  flex: none;
  min-width: 4ch;
  color: var(--import-text);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  line-height: 1.4;
  text-align: right;
  white-space: nowrap;
}

.import-progress__label {
  margin: 6px 0 0;
  color: var(--import-text-muted);
  font-size: 12px;
  line-height: 1.4;
}

.import-item {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--import-border);
  border-radius: var(--import-radius);
}
</style>
