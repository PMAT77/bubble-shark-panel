<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import {
  NButton,
  NFormItem,
  NInput,
  NModal,
  NRadio,
  NRadioGroup,
  NSelect,
  NSpace,
  NTag,
  useMessage,
} from 'naive-ui'
import type { SelectGroupOption, SelectOption } from 'naive-ui'
import type { ShardId, ShardWorldgenPreset } from '@/api/modules/shard'
import apiWorldTemplate, { type WorldTemplateDto } from '@/api/modules/world-template'
import type { WorldKind } from '../../../../../../shared/contracts/world'
import { apiErrorMessage } from '@/utils/apiErrorMessage'
import {
  extractCustomizedOverrides,
  gameModeLabelZh,
  worldgenPresetLabelZh,
} from '../utils/worldTemplateApply'
import WorldTemplateManagerModal from './WorldTemplateManagerModal.vue'

defineOptions({
  name: 'WorldTemplateBar',
})

const props = defineProps<{
  shard: ShardId
  worldgenPreset: ShardWorldgenPreset | null
  worldRules: Record<string, string>
  worldgenConfig: Record<string, string>
  worldGenerated?: boolean
  disabled?: boolean
}>()

const emit = defineEmits<{
  applyTemplate: [payload: {
    template: WorldTemplateDto
    includeWorldgen: boolean
  }]
}>()

const { auth: hasPermission } = useAppAuth()
const message = useMessage()

const worldKind = computed<WorldKind>(() => (props.shard === 'master' ? 'surface' : 'caves'))
const canWrite = computed(() => hasPermission('world:write') && !props.disabled)

const loading = ref(false)
const officialTemplates = ref<WorldTemplateDto[]>([])
const customTemplates = ref<WorldTemplateDto[]>([])
const selectedTemplateId = ref<string | null>(null)

// 套用确认弹窗
const pendingApplyTemplate = ref<WorldTemplateDto | null>(null)
const applyScope = ref<'all' | 'rules_only'>('all')

// 存为模板弹窗
const saveModalOpen = ref(false)
const saveName = ref('')
const saveDescription = ref('')
const savingTemplate = ref(false)

// 模板库管理弹窗
const managerOpen = ref(false)

const allCurrentKindTemplates = computed(() => [
  ...officialTemplates.value.filter(item => item.worldKind === worldKind.value),
  ...customTemplates.value.filter(item => item.worldKind === worldKind.value),
])

function formatTemplateOptionLabel(item: WorldTemplateDto): string {
  const details: string[] = []
  if (item.ruleCount > 0) details.push(`规则 ${item.ruleCount}`)
  if (item.worldgenCount > 0) details.push(`生成 ${item.worldgenCount}`)
  return details.length > 0 ? `${item.name}（${details.join(' · ')}）` : item.name
}

const selectOptions = computed<Array<SelectGroupOption | SelectOption>>(() => {
  const official = officialTemplates.value.filter(item => item.worldKind === worldKind.value)
  const custom = customTemplates.value.filter(item => item.worldKind === worldKind.value)
  const groups: SelectGroupOption[] = []
  if (official.length > 0) {
    groups.push({
      type: 'group',
      label: '游戏官方预设',
      key: 'official',
      children: official.map(item => ({
        label: formatTemplateOptionLabel(item),
        value: item.id,
      })),
    })
  }
  if (custom.length > 0) {
    groups.push({
      type: 'group',
      label: '自定义模板',
      key: 'custom',
      children: custom.map(item => ({
        label: formatTemplateOptionLabel(item),
        value: item.id,
      })),
    })
  }
  return groups
})

async function loadTemplates() {
  if (!hasPermission('world:read')) {
    return
  }
  loading.value = true
  try {
    const { data } = await apiWorldTemplate.listWorldTemplates()
    officialTemplates.value = data.official
    customTemplates.value = data.custom
  }
  catch {
    // 加载失败时不打断正常世界编辑
  }
  finally {
    loading.value = false
  }
}

function openApplyConfirm(template: WorldTemplateDto) {
  pendingApplyTemplate.value = template
  applyScope.value = props.worldGenerated ? 'rules_only' : 'all'
}

