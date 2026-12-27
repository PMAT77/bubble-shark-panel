<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  NButton,
  NEmpty,
  NFormItem,
  NInput,
  NModal,
  NRadio,
  NRadioGroup,
  NSelect,
  NSpace,
  NSpin,
  NTabPane,
  NTabs,
  NTag,
  useDialog,
  useMessage,
} from 'naive-ui'
import apiWorldTemplate, {
  type WorldTemplateDto,
  type WorldTemplateExportBundle,
  type WorldTemplateExportItem,
  type WorldTemplateImportConflictStrategy,
  type WorldTemplateParseLuaResult,
} from '@/api/modules/world-template'
import type { WorldKind } from '../../../../../../shared/contracts/world'
import { worldTemplateExportBundleSchema, worldTemplateExportItemSchema } from '../../../../../../shared/contracts/world-template'
import { apiErrorMessage } from '@/utils/apiErrorMessage'
import { downloadBlob } from '@/utils/downloadBlob'
import { worldgenPresetLabelZh } from '../utils/worldTemplateApply'

defineOptions({
  name: 'WorldTemplateManagerModal',
})

const props = defineProps<{
  show: boolean
  activeWorldKind: WorldKind
  officialTemplates: WorldTemplateDto[]
  customTemplates: WorldTemplateDto[]
  loading?: boolean
  canWrite: boolean
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  apply: [template: WorldTemplateDto]
  changed: []
}>()

const message = useMessage()
const dialog = useDialog()

const activeTab = ref<'custom' | 'official'>('custom')
const kindFilter = ref<'all' | WorldKind>('all')
const keyword = ref('')

// ── 编辑自定义模板元数据 ──────────────────────────────────────
const editingTemplate = ref<WorldTemplateDto | null>(null)
const editName = ref('')
const editDescription = ref('')
const editSaving = ref(false)
const deletingId = ref<string | null>(null)

// ── 导入模板弹窗 ──────────────────────────────────────────────
const importModalOpen = ref(false)
const importTab = ref<'json' | 'lua'>('json')
const importConflictStrategy = ref<WorldTemplateImportConflictStrategy>('rename')
const jsonCandidates = ref<WorldTemplateExportItem[]>([])
const jsonFileName = ref('')
const jsonParseError = ref('')
const importing = ref(false)

const luaContent = ref('')
const luaWorldKindOverride = ref<'auto' | WorldKind>('auto')
const luaParsing = ref(false)
const luaParseError = ref('')
const luaPreview = ref<WorldTemplateParseLuaResult | null>(null)
const luaTemplateName = ref('')
const luaTemplateDesc = ref('')

const jsonFileInputRef = ref<HTMLInputElement | null>(null)
const luaFileInputRef = ref<HTMLInputElement | null>(null)

watch(() => props.show, (visible) => {
  if (visible) {
    kindFilter.value = props.activeWorldKind
    keyword.value = ''
    activeTab.value = props.customTemplates.length > 0 ? 'custom' : 'official'
  }
})

function filterTemplates(list: WorldTemplateDto[]) {
  const q = keyword.value.trim().toLowerCase()
  return list.filter((item) => {
    if (kindFilter.value !== 'all' && item.worldKind !== kindFilter.value) {
      return false
    }
    if (!q) {
      return true
    }
    return item.name.toLowerCase().includes(q)
      || item.description.toLowerCase().includes(q)
      || worldgenPresetLabelZh(item.worldgenPreset).toLowerCase().includes(q)
  })
}

const filteredCustom = computed(() => filterTemplates(props.customTemplates))
const filteredOfficial = computed(() => filterTemplates(props.officialTemplates))

function toExportItem(item: WorldTemplateDto): WorldTemplateExportItem {
  return {
    name: item.name,
    description: item.description,
    worldKind: item.worldKind,
    worldgenPreset: item.worldgenPreset,
    ruleOverrides: { ...item.ruleOverrides },
    worldgenOverrides: { ...item.worldgenOverrides },
  }
}

