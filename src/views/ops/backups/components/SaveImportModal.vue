<script setup lang="ts">
import type { SaveImportCandidate, SaveImportProbeResult, SaveImportResult, SaveImportTokenSource } from '@/api/modules/backup'
import type { SelectOption, UploadFileInfo, UploadInst, UploadOnChange } from 'naive-ui'
import { NAlert, NButton, NFlex, NInput, NModal, NProgress, NSelect, NTag, NText, NUpload, NUploadDragger, useDialog, useThemeVars } from 'naive-ui'
import { CheckCircle2, CloudUpload, FileArchive, TriangleAlert } from 'lucide-vue-next'
import { computed, h, ref, useId, watch } from 'vue'
import { useRouter } from 'vue-router'
import apiBackup from '@/api/modules/backup'
import { routeToDstModList } from '@/navigation/game-routes'
import { collectSaveImportNotices } from './saveImportResultPresentation'

defineOptions({
  name: 'SaveImportModal',
})

const props = defineProps<{
  show: boolean
  instanceId: string | null
  instanceName: string
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  'imported': []
}>()

const dialog = useDialog()
const themeVars = useThemeVars()
const router = useRouter()
const { auth: hasPermission } = useAppAuth()
const tokenInputId = useId()

const canReadMods = computed(() => hasPermission('mod:read'))
function openMissingMods() {
  if (!props.instanceId || !canReadMods.value) return
  emit('update:show', false)
  void router.push(routeToDstModList(props.instanceId, 'subscribed'))
}

/** 与服务端上传上限默认值对齐的前置校验：超限直接本地拦截，不发起上传 */
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024
const ACCEPT_EXTENSIONS = ['.zip', '.tar.gz', '.tgz']
const emptyFileList: UploadFileInfo[] = []

const uploadRef = ref<UploadInst | null>(null)
const selectedFile = ref<File | null>(null)
const uploading = ref(false)
const uploadPercent = ref(0)
const uploadError = ref<string | null>(null)
const submitting = ref(false)
const confirmDialogOpen = ref(false)
const probeResult = ref<SaveImportProbeResult | null>(null)
const selectedPath = ref<string | null>(null)
const clusterToken = ref('')
const importResult = ref<SaveImportResult | null>(null)
let uploadSeq = 0

const uploadDisabled = computed(() => uploading.value || submitting.value)

const uploadThemeOverrides = computed(() => ({
  draggerColor: themeVars.value.actionColor,
  draggerBorder: `1px dashed ${themeVars.value.borderColor}`,
  draggerBorderHover: `1px dashed ${themeVars.value.primaryColor}`,
  borderRadius: themeVars.value.borderRadius,
}))

const importThemeStyle = computed(() => ({
  '--import-border': themeVars.value.dividerColor,
  '--import-surface': themeVars.value.actionColor,
  '--import-surface-hover': themeVars.value.hoverColor,
  '--import-text': themeVars.value.textColor1,
  '--import-text-secondary': themeVars.value.textColor2,
  '--import-text-muted': themeVars.value.textColor3,
  '--import-accent': themeVars.value.primaryColor,
  '--import-accent-hover': themeVars.value.primaryColorHover,
  '--import-accent-soft': `color-mix(in srgb, ${themeVars.value.primaryColor} 12%, transparent)`,
  '--import-warning': themeVars.value.warningColor,
  '--import-warning-text': `color-mix(in srgb, ${themeVars.value.warningColor} 65%, ${themeVars.value.textColor1})`,
  '--import-success': themeVars.value.successColor,
  '--import-radius': themeVars.value.borderRadius,
}))

const resultNotices = computed(() => importResult.value
  ? collectSaveImportNotices(importResult.value)
  : { warnings: [], notes: [] })

const selectedCandidate = computed<SaveImportCandidate | null>(() => {
  const candidates = probeResult.value?.candidates ?? []
  return candidates.find(item => item.clusterPath === selectedPath.value) ?? null
})

const candidateOptions = computed<SelectOption[]>(() => {
  return (probeResult.value?.candidates ?? []).map((candidate) => {
    const label = candidate.clusterName
      ? `${candidate.dirName}（${candidate.clusterName}）`
      : candidate.dirName
    return { label, value: candidate.clusterPath }
  })
})

