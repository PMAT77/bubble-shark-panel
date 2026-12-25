<script setup lang="ts">
import {
  NAlert,
  NButton,
  NCheckbox,
  NInput,
  NInputNumber,
  NSelect,
  NSpin,
  NSwitch,
  useDialog,
  useMessage,
} from 'naive-ui'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import type { PluginActionSpec, PluginConfigField, PluginConfigSchemaSpec } from '../../../../shared/contracts/plugin'
import apiInstance, { type InstanceItem } from '@/api/modules/instance'
import apiPlugin from '@/api/modules/plugin'

defineOptions({
  name: 'PluginConfigForm',
})

const props = defineProps<{
  pluginId: string
  schema?: PluginConfigSchemaSpec | null
  actions?: PluginActionSpec[]
  enabled?: boolean
}>()

const emit = defineEmits<{
  (event: 'saved'): void
}>()

const { auth: hasPermission } = useAppAuth()
const message = useMessage()
const dialog = useDialog()

const loading = ref(false)
const saving = ref(false)
const runningActionId = ref<string | null>(null)
const errorMessage = ref<string | null>(null)
const secretConfiguredKeys = ref<string[]>([])
const clearSecretKeys = ref<string[]>([])
const values = reactive<Record<string, unknown>>({})
const instances = ref<InstanceItem[]>([])

const canManage = computed(() => hasPermission('plugin:manage'))
const fields = computed<PluginConfigField[]>(() => props.schema?.fields ?? [])
const hasInstanceSelect = computed(() => fields.value.some(field => field.type === 'instanceSelect'))
const instanceOptions = computed(() =>
  instances.value.map(item => ({
    label: item.name ? `${item.name} (${item.id})` : item.id,
    value: item.id,
  })),
)

function isSecretConfigured(key: string): boolean {
  return secretConfiguredKeys.value.includes(key) && !clearSecretKeys.value.includes(key)
}

function markClearSecret(key: string, checked: boolean) {
  const set = new Set(clearSecretKeys.value)
  if (checked) {
    set.add(key)
    values[key] = ''
  }
  else {
    set.delete(key)
  }
  clearSecretKeys.value = [...set]
}

async function loadConfig() {
  loading.value = true
  errorMessage.value = null
  try {
    const tasks: Promise<unknown>[] = [
      apiPlugin.getPluginConfig(props.pluginId).then((res) => {
        for (const key of Object.keys(values)) {
          delete values[key]
        }
        Object.assign(values, res.data.values)
        secretConfiguredKeys.value = res.data.secretConfiguredKeys
        clearSecretKeys.value = []
      }),
    ]
    if (hasInstanceSelect.value && hasPermission('instance:read')) {
      tasks.push(
        apiInstance.getInstanceList()
          .then((res) => {
            if (Array.isArray(res.data)) {
              instances.value = res.data as InstanceItem[]
            }
          })
          .catch(() => undefined),
      )
    }
    await Promise.all(tasks)
  }
  catch (err) {
    errorMessage.value = (err as { error?: string })?.error ?? (err instanceof Error ? err.message : '加载插件配置失败')
  }
  finally {
    loading.value = false
  }
}

async function handleSave() {
  if (!canManage.value || !props.schema) return
  saving.value = true
  errorMessage.value = null
  try {
    const res = await apiPlugin.savePluginConfig(props.pluginId, {
      values: { ...values },
      clearSecretKeys: clearSecretKeys.value,
    })
    Object.assign(values, res.data.values)
    secretConfiguredKeys.value = res.data.secretConfiguredKeys
    clearSecretKeys.value = []
    message.success(res.data.notified ? '配置已保存并通知运行中插件热更新' : '配置已保存')
    emit('saved')
  }
  catch (err) {
    errorMessage.value = (err as { error?: string })?.error ?? (err instanceof Error ? err.message : '保存配置失败')
  }
  finally {
    saving.value = false
  }
}

async function executeAction(action: PluginActionSpec) {
  if (!canManage.value) return
  runningActionId.value = action.id
  try {
    const res = await apiPlugin.invokeAction(props.pluginId, action.id, {})
    const msg = res.data && typeof res.data === 'object' && 'message' in res.data && typeof (res.data as { message?: unknown }).message === 'string'
      ? (res.data as { message: string }).message
      : `动作「${action.label}」执行成功`
    message.success(msg)
  }
  catch (err) {
    const msg = (err as { error?: string })?.error ?? (err instanceof Error ? err.message : `动作「${action.label}」执行失败`)
    message.error(msg)
  }
  finally {
    runningActionId.value = null
  }
}

function handleActionClick(action: PluginActionSpec) {
  if (!canManage.value) return
  if (action.confirmMessage) {
    dialog.warning({
      title: `确认执行「${action.label}」？`,
      content: action.confirmMessage,
      positiveText: '确认执行',
      negativeText: '取消',
      onPositiveClick: () => {
        void executeAction(action)
      },
    })
    return
  }
  void executeAction(action)
}