function exportTemplatesToJson(items: WorldTemplateDto[], filename: string) {
  if (items.length === 0) {
    message.warning('当前没有可导出的自定义模板')
    return
  }
  const bundle: WorldTemplateExportBundle = {
    format: 'bsp-world-template',
    version: 1,
    exportedAt: new Date().toISOString(),
    templates: items.map(toExportItem),
  }
  const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json;charset=utf-8' })
  downloadBlob(blob, filename)
  message.success(`已导出 ${items.length} 条模板`)
}

function exportAllCustom() {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  exportTemplatesToJson(props.customTemplates, `bsp-world-templates-${stamp}.json`)
}

function exportSingle(item: WorldTemplateDto) {
  const safeName = item.name.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 40) || 'world-template'
  exportTemplatesToJson([item], `${safeName}.json`)
}

function openEdit(item: WorldTemplateDto) {
  editingTemplate.value = item
  editName.value = item.name
  editDescription.value = item.description
}

async function submitEdit() {
  const target = editingTemplate.value
  if (!target || editSaving.value) return
  if (!editName.value.trim()) {
    message.warning('请输入模板名称')
    return
  }
  editSaving.value = true
  try {
    await apiWorldTemplate.updateWorldTemplate(target.id, {
      name: editName.value.trim(),
      description: editDescription.value.trim(),
      worldKind: target.worldKind,
      worldgenPreset: target.worldgenPreset,
      ruleOverrides: target.ruleOverrides,
      worldgenOverrides: target.worldgenOverrides,
    })
    editingTemplate.value = null
    message.success('模板信息已更新')
    emit('changed')
  }
  catch (error) {
    message.error(apiErrorMessage(error, '更新模板失败'))
  }
  finally {
    editSaving.value = false
  }
}

function confirmDelete(item: WorldTemplateDto) {
  dialog.warning({
    title: '删除自定义模板',
    content: `确认删除模板「${item.name}」？不会影响已应用过该模板的世界存档。`,
    positiveText: '删除',
    negativeText: '取消',
    onPositiveClick: async () => {
      deletingId.value = item.id
      try {
        await apiWorldTemplate.deleteWorldTemplate(item.id)
        message.success(`已删除模板「${item.name}」`)
        emit('changed')
      }
      catch (error) {
        message.error(apiErrorMessage(error, '删除模板失败'))
      }
      finally {
        deletingId.value = null
      }
    },
  })
}

async function duplicateOfficial(item: WorldTemplateDto) {
  if (!props.canWrite) return
  try {
    const result = await apiWorldTemplate.importWorldTemplates({
      conflictStrategy: 'rename',
      templates: [toExportItem({ ...item, name: `${item.name}（副本）` })],
    })
    const created = result.data.imported[0]
    if (created) {
      message.success(`已另存为自定义模板「${created.name}」`)
      activeTab.value = 'custom'
      emit('changed')
    }
  }
  catch (error) {
    message.error(apiErrorMessage(error, '另存副本失败'))
  }
}

function openImportModal(tab: 'json' | 'lua' = 'json') {
  importTab.value = tab
  importConflictStrategy.value = 'rename'
  jsonCandidates.value = []
  jsonFileName.value = ''
  jsonParseError.value = ''
  luaContent.value = ''
  luaWorldKindOverride.value = 'auto'
  luaParseError.value = ''
  luaPreview.value = null
  luaTemplateName.value = ''
  luaTemplateDesc.value = ''
  importModalOpen.value = true
}

function handleJsonFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  jsonFileName.value = file.name
  jsonParseError.value = ''
  jsonCandidates.value = []
  const reader = new FileReader()
  reader.onload = () => {
    try {
      const raw: unknown = JSON.parse(String(reader.result ?? ''))
      const bundle = worldTemplateExportBundleSchema.safeParse(raw)
      if (bundle.success) {
        jsonCandidates.value = bundle.data.templates
        return
      }
      const single = worldTemplateExportItemSchema.safeParse(raw)
      if (single.success) {
        jsonCandidates.value = [single.data]
        return
      }
      jsonParseError.value = 'JSON 格式不符合面板模板规范，请检查文件内容'
    }
    catch {
      jsonParseError.value = '无法解析 JSON 文件，请确认文件内容有效'
    }
  }
  reader.readAsText(file, 'utf-8')
}