const tokenSourceLabels: Record<SaveImportTokenSource, string> = {
  provided: '导入时填写',
  existing: '沿用实例已有',
  source: '源档自带',
  none: '未配置',
}

const tokenPlaceholder = computed(() => selectedCandidate.value?.hasTokenFile
  ? '留空沿用源档令牌，填写可覆盖（pds- 开头）'
  : '留空沿用实例令牌，公网需填 pds- 开头令牌')

const selectedWorldsText = computed(() => {
  const candidate = selectedCandidate.value
  if (!candidate) return '无'
  return candidate.worlds?.map(world => `${world.displayName}${world.enabled ? '' : '（已停用）'}`).join('、')
    || candidate.shards.map(shardLabel).join('、')
    || '无'
})

const importedWorldsText = computed(() => {
  const result = importResult.value
  if (!result) return '无'
  return result.importedWorlds?.map(world => `${world.displayName}${world.enabled ? '' : '（已停用）'}`).join('、')
    || result.importedShards.map(shardLabel).join('、')
    || '无'
})

const canSubmit = computed(() => Boolean(props.instanceId) && Boolean(selectedCandidate.value) && !submitting.value && !confirmDialogOpen.value)

function resetForm() {
  uploadSeq += 1
  selectedFile.value = null
  uploading.value = false
  uploadPercent.value = 0
  uploadError.value = null
  submitting.value = false
  confirmDialogOpen.value = false
  probeResult.value = null
  selectedPath.value = null
  clusterToken.value = ''
  importResult.value = null
}

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  }
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function shardLabel(shard: 'master' | 'caves'): string {
  return shard === 'master' ? '主世界' : '洞穴'
}

function openFilePicker() {
  if (uploadDisabled.value) return
  uploadRef.value?.openOpenFileDialog()
}

const handleUploadChange: UploadOnChange = ({ file }) => {
  if (file.file) {
    selectFile(file.file)
  }
}

function selectFile(file: File) {
  uploadSeq += 1
  probeResult.value = null
  selectedPath.value = null
  const lowerName = file.name.toLowerCase()
  if (!ACCEPT_EXTENSIONS.some(ext => lowerName.endsWith(ext))) {
    selectedFile.value = null
    uploading.value = false
    uploadPercent.value = 0
    uploadError.value = '仅支持 .zip / .tar.gz / .tgz 格式的存档包'
    return
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    selectedFile.value = null
    uploading.value = false
    uploadPercent.value = 0
    uploadError.value = '存档包超过 2 GB 上限，请精简后重新压缩'
    return
  }
  selectedFile.value = file
  void uploadArchive(file)
}

async function uploadArchive(file: File) {
  const seq = ++uploadSeq
  uploading.value = true
  uploadPercent.value = 0
  uploadError.value = null
  probeResult.value = null
  selectedPath.value = null
  try {
    const response = await apiBackup.uploadSaveImportArchive(file, (percent) => {
      if (seq === uploadSeq) {
        uploadPercent.value = percent
      }
    })
    if (seq !== uploadSeq || !props.show) {
      return
    }
    probeResult.value = response.data
    const candidates = response.data.candidates ?? []
    if (candidates.length === 1) {
      selectedPath.value = candidates[0]!.clusterPath
    }
  }
  catch (err) {
    if (seq !== uploadSeq || !props.show) {
      return
    }
    const message = err instanceof Error
      ? err.message
      : (err as { error?: string } | null)?.error || '存档包上传或识别失败'
    uploadError.value = message
  }
  finally {
    if (seq === uploadSeq) {
      uploading.value = false
    }
  }
}