watch(() => props.pluginId, () => {
  void loadConfig()
})

onMounted(() => {
  void loadConfig()
})
</script>

<template>
  <NSpin :show="loading">
    <div class="space-y-4 text-sm">
      <NAlert v-if="errorMessage" type="error" :bordered="false">
        {{ errorMessage }}
      </NAlert>

      <div v-if="schema?.description" class="text-xs text-muted-foreground">
        {{ schema.description }}
      </div>

      <div v-if="fields.length > 0" class="space-y-3">
        <div v-for="field in fields" :key="field.key" class="space-y-1">
          <div class="flex items-center justify-between gap-2">
            <label class="text-xs font-medium">
              {{ field.label }}
              <span v-if="field.required" class="text-rose-500 ml-0.5">*</span>
            </label>
            <NCheckbox
              v-if="field.type === 'secret' && canManage && secretConfiguredKeys.includes(field.key)"
              :checked="clearSecretKeys.includes(field.key)"
              size="small"
              @update:checked="val => markClearSecret(field.key, val)"
            >
              清空已保存密钥
            </NCheckbox>
          </div>

          <NInput
            v-if="field.type === 'string'"
            :value="String(values[field.key] ?? '')"
            size="small"
            :disabled="!canManage"
            :placeholder="field.placeholder"
            @update:value="val => { values[field.key] = val }"
          />

          <NInput
            v-else-if="field.type === 'textarea'"
            :value="String(values[field.key] ?? '')"
            type="textarea"
            :rows="3"
            size="small"
            :disabled="!canManage"
            :placeholder="field.placeholder"
            @update:value="val => { values[field.key] = val }"
          />

          <NInput
            v-else-if="field.type === 'secret'"
            :value="String(values[field.key] ?? '')"
            type="password"
            show-password-on="click"
            size="small"
            :disabled="!canManage || clearSecretKeys.includes(field.key)"
            :placeholder="isSecretConfigured(field.key) ? '已保存，留空保持不变' : (field.placeholder || '输入敏感凭据')"
            @update:value="val => { values[field.key] = val }"
          />

          <NInputNumber
            v-else-if="field.type === 'number'"
            :value="typeof values[field.key] === 'number' ? (values[field.key] as number) : null"
            size="small"
            class="w-full"
            :min="field.min"
            :max="field.max"
            :step="field.step"
            :disabled="!canManage"
            :placeholder="field.placeholder"
            @update:value="val => { values[field.key] = val }"
          />

          <NSwitch
            v-else-if="field.type === 'boolean'"
            :value="Boolean(values[field.key])"
            size="small"
            :disabled="!canManage"
            @update:value="val => { values[field.key] = val }"
          />

          <NSelect
            v-else-if="field.type === 'select'"
            :value="(values[field.key] as string | number | null) || null"
            size="small"
            clearable
            :disabled="!canManage"
            :options="field.options ?? []"
            :placeholder="field.placeholder || '请选择'"
            @update:value="val => { values[field.key] = val ?? '' }"
          />

          <NSelect
            v-else-if="field.type === 'multiselect'"
            :value="Array.isArray(values[field.key]) ? (values[field.key] as Array<string | number>) : []"
            size="small"
            multiple
            :disabled="!canManage"
            :options="field.options ?? []"
            :placeholder="field.placeholder || '可多选'"
            @update:value="val => { values[field.key] = val }"
          />

          <NSelect
            v-else-if="field.type === 'instanceSelect'"
            :value="(values[field.key] as string | null) || null"
            size="small"
            clearable
            filterable
            :disabled="!canManage"
            :options="instanceOptions"
            :placeholder="hasPermission('instance:read') ? (field.placeholder || '选择目标实例') : '缺少 instance:read 权限'"
            @update:value="val => { values[field.key] = val ?? '' }"
          />

          <div v-if="field.description" class="text-[11px] text-muted-foreground">
            {{ field.description }}
          </div>
        </div>

        <div v-if="canManage" class="flex justify-end pt-2 border-t border-border/60">
          <NButton type="primary" size="small" :loading="saving" @click="handleSave">
            保存配置
          </NButton>
        </div>
      </div>

      <div v-if="actions && actions.length > 0" class="space-y-2 pt-2 border-t border-border/60">
        <div class="text-xs font-medium">
          插件动作
        </div>
        <div class="flex flex-wrap gap-2">
          <NButton
            v-for="action in actions"
            :key="action.id"
            size="small"
            :type="action.variant && action.variant !== 'default' ? action.variant : 'default'"
            :secondary="action.variant !== 'primary'"
            :disabled="!canManage || !enabled"
            :loading="runningActionId === action.id"
            :title="action.description"
            @click="handleActionClick(action)"
          >
            {{ action.label }}
          </NButton>
        </div>
        <div v-if="!enabled" class="text-[11px] text-muted-foreground">
          请先启用插件后再执行测试或运维动作。
        </div>
      </div>
    </div>
  </NSpin>
</template>