function handleSelectTemplate(value: string | null) {
  selectedTemplateId.value = null
  if (!value) return
  const found = allCurrentKindTemplates.value.find(item => item.id === value)
  if (!found) return
  openApplyConfirm(found)
}

function confirmApply() {
  const template = pendingApplyTemplate.value
  if (!template) return
  const includeWorldgen = !props.worldGenerated && applyScope.value === 'all'
  emit('applyTemplate', { template, includeWorldgen })
  pendingApplyTemplate.value = null

  const modeHint = template.recommendedGameMode
    ? `；如需同步大厅显示模式，可前往「房间设置」切换为「${gameModeLabelZh(template.recommendedGameMode)}」`
    : ''
  if (props.worldGenerated) {
    message.success(`已套用「${template.name}」的世界规则到草稿（已跳过锁定的地图生成项），保存后生效${modeHint}`)
  }
  else {
    message.success(`已套用「${template.name}」到当前草稿，保存后生效${modeHint}`)
  }
}

const currentCustomRuleCount = computed(() =>
  Object.keys(extractCustomizedOverrides(props.shard, 'rules', props.worldRules)).length,
)
const currentCustomWorldgenCount = computed(() =>
  Object.keys(extractCustomizedOverrides(props.shard, 'worldgen', props.worldgenConfig)).length,
)

function openSaveModal() {
  saveName.value = ''
  saveDescription.value = ''
  saveModalOpen.value = true
}

async function submitSaveTemplate() {
  if (savingTemplate.value || !props.worldgenPreset) return
  if (!saveName.value.trim()) {
    message.warning('请输入模板名称')
    return
  }
  savingTemplate.value = true
  try {
    const ruleOverrides = extractCustomizedOverrides(props.shard, 'rules', props.worldRules)
    const worldgenOverrides = extractCustomizedOverrides(props.shard, 'worldgen', props.worldgenConfig)
    const { data } = await apiWorldTemplate.createWorldTemplate({
      name: saveName.value.trim(),
      description: saveDescription.value.trim(),
      worldKind: worldKind.value,
      worldgenPreset: props.worldgenPreset,
      ruleOverrides,
      worldgenOverrides,
    })
    saveModalOpen.value = false
    message.success(`已保存模板「${data.name}」`)
    await loadTemplates()
  }
  catch (error) {
    message.error(apiErrorMessage(error, '保存模板失败'))
  }
  finally {
    savingTemplate.value = false
  }
}

watch(worldKind, () => {
  selectedTemplateId.value = null
})

onMounted(() => {
  void loadTemplates()
})
</script>

