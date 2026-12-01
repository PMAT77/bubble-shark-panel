<script setup lang="ts">
import { NButton, NInput, NPopover } from 'naive-ui'
import { ref, watch } from 'vue'
import { extractWorkshopId } from '../modDisplayHelpers'

defineOptions({
  name: 'AddModPopover',
})

const props = defineProps<{
  show: boolean
  disabled: boolean
  submitting: boolean
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  subscribe: [workshopId: string]
  openLocalImport: []
}>()

const input = ref('')
const inputRef = ref<InstanceType<typeof NInput> | null>(null)
const error = ref('')

watch(input, () => {
  error.value = ''
})

function reset() {
  input.value = ''
  error.value = ''
}

function submit() {
  if (props.submitting) {
    return
  }
  const workshopId = extractWorkshopId(input.value)
  if (!workshopId) {
    error.value = '请输入有效的创意工坊 ID 或 Mod 详情页链接'
    inputRef.value?.focus()
    return
  }
  emit('subscribe', workshopId)
}

function handleLocalImport() {
  emit('update:show', false)
  emit('openLocalImport')
}

defineExpose({
  reset,
})
</script>

<template>
  <NPopover
    :show="show"
    trigger="click"
    placement="bottom-end"
    :show-arrow="false"
    @update:show="emit('update:show', $event)"
  >
    <template #trigger>
      <NButton type="primary" size="small" :disabled="disabled">
        添加 Mod
      </NButton>
    </template>
    <form class="mod-add-form space-y-3" @submit.prevent="submit">
      <label for="mod-workshop-id" class="block text-sm font-medium">工坊 ID 或详情页链接</label>
      <NInput
        ref="inputRef"
        v-model:value="input"
        :input-props="{
          id: 'mod-workshop-id',
          spellcheck: false,
          'aria-invalid': Boolean(error),
          'aria-describedby': error ? 'mod-workshop-error' : undefined,
        }"
        placeholder="例如 378160973 或工坊详情页链接"
        :disabled="submitting"
        clearable
      />
      <p v-if="error" id="mod-workshop-error" role="alert" class="text-sm text-rose-600 dark:text-rose-400">
        {{ error }}
      </p>
      <div class="flex flex-wrap gap-2">
        <NButton type="primary" size="small" attr-type="submit" :loading="submitting" :disabled="disabled">
          订阅
        </NButton>
        <NButton size="small" :disabled="disabled || submitting" @click="handleLocalImport">
          从本地导入
        </NButton>
      </div>
    </form>
  </NPopover>
</template>

<style scoped>
.mod-add-form { width: min(320px, calc(100vw - 64px)); }
</style>