async function submitJsonImport() {
  if (jsonCandidates.value.length === 0 || importing.value) return
  importing.value = true
  try {
    const { data } = await apiWorldTemplate.importWorldTemplates({
      conflictStrategy: importConflictStrategy.value,
      templates: jsonCandidates.value,
    })
    const parts: string[] = []
    if (data.imported.length) parts.push(`新增 ${data.imported.length} 条`)
    if (data.overwritten.length) parts.push(`覆盖 ${data.overwritten.length} 条`)
    if (data.skipped.length) parts.push(`跳过 ${data.skipped.length} 条`)
    message.success(parts.length ? `导入完成：${parts.join('，')}` : '已完成导入')
    importModalOpen.value = false
    activeTab.value = 'custom'
    emit('changed')
  }
  catch (error) {
    message.error(apiErrorMessage(error, '导入模板失败'))
  }
  finally {
    importing.value = false
  }
}

function handleLuaFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  if (file.size > 512 * 1024) {
    luaParseError.value = 'Lua 文件超过 512 KiB 上限'
    return
  }
  const reader = new FileReader()
  reader.onload = () => {
    luaContent.value = String(reader.result ?? '')
    if (!luaTemplateName.value.trim()) {
      luaTemplateName.value = file.name.replace(/\.lua$/i, '').slice(0, 64) || '导入的世界模板'
    }
    void runParseLua()
  }
  reader.readAsText(file, 'utf-8')
}

async function runParseLua() {
  if (!luaContent.value.trim() || luaParsing.value) return
  luaParsing.value = true
  luaParseError.value = ''
  luaPreview.value = null
  try {
    const { data } = await apiWorldTemplate.parseWorldTemplateLua({
      content: luaContent.value,
      worldKind: luaWorldKindOverride.value === 'auto' ? undefined : luaWorldKindOverride.value,
    })
    luaPreview.value = data
    if (!luaTemplateName.value.trim()) {
      luaTemplateName.value = `${data.resolvedWorldKind === 'surface' ? '地上' : '洞穴'}导入模板`
    }
  }
  catch (error) {
    luaParseError.value = apiErrorMessage(error, 'Lua 解析失败')
  }
  finally {
    luaParsing.value = false
  }
}

async function submitLuaImport() {
  const preview = luaPreview.value
  if (!preview || importing.value) return
  if (!luaTemplateName.value.trim()) {
    message.warning('请输入模板名称')
    return
  }
  importing.value = true
  try {
    const { data } = await apiWorldTemplate.importWorldTemplates({
      conflictStrategy: importConflictStrategy.value,
      templates: [{
        name: luaTemplateName.value.trim(),
        description: luaTemplateDesc.value.trim(),
        worldKind: preview.resolvedWorldKind,
        worldgenPreset: preview.worldgenPreset,
        ruleOverrides: preview.ruleOverrides,
        worldgenOverrides: preview.worldgenOverrides,
      }],
    })
    const saved = data.imported[0] ?? data.overwritten[0]
    if (saved) {
      message.success(`已导入模板「${saved.name}」`)
    }
    else {
      message.info('已跳过同名模板')
    }
    importModalOpen.value = false
    activeTab.value = 'custom'
    emit('changed')
  }
  catch (error) {
    message.error(apiErrorMessage(error, '保存导入模板失败'))
  }
  finally {
    importing.value = false
  }
}

function handleApply(item: WorldTemplateDto) {
  if (item.worldKind !== props.activeWorldKind) {
    message.warning(`该模板适用于${item.worldKind === 'surface' ? '地上' : '洞穴'}世界，请切换到对应世界后再套用`)
    return
  }
  emit('update:show', false)
  emit('apply', item)
}
</script>