<template>
  <div class="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card/60 px-3 py-2">
    <div class="flex min-w-0 flex-1 flex-wrap items-center gap-2">
      <span class="shrink-0 text-xs font-medium text-muted-foreground">预设模板</span>
      <NSelect
        :value="selectedTemplateId"
        :options="selectOptions"
        :loading="loading"
        :disabled="!canWrite"
        size="small"
        filterable
        clearable
        placeholder="选择官方预设或自定义模板一键套用"
        class="w-72 max-w-full"
        @update:value="handleSelectTemplate"
      />
    </div>

    <NSpace size="small" class="shrink-0">
      <NButton
        v-if="hasPermission('world:write')"
        size="small"
        secondary
        :disabled="!canWrite || !props.worldgenPreset"
        @click="openSaveModal"
      >
        存为模板
      </NButton>
      <NButton
        size="small"
        secondary
        @click="managerOpen = true"
      >
        模板库
        <NTag v-if="customTemplates.length > 0" size="tiny" :bordered="false" class="ml-1">
          {{ customTemplates.length }}
        </NTag>
      </NButton>
    </NSpace>
  </div>

  <!-- 套用确认弹窗 -->
  <NModal
    :show="pendingApplyTemplate !== null"
    preset="card"
    title="套用世界预设模板"
    class="max-w-[calc(100vw-2rem)]"
    style="width: 30rem"
    @update:show="(val: boolean) => { if (!val) pendingApplyTemplate = null }"
  >
    <div v-if="pendingApplyTemplate" class="space-y-3 text-sm">
      <div class="flex flex-wrap items-center gap-2">
        <span class="font-medium text-foreground">{{ pendingApplyTemplate.name }}</span>
        <NTag size="tiny" :bordered="false">
          {{ pendingApplyTemplate.source === 'official' ? '官方预设' : '自定义模板' }}
        </NTag>
        <NTag size="tiny" :bordered="false">
          {{ worldgenPresetLabelZh(pendingApplyTemplate.worldgenPreset) }}
        </NTag>
      </div>
      <p v-if="pendingApplyTemplate.description" class="text-xs text-muted-foreground">
        {{ pendingApplyTemplate.description }}
      </p>
      <div class="rounded-md border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
        模板包含：世界规则 {{ pendingApplyTemplate.ruleCount }} 项自定义、世界生成 {{ pendingApplyTemplate.worldgenCount }} 项自定义。
        套用后会先重置未列出的项为默认并填入草稿，需点击页面底部「保存」才会写入存档。
      </div>

      <div v-if="props.worldGenerated" class="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-500">
        当前世界已生成，地图生成预设与生成参数已锁定，本次将仅套用「世界规则」。
      </div>
      <div v-else class="space-y-1.5">
        <div class="text-xs text-muted-foreground">套用范围</div>
        <NRadioGroup v-model:value="applyScope" size="small">
          <NSpace vertical :size="6">
            <NRadio value="all">
              全量套用（世界规则 + 地图预设与世界生成参数）
            </NRadio>
            <NRadio value="rules_only">
              仅套用世界规则（保留当前地图预设与生成参数）
            </NRadio>
          </NSpace>
        </NRadioGroup>
      </div>

      <div class="flex justify-end gap-2 pt-2">
        <NButton size="small" @click="pendingApplyTemplate = null">
          取消
        </NButton>
        <NButton size="small" type="primary" @click="confirmApply">
          套用到草稿
        </NButton>
      </div>
    </div>
  </NModal>

  <!-- 存为自定义模板弹窗 -->
  <NModal
    v-model:show="saveModalOpen"
    preset="card"
    title="将当前配置存为模板"
    class="max-w-[calc(100vw-2rem)]"
    style="width: 28rem"
  >
    <div class="space-y-3">
      <div class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <NTag size="tiny" :bordered="false" :type="worldKind === 'surface' ? 'success' : 'info'">
          {{ worldKind === 'surface' ? '地上' : '洞穴' }}
        </NTag>
        <NTag v-if="props.worldgenPreset" size="tiny" :bordered="false">
          {{ worldgenPresetLabelZh(props.worldgenPreset) }}
        </NTag>
        <span>将提取 {{ currentCustomRuleCount }} 项规则自定义、{{ currentCustomWorldgenCount }} 项生成自定义</span>
      </div>
      <NFormItem label="模板名称" label-placement="top" :show-feedback="false">
        <NInput v-model:value="saveName" :maxlength="64" placeholder="例如：高资源长秋地上" />
      </NFormItem>
      <NFormItem label="说明（可选）" label-placement="top" :show-feedback="false">
        <NInput v-model:value="saveDescription" type="textarea" :rows="3" :maxlength="240" placeholder="备注该模板的玩法倾向或改动摘要" />
      </NFormItem>
      <div class="flex justify-end gap-2 pt-2">
        <NButton size="small" @click="saveModalOpen = false">
          取消
        </NButton>
        <NButton size="small" type="primary" :loading="savingTemplate" :disabled="!saveName.trim()" @click="submitSaveTemplate">
          保存模板
        </NButton>
      </div>
    </div>
  </NModal>

  <!-- 模板库管理弹窗 -->
  <WorldTemplateManagerModal
    v-model:show="managerOpen"
    :active-world-kind="worldKind"
    :official-templates="officialTemplates"
    :custom-templates="customTemplates"
    :loading="loading"
    :can-write="canWrite"
    @apply="openApplyConfirm"
    @changed="loadTemplates"
  />
</template>