function confirmImport() {
  if (submitting.value || confirmDialogOpen.value) {
    return
  }
  const candidate = selectedCandidate.value
  if (!candidate || !props.instanceId || !probeResult.value) {
    return
  }
  const primaryText = candidate.migration
    ? `即将覆盖「${props.instanceName}」当前的存档与 Mod 配置。`
    : `即将覆盖「${props.instanceName}」当前的存档。`
  const secondaryText = candidate.migration
    ? '覆盖前会自动备份旧存档，缺失的 Mod 导入后再补齐；请先确保世界已停止。'
    : '覆盖前会自动备份旧存档，请先确保世界已停止。'
  confirmDialogOpen.value = true
  const confirmDialog = dialog.warning({
    title: '确认导入存档',
    content: () => h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '8px', lineHeight: '1.6' } },
      [
        h('p', { style: { margin: 0, color: themeVars.value.textColor1 } }, primaryText),
        h('p', { style: { margin: 0, color: themeVars.value.textColor3, fontSize: '12px' } }, secondaryText),
        submitting.value
          ? h('p', { role: 'status', style: { margin: '2px 0 0', color: themeVars.value.primaryColor, fontSize: '12px' } }, '正在备份旧存档并导入，请稍候…')
          : null,
      ],
    ),
    positiveText: '开始导入',
    negativeText: '取消',
    onNegativeClick: () => {
      if (submitting.value) {
        return false
      }
      confirmDialogOpen.value = false
    },
    onClose: () => {
      if (submitting.value) {
        return false
      }
      confirmDialogOpen.value = false
    },
    onMaskClick: () => {
      if (submitting.value) {
        return
      }
      confirmDialogOpen.value = false
    },
    onEsc: () => {
      if (submitting.value) {
        return
      }
      confirmDialogOpen.value = false
    },
    onAfterLeave: () => {
      confirmDialogOpen.value = false
    },
    onPositiveClick: async () => {
      if (submitting.value) {
        return false
      }
      submitting.value = true
      if (confirmDialog) {
        confirmDialog.loading = true
        confirmDialog.positiveText = '正在导入…'
        confirmDialog.closable = false
        confirmDialog.maskClosable = false
        confirmDialog.closeOnEsc = false
        confirmDialog.negativeButtonProps = { disabled: true }
      }
      try {
        const response = await apiBackup.importSave({
          instanceId: props.instanceId!,
          uploadId: probeResult.value!.uploadId,
          sourceClusterPath: candidate.clusterPath,
          ...(clusterToken.value.trim() ? { clusterToken: clusterToken.value.trim() } : {}),
        })
        importResult.value = response.data
        emit('imported')
      }
      catch (err) {
        const message = err instanceof Error ? err.message : (err as { error?: string } | null)?.error || '存档导入失败'
        faToast.error(message)
      }
      finally {
        if (confirmDialog) {
          confirmDialog.loading = false
        }
        submitting.value = false
        confirmDialogOpen.value = false
      }
    },
  })
}

watch(() => props.show, (visible) => {
  if (visible) {
    resetForm()
  }
  else {
    uploadSeq += 1
  }
})
</script>