<template>
  <NModal
    :show="props.show"
    preset="card"
    title="世界预设模板库"
    class="max-w-[calc(100vw-2rem)]"
    style="width: 48rem"
    @update:show="emit('update:show', $event)"
  >
    <div class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2">
          <NSelect
            v-model:value="kindFilter"
            size="small"
            class="w-28"
            :options="[
              { label: '全部类型', value: 'all' },
              { label: '地上', value: 'surface' },
              { label: '洞穴', value: 'caves' },
            ]"
          />
          <NInput
            v-model:value="keyword"
            size="small"
            clearable
            placeholder="搜索模板名称或说明"
            class="w-56"
          />
        </div>

        <NSpace v-if="props.canWrite" size="small">
          <NButton size="small" secondary @click="openImportModal('lua')">
            导入 Lua
          </NButton>
          <NButton size="small" secondary @click="openImportModal('json')">
            导入 JSON
          </NButton>
          <NButton
            size="small"
            secondary
            :disabled="props.customTemplates.length === 0"
            @click="exportAllCustom"
          >
            导出全部
          </NButton>
        </NSpace>
      </div>

      <NSpin :show="Boolean(props.loading)">
        <NTabs v-model:value="activeTab" type="line" size="small">
          <NTabPane name="custom" :tab="`自定义模板 (${filteredCustom.length})`">
            <NEmpty v-if="filteredCustom.length === 0" class="py-10" description="暂无匹配的自定义模板">
              <template v-if="props.canWrite" #extra>
                <NButton size="small" secondary @click="openImportModal('lua')">
                  导入 worldgenoverride.lua / leveldataoverride.lua
                </NButton>
              </template>
            </NEmpty>
            <div v-else class="max-h-96 space-y-2 overflow-y-auto pr-1">
              <div
                v-for="item in filteredCustom"
                :key="item.id"
                class="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border bg-card p-3"
              >
                <div class="min-w-0 flex-1 space-y-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="font-medium text-foreground">{{ item.name }}</span>
                    <NTag size="tiny" :bordered="false" :type="item.worldKind === 'surface' ? 'success' : 'info'">
                      {{ item.worldKind === 'surface' ? '地上' : '洞穴' }}
                    </NTag>
                    <NTag size="tiny" :bordered="false">
                      {{ worldgenPresetLabelZh(item.worldgenPreset) }}
                    </NTag>
                    <span class="text-xs text-muted-foreground">
                      规则 {{ item.ruleCount }} 项 · 生成 {{ item.worldgenCount }} 项
                    </span>
                  </div>
                  <p v-if="item.description" class="text-xs text-muted-foreground">
                    {{ item.description }}
                  </p>
                </div>

                <NSpace size="small" class="shrink-0">
                  <NButton
                    size="tiny"
                    type="primary"
                    secondary
                    :disabled="!props.canWrite || item.worldKind !== props.activeWorldKind"
                    @click="handleApply(item)"
                  >
                    套用
                  </NButton>
                  <NButton v-if="props.canWrite" size="tiny" secondary @click="openEdit(item)">
                    编辑
                  </NButton>
                  <NButton size="tiny" secondary @click="exportSingle(item)">
                    导出
                  </NButton>
                  <NButton
                    v-if="props.canWrite"
                    size="tiny"
                    type="error"
                    secondary
                    :loading="deletingId === item.id"
                    @click="confirmDelete(item)"
                  >
                    删除
                  </NButton>
                </NSpace>
              </div>
            </div>
          </NTabPane>

          <NTabPane name="official" :tab="`官方预设 (${filteredOfficial.length})`">
            <div class="max-h-96 space-y-2 overflow-y-auto pr-1">
              <div
                v-for="item in filteredOfficial"
                :key="item.id"
                class="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border bg-card p-3"
              >
                <div class="min-w-0 flex-1 space-y-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="font-medium text-foreground">{{ item.name }}</span>
                    <NTag size="tiny" :bordered="false" :type="item.worldKind === 'surface' ? 'success' : 'info'">
                      {{ item.worldKind === 'surface' ? '地上' : '洞穴' }}
                    </NTag>
                    <NTag size="tiny" :bordered="false">
                      {{ worldgenPresetLabelZh(item.worldgenPreset) }}
                    </NTag>
                    <span class="text-xs text-muted-foreground">
                      规则 {{ item.ruleCount }} 项 · 生成 {{ item.worldgenCount }} 项
                    </span>
                  </div>
                  <p class="text-xs text-muted-foreground">
                    {{ item.description }}
                  </p>
                </div>

                <NSpace size="small" class="shrink-0">
                  <NButton
                    size="tiny"
                    type="primary"
                    secondary
                    :disabled="!props.canWrite || item.worldKind !== props.activeWorldKind"
                    @click="handleApply(item)"
                  >
                    套用
                  </NButton>
                  <NButton v-if="props.canWrite" size="tiny" secondary @click="duplicateOfficial(item)">
                    存为副本
                  </NButton>
                </NSpace>
              </div>
            </div>
          </NTabPane>
        </NTabs>
      </NSpin>
    </div>
  </NModal>

  <!-- 编辑模板元数据 -->
  <NModal
    :show="editingTemplate !== null"
    preset="card"
    title="编辑模板信息"
    class="max-w-[calc(100vw-2rem)]"
    style="width: 28rem"
    @update:show="(val: boolean) => { if (!val) editingTemplate = null }"
  >
    <div class="space-y-3">
      <NFormItem label="模板名称" label-placement="top" :show-feedback="false">
        <NInput v-model:value="editName" :maxlength="64" placeholder="例如：周末养老地上" />
      </NFormItem>
      <NFormItem label="说明（可选）" label-placement="top" :show-feedback="false">
        <NInput v-model:value="editDescription" type="textarea" :rows="3" :maxlength="240" placeholder="记录适用场景或关键改动" />
      </NFormItem>
      <div class="flex justify-end gap-2 pt-2">
        <NButton @click="editingTemplate = null">
          取消
        </NButton>
        <NButton type="primary" :loading="editSaving" :disabled="!editName.trim()" @click="submitEdit">
          保存
        </NButton>
      </div>
    </div>
  </NModal>

  <!-- 导入 JSON / 原生 Lua -->
  <NModal
    v-model:show="importModalOpen"
    preset="card"
    title="导入世界预设模板"
    class="max-w-[calc(100vw-2rem)]"
    style="width: 38rem"
  >
    <div class="space-y-4">
      <NTabs v-model:value="importTab" type="segment" size="small">
        <NTabPane name="json" tab="面板 JSON 文件">
          <div class="space-y-3 pt-2">
            <input
              ref="jsonFileInputRef"
              type="file"
              accept=".json,application/json"
              class="hidden"
              @change="handleJsonFileChange"
            >
            <div class="flex flex-wrap items-center gap-2">
              <NButton size="small" secondary @click="jsonFileInputRef?.click()">
                选择 JSON 文件
              </NButton>
              <span v-if="jsonFileName" class="text-xs text-muted-foreground">{{ jsonFileName }}</span>
            </div>
            <p v-if="jsonParseError" class="text-xs text-red-500">
              {{ jsonParseError }}
            </p>
            <div v-if="jsonCandidates.length > 0" class="max-h-48 space-y-1.5 overflow-y-auto rounded-lg border border-border p-2.5">
              <div
                v-for="(item, idx) in jsonCandidates"
                :key="`${item.worldKind}-${item.name}-${idx}`"
                class="flex items-center justify-between gap-2 text-xs"
              >
                <span class="truncate font-medium">{{ item.name }}</span>
                <span class="shrink-0 text-muted-foreground">
                  {{ item.worldKind === 'surface' ? '地上' : '洞穴' }} · 规则 {{ Object.keys(item.ruleOverrides).length }} · 生成 {{ Object.keys(item.worldgenOverrides).length }}
                </span>
              </div>
            </div>
          </div>
        </NTabPane>

        <NTabPane name="lua" tab="原生 Lua 文件">
          <div class="space-y-3 pt-2">
            <input
              ref="luaFileInputRef"
              type="file"
              accept=".lua,.txt"
              class="hidden"
              @change="handleLuaFileChange"
            >
            <div class="flex flex-wrap items-center gap-2">
              <NButton size="small" secondary @click="luaFileInputRef?.click()">
                选择 worldgenoverride.lua / leveldataoverride.lua
              </NButton>
              <NSelect
                v-model:value="luaWorldKindOverride"
                size="small"
                class="w-36"
                :options="[
                  { label: '自动识别世界', value: 'auto' },
                  { label: '强制按地上解析', value: 'surface' },
                  { label: '强制按洞穴解析', value: 'caves' },
                ]"
                @update:value="() => { if (luaContent.trim()) void runParseLua() }"
              />
              <NButton size="small" type="primary" secondary :loading="luaParsing" :disabled="!luaContent.trim()" @click="runParseLua">
                解析预览
              </NButton>
            </div>
            <NInput
              v-model:value="luaContent"
              type="textarea"
              :rows="5"
              placeholder="粘贴 worldgenoverride.lua 或 leveldataoverride.lua 文本，服务端将安全解析字面量表（不执行代码）"
            />
            <p v-if="luaParseError" class="text-xs text-red-500">
              {{ luaParseError }}
            </p>
            <div v-if="luaPreview" class="space-y-2 rounded-lg border border-border bg-muted/20 p-3 text-xs">
              <div class="flex flex-wrap items-center gap-2">
                <NTag size="tiny" :bordered="false" :type="luaPreview.resolvedWorldKind === 'surface' ? 'success' : 'info'">
                  {{ luaPreview.resolvedWorldKind === 'surface' ? '地上' : '洞穴' }}
                </NTag>
                <NTag size="tiny" :bordered="false">
                  {{ worldgenPresetLabelZh(luaPreview.worldgenPreset) }}
                </NTag>
                <span>规则 {{ Object.keys(luaPreview.ruleOverrides).length }} 项 · 生成 {{ Object.keys(luaPreview.worldgenOverrides).length }} 项</span>
              </div>
              <p v-for="(w, idx) in luaPreview.warnings" :key="`w-${idx}`" class="text-amber-500">
                {{ w }}
              </p>
              <p v-if="luaPreview.ignoredKeys.length > 0" class="text-muted-foreground">
                已忽略 {{ luaPreview.ignoredKeys.length }} 项面板未收录或 Mod 自定义键：{{ luaPreview.ignoredKeys.slice(0, 8).join('、') }}{{ luaPreview.ignoredKeys.length > 8 ? ' 等' : '' }}
              </p>
              <div class="grid gap-2 pt-1 sm:grid-cols-2">
                <NInput v-model:value="luaTemplateName" size="small" :maxlength="64" placeholder="模板名称（必填）" />
                <NInput v-model:value="luaTemplateDesc" size="small" :maxlength="240" placeholder="说明（可选）" />
              </div>
            </div>
          </div>
        </NTabPane>
      </NTabs>

      <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <div class="flex items-center gap-2 text-xs">
          <span class="text-muted-foreground">同名冲突：</span>
          <NRadioGroup v-model:value="importConflictStrategy" size="small">
            <NSpace size="small">
              <NRadio value="rename">自动重命名</NRadio>
              <NRadio value="overwrite">覆盖同名</NRadio>
              <NRadio value="skip">跳过</NRadio>
            </NSpace>
          </NRadioGroup>
        </div>

        <NSpace size="small">
          <NButton size="small" @click="importModalOpen = false">
            取消
          </NButton>
          <NButton
            v-if="importTab === 'json'"
            size="small"
            type="primary"
            :loading="importing"
            :disabled="jsonCandidates.length === 0"
            @click="submitJsonImport"
          >
            确认导入 ({{ jsonCandidates.length }})
          </NButton>
          <NButton
            v-else
            size="small"
            type="primary"
            :loading="importing"
            :disabled="!luaPreview || !luaTemplateName.trim()"
            @click="submitLuaImport"
          >
            保存为模板
          </NButton>
        </NSpace>
      </div>
    </div>
  </NModal>
</template>