<template>
  <NModal
    :show="show"
    preset="card"
    title="导入外部存档"
    :segmented="{ footer: 'soft' }"
    style="width: min(560px, 94vw)"
    :mask-closable="!submitting"
    :closable="!submitting"
    :close-on-esc="!submitting"
    @update:show="(value: boolean) => { if (!submitting || value) emit('update:show', value) }"
  >
    <div class="importer" :style="importThemeStyle">
      <template v-if="!importResult">
        <div class="import-section">
          <NUpload
            ref="uploadRef"
            class="import-upload"
            :class="{ 'import-upload--busy': uploading }"
            :theme-overrides="uploadThemeOverrides"
            :file-list="emptyFileList"
            :max="1"
            accept=".zip,.tar.gz,.tgz"
            :show-file-list="false"
            :default-upload="false"
            :disabled="uploadDisabled"
            @change="handleUploadChange"
          >
            <NUploadDragger
              class="import-dropzone"
              :class="{ 'import-dropzone--selected': Boolean(selectedFile), 'import-dropzone--interactive': !uploadDisabled }"
            >
              <div v-if="!selectedFile" class="import-dropzone__empty">
                <span class="import-dropzone__icon" aria-hidden="true">
                  <CloudUpload :size="22" :stroke-width="1.75" />
                </span>
                <button type="button" class="import-dropzone__title" :disabled="uploadDisabled" @click.stop="openFilePicker">
                  点击选择或拖拽存档包到此处
                </button>
                <NText depth="3" class="import-dropzone__hint">
                  支持 .zip / .tar.gz / .tgz · 上限 2 GB
                </NText>
              </div>

              <template v-else>
                <div class="import-file">
                  <span class="import-file__icon" aria-hidden="true">
                    <FileArchive :size="18" :stroke-width="1.75" />
                  </span>
                  <div class="import-file__meta">
                    <span class="import-file__name" :title="selectedFile.name">{{ selectedFile.name }}</span>
                    <NText depth="3" class="import-file__size">{{ formatSize(selectedFile.size) }}</NText>
                  </div>
                  <NButton class="import-file__reselect" size="small" secondary :disabled="uploadDisabled" @click.stop="openFilePicker">
                    重新选择
                  </NButton>
                </div>

                <div v-if="uploading" class="import-progress">
                  <div class="import-progress__row">
                    <NProgress class="import-progress__bar" type="line" :percentage="uploadPercent" :show-indicator="false" />
                    <span class="import-progress__percent">{{ uploadPercent }}%</span>
                  </div>
                  <p class="import-progress__label">
                    {{ uploadPercent >= 99 ? '正在识别存档…' : '正在上传…' }}
                  </p>
                </div>
              </template>
            </NUploadDragger>
          </NUpload>
        </div>

        <NAlert v-if="uploadError" type="error" :show-icon="false">
          {{ uploadError }}
        </NAlert>

        <div v-if="probeResult" class="import-section">
          <NAlert
            v-if="!probeResult.candidates || probeResult.candidates.length === 0"
            type="error"
            :show-icon="false"
          >
            {{ probeResult.warnings?.[0] ?? '未识别到可导入的房间存档' }}
          </NAlert>

          <template v-else>
            <div v-if="probeResult.candidates.length > 1" class="importer-field">
              <div class="importer-field__header">
                <span class="importer-label">选择房间存档</span>
                <span class="importer-label-sub">共 {{ probeResult.candidates.length }} 个</span>
              </div>
              <NSelect
                :value="selectedPath"
                :options="candidateOptions"
                placeholder="选择房间存档"
                @update:value="(value: string) => selectedPath = value"
              />
            </div>

            <div v-if="selectedCandidate" class="importer-preview">
              <div class="importer-preview__header">
                <div class="importer-preview__title dst-emoji-text" :title="selectedCandidate.clusterName ?? '未命名房间'">
                  {{ selectedCandidate.clusterName ?? '未命名房间' }}
                </div>
                <div class="importer-preview__tags">
                  <NTag v-if="selectedCandidate.migration" size="small" :bordered="false" type="info">
                    迁移包
                  </NTag>
                  <NTag
                    size="small"
                    :bordered="false"
                    :type="selectedCandidate.worldGenerated ? 'success' : 'default'"
                  >
                    {{ selectedCandidate.worldGenerated ? '世界已生成' : '世界未生成' }}
                  </NTag>
                </div>
              </div>

              <dl class="importer-meta-grid">
                <div class="importer-meta-item">
                  <dt>包含世界</dt>
                  <dd>{{ selectedWorldsText }}</dd>
                </div>
                <div class="importer-meta-item">
                  <dt>存档大小</dt>
                  <dd class="importer-meta-item__num">
                    {{ formatSize(selectedCandidate.sizeBytes) }}{{ selectedCandidate.sizeIncomplete ? '（部分统计）' : '' }}
                  </dd>
                </div>
                <div class="importer-meta-item">
                  <dt>Mod</dt>
                  <dd class="importer-meta-item__num">
                    <span>{{ selectedCandidate.modCount }} 个</span>
                    <template v-if="selectedCandidate.migration">
                      <template v-if="selectedCandidate.migration.includedModCount > 0 && selectedCandidate.migration.missingModIds.length > 0">
                        <span class="importer-meta-sep"> · 含 {{ selectedCandidate.migration.includedModCount }} 个文件</span>
                        <span class="importer-meta-warn"> · 待补齐 {{ selectedCandidate.migration.missingModIds.length }} 个</span>
                      </template>
                      <template v-else-if="selectedCandidate.migration.includedModCount > 0">
                        <span class="importer-meta-sep"> · 已含 {{ selectedCandidate.migration.includedModCount }} 个文件</span>
                      </template>
                      <template v-else-if="selectedCandidate.migration.missingModIds.length > 0">
                        <span class="importer-meta-warn"> · 待补齐 {{ selectedCandidate.migration.missingModIds.length }} 个</span>
                      </template>
                    </template>
                  </dd>
                </div>
                <div class="importer-meta-item">
                  <dt>Klei 令牌</dt>
                  <dd>{{ selectedCandidate.hasTokenFile ? '源档自带' : '源档未带' }}</dd>
                </div>
              </dl>

              <div v-if="selectedCandidate.warnings.length > 0" class="importer-preview__warns">
                <div v-for="warning in selectedCandidate.warnings" :key="warning" class="importer-warn">
                  <TriangleAlert :size="14" class="importer-warn__icon" aria-hidden="true" />
                  <span>{{ warning }}</span>
                </div>
              </div>
            </div>
          </template>
        </div>

        <div class="importer-field">
          <div class="importer-field__header">
            <label :for="tokenInputId" class="importer-label">Klei 集群令牌</label>
            <span class="importer-label-sub">选填</span>
          </div>
          <NInput
            v-model:value="clusterToken"
            type="password"
            show-password-on="click"
            :placeholder="tokenPlaceholder"
            maxlength="512"
            :input-props="{
              id: tokenInputId,
              autocomplete: 'off',
              autocorrect: 'off',
              autocapitalize: 'none',
              spellcheck: false,
            }"
          />
        </div>
      </template>

      <template v-else>
        <div class="importer-result">
          <div class="importer-success-header" role="status">
            <CheckCircle2 :size="18" class="importer-success-header__icon" aria-hidden="true" />
            <span>存档导入完成</span>
          </div>

          <section class="importer-result-section" aria-label="导入结果">
            <dl class="importer-result-summary">
              <dt>导入世界</dt>
              <dd>{{ importedWorldsText }}</dd>
              <dt>Mod 配置</dt>
              <dd class="importer-meta-item__num">{{ importResult.modCount }} 个</dd>
              <dt>安全备份</dt>
              <dd>{{ importResult.safetyBackupId ? '已创建导入前备份' : '原无存档，未创建' }}</dd>
              <template v-if="importResult.tokenSource !== 'none'">
                <dt>Klei 令牌</dt>
                <dd>{{ tokenSourceLabels[importResult.tokenSource] }}</dd>
              </template>
            </dl>
          </section>

          <section
            v-if="importResult.missingWorkshopContent.length > 0 || importResult.tokenSource === 'none'"
            class="importer-result-section importer-result-section--divider"
            aria-label="待处理事项"
          >
            <h3 class="importer-section-title">待处理事项</h3>
            <div v-if="importResult.missingWorkshopContent.length > 0" class="importer-task">
              <div class="importer-task-title">
                <TriangleAlert :size="15" aria-hidden="true" />
                <span>{{ importResult.missingWorkshopContent.length }} 个 Mod 文件待补齐</span>
              </div>
              <NButton v-if="canReadMods" text size="small" type="primary" @click="openMissingMods">
                前往「Mod 管理 → 已订阅」补齐文件
              </NButton>
              <p v-else>请联系有 Mod 管理权限的管理员处理。</p>
            </div>
            <div v-if="importResult.tokenSource === 'none'" class="importer-task">
              <div class="importer-task-title">
                <TriangleAlert :size="15" aria-hidden="true" />
                <span>未配置 Klei 集群令牌</span>
              </div>
              <p>公网游玩需在「房间设置」补填。</p>
            </div>
          </section>

          <section v-if="resultNotices.warnings.length" class="importer-result-section importer-result-section--divider" aria-label="其他提醒">
            <h3 class="importer-section-title">其他提醒</h3>
            <ul class="importer-extra-warnings">
              <li v-for="(warning, index) in resultNotices.warnings" :key="index">
                <TriangleAlert :size="15" aria-hidden="true" />
                <span>{{ warning }}</span>
              </li>
            </ul>
          </section>

          <section class="importer-result-section importer-result-notes" aria-label="补充说明">
            <p v-if="importResult.safetyBackupId">导入前备份可在备份列表恢复。</p>
            <p v-for="note in resultNotices.notes" :key="note">{{ note }}</p>
            <p v-if="importResult.gamePortSynced && !resultNotices.notes.length">游戏端口已按本机配置同步。</p>
            <p>建议核对「房间设置」并重新保存一次。</p>
          </section>
        </div>
      </template>
    </div>

    <template #footer>
      <NFlex justify="end" :size="8">
        <NButton :disabled="submitting" @click="emit('update:show', false)">
          {{ importResult ? '关闭' : '取消' }}
        </NButton>
        <NButton
          v-if="!importResult"
          type="warning"
          :loading="submitting"
          :disabled="!canSubmit"
          @click="confirmImport"
        >
          导入并覆盖实例存档
        </NButton>
      </NFlex>
    </template>
  </NModal>
</template>

<style scoped>
.importer {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.import-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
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
  line-height: 1.6;
  text-wrap: balance;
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
  font-variant-numeric: tabular-nums;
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

.importer-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.importer-field__header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.importer-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--import-text-secondary);
}

.importer-label-sub {
  font-size: 12px;
  color: var(--import-text-muted);
}

.importer-preview {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
  border: 1px solid var(--import-border);
  border-radius: var(--import-radius);
  background: var(--import-surface);
}

.importer-preview__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
}

.importer-preview__title {
  min-width: 0;
  overflow: hidden;
  color: var(--import-text);
  font-size: 15px;
  font-weight: 600;
  line-height: 1.4;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.importer-preview__tags {
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
}

.importer-meta-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px 16px;
  margin: 0;
  padding-top: 12px;
  border-top: 1px solid var(--import-border);
}

.importer-meta-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.importer-meta-item dt {
  color: var(--import-text-muted);
  font-size: 12px;
  line-height: 1.35;
}

.importer-meta-item dd {
  margin: 0;
  color: var(--import-text-secondary);
  font-size: 13px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.importer-meta-item__num {
  font-variant-numeric: tabular-nums;
}

.importer-meta-sep {
  color: var(--import-text-muted);
}

.importer-meta-warn {
  color: var(--import-warning-text);
}

.importer-preview__warns {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 10px;
  border-top: 1px solid var(--import-border);
}

.importer-warn {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--import-warning-text);
}

.importer-warn__icon {
  flex: none;
  margin-top: 2px;
}

.importer-result {
  display: flex;
  flex-direction: column;
  gap: 16px;
  max-height: calc(100dvh - 180px);
  overflow-y: auto;
  color: var(--import-text-secondary);
  font-size: 13px;
  line-height: 1.6;
}

.importer-success-header {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--import-text);
  font-size: 15px;
  font-weight: 600;
}

.importer-success-header__icon {
  flex: none;
  color: var(--import-success);
}

.importer-result-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.importer-result-section--divider {
  padding-top: 14px;
  border-top: 1px solid var(--import-border);
}

.importer-section-title {
  margin: 0;
  color: var(--import-text);
  font-size: 13px;
  font-weight: 600;
}

.importer-result-summary {
  display: grid;
  grid-template-columns: 80px minmax(0, 1fr);
  gap: 8px 12px;
  margin: 0;
}

.importer-result-summary dt {
  color: var(--import-text-muted);
}

.importer-result-summary dd {
  min-width: 0;
  margin: 0;
  color: var(--import-text-secondary);
  overflow-wrap: anywhere;
}

.importer-task {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
}

.importer-task-title {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  color: var(--import-warning-text);
  font-size: 13px;
  font-weight: 500;
}

.importer-task-title svg,
.importer-extra-warnings svg {
  flex: none;
  margin-top: 3px;
}

.importer-result p {
  margin: 0;
  overflow-wrap: anywhere;
}

.importer-extra-warnings {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.importer-extra-warnings li {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  overflow-wrap: anywhere;
}

.importer-extra-warnings svg {
  color: var(--import-warning-text);
}

.importer-result-notes {
  gap: 6px;
  padding-top: 14px;
  border-top: 1px solid var(--import-border);
  color: var(--import-text-muted);
  font-size: 12px;
}

@media (max-width: 480px) {
  .importer-meta-grid {
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
  }

  .importer-result-summary {
    grid-template-columns: minmax(0, 1fr);
    gap: 4px;
  }

  .importer-result-summary dt {
    font-size: 12px;
  }

  .importer-result-summary dd:not(:last-child) {
    margin-bottom: 6px;
  }
}
</style>
