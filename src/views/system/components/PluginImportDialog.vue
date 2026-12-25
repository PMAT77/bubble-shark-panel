<script setup lang="ts">
import type { PluginImportInspectResult } from '../../../../shared/contracts/plugin'
import { NAlert, NButton, NInput, NModal, NSpin, NTabPane, NTabs, NTag } from 'naive-ui'
import { computed, ref } from 'vue'
import apiPlugin from '@/api/modules/plugin'
import { keyboardTabProps } from '@/utils/keyboardTab'
import { capabilityLabel, isDangerousCapability } from '../pluginStorePresentation'

const props = defineProps<{
  show: boolean
}>()

const emit = defineEmits<{
  (event: 'update:show', value: boolean): void
  (event: 'imported', message: string): void
}>()

const fileInput = ref<HTMLInputElement | null>(null)
const { auth: hasPermission } = useAppAuth()
const mode = ref<'file' | 'url'>('file')
const packageUrl = ref('')
const dragging = ref(false)
const inspecting = ref(false)
const importing = ref(false)
const inspected = ref<PluginImportInspectResult | null>(null)
const errorMessage = ref<string | null>(null)

const analysis = computed(() => inspected.value?.analysis ?? null)
const isUpgrade = computed(() => Boolean(analysis.value?.existingInstalled))

function close() {
  if (importing.value) return
  emit('update:show', false)
  reset()
}

function reset() {
  inspected.value = null
  errorMessage.value = null
  dragging.value = false
  if (fileInput.value) {
    fileInput.value.value = ''
  }
}

function pickFile() {
  reset()
  fileInput.value?.click()
}

async function inspectFile(file: File) {
  inspecting.value = true
  errorMessage.value = null
  inspected.value = null
  try {
    const { data } = await apiPlugin.inspectPackage(file)
    inspected.value = data
  }
  catch (error) {
    errorMessage.value = readErrorMessage(error, '插件包校验失败，请确认拿到的是完整的插件包。')
  }
  finally {
    inspecting.value = false
  }
}

async function onFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  await inspectFile(file)
}

async function onDrop(event: DragEvent) {
  dragging.value = false
  if (inspecting.value || importing.value) return
  const file = event.dataTransfer?.files?.[0]
  if (!file) return
  await inspectFile(file)
}

async function inspectFromUrl() {
  const url = packageUrl.value.trim()
  if (!url) {
    errorMessage.value = '请输入插件包下载直链（http:// 或 https://）'
    return
  }
  inspecting.value = true
  errorMessage.value = null
  inspected.value = null
  try {
    const { data } = await apiPlugin.inspectUrl(url)
    inspected.value = data
  }
  catch (error) {
    errorMessage.value = readErrorMessage(error, '从直链拉取或校验插件包失败。')
  }
  finally {
    inspecting.value = false
  }
}

async function confirmImport() {
  if (!inspected.value) return
  importing.value = true
  try {
    const { data } = await apiPlugin.confirmImport({
      uploadId: inspected.value.uploadId,
      overwriteExisting: isUpgrade.value,
    })
    emit('imported', data.message)
    emit('update:show', false)
    reset()
  }
  catch (error) {
    errorMessage.value = readErrorMessage(error, '导入失败，请重新选择插件包。')
  }
  finally {
    importing.value = false
  }
}

function readErrorMessage(error: unknown, fallback: string): string {
  const detail = (error as { error?: unknown })?.error ?? (error as { message?: unknown })?.message
  return typeof detail === 'string' && detail.trim() ? detail : fallback
}
</script>

<template>
  <NModal
    :show="show"
    preset="card"
    class="max-w-2xl"
    title="导入或升级插件包"
    :mask-closable="!importing"
    @update:show="value => (value ? emit('update:show', true) : close())"
  >
    <div class="space-y-3 text-sm">
      <NAlert type="warning" :bordered="false">
        安全提醒：第三方插件以独立进程运行在与面板相同的系统用户下，无内核级沙箱，仅允许纯 JS/ESM 脚本（禁止原生二进制扩展）。请仅导入来源可信的插件包。
      </NAlert>

      <NTabs v-model:value="mode" type="line" size="small" @update:value="reset">
        <NTabPane name="file" tab="本地压缩包" :tab-props="keyboardTabProps(mode === 'file')">
          <input
            ref="fileInput"
            type="file"
            accept=".zip,.tar.gz,.tgz,application/zip,application/gzip"
            class="hidden"
            @change="onFileChange"
          >
          <div
            class="rounded-lg border border-dashed px-4 py-6 text-center transition-colors"
            :class="dragging ? 'border-primary bg-primary/5' : 'border-border'"
            @dragover.prevent="dragging = true"
            @dragleave.prevent="dragging = false"
            @drop.prevent="onDrop"
          >
            <p class="text-xs text-muted-foreground mb-3">
              拖拽 .zip / .tar.gz 插件包到此处，或点击选择文件
            </p>
            <NButton size="small" :loading="inspecting" :disabled="importing" @click="pickFile">
              {{ analysis ? '重新选择' : '选择插件包' }}
            </NButton>
          </div>
        </NTabPane>

        <NTabPane name="url" tab="粘贴直链拉取" :tab-props="keyboardTabProps(mode === 'url')">
          <div class="flex flex-wrap items-center gap-2 pt-1">
            <NInput
              v-model:value="packageUrl"
              size="small"
              class="flex-1 min-w-52"
              :disabled="inspecting || importing"
              placeholder="https://example.com/plugin-v2.0.0.zip"
              @keydown.enter.prevent="inspectFromUrl"
            />
            <NButton size="small" :loading="inspecting" :disabled="importing" @click="inspectFromUrl">
              拉取并校验
            </NButton>
          </div>
          <p class="mt-2 text-xs text-muted-foreground">
            禁止访问本机或内网地址，校验通过后仍需二次确认才会写入插件目录。
          </p>
        </NTabPane>
      </NTabs>

      <NAlert v-if="errorMessage" type="error" :bordered="false">
        {{ errorMessage }}
      </NAlert>

      <NSpin :show="inspecting">
        <div v-if="analysis" class="space-y-2 rounded-md border px-3 py-2">
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-medium">{{ analysis.name }}</span>
            <span class="text-xs text-muted-foreground">v{{ analysis.version }}</span>
            <NTag size="small" :bordered="false" type="success">
              校验通过
            </NTag>
            <NTag v-if="isUpgrade" size="small" :bordered="false" type="info">
              覆盖升级（{{ analysis.existingVersion || '旧版' }} → v{{ analysis.version }}）
            </NTag>
            <NTag size="small" :bordered="false">
              {{ analysis.signed ? `已签名：${analysis.publisher ?? '未知发布方'}` : '未签名' }}
            </NTag>
          </div>

          <div class="text-xs text-muted-foreground">
            标识 {{ analysis.pluginId }} · 接口版本 {{ analysis.apiVersion }}
          </div>

          <div v-if="analysis.description" class="text-xs text-muted-foreground">
            {{ analysis.description }}
          </div>

          <div v-if="analysis.capabilities.length > 0" class="flex flex-wrap items-center gap-1">
            <span class="text-xs text-muted-foreground">申请的能力：</span>
            <NTag
              v-for="capability in analysis.capabilities"
              :key="capability"
              size="tiny"
              :bordered="false"
              :type="isDangerousCapability(capability) ? 'warning' : 'default'"
            >
              {{ capabilityLabel(capability) }}
            </NTag>
          </div>

          <NAlert v-if="isUpgrade" type="info" :bordered="false">
            将覆盖旧版代码并默认停用；原有插件配置与数据目录（plugin-data）会完整保留。
          </NAlert>
          <NAlert v-if="analysis.requiredLicenseGap" type="warning" :bordered="false">
            导入后还不能启用：{{ analysis.requiredLicenseGap }}
          </NAlert>
          <NAlert v-else-if="!isUpgrade" type="success" :bordered="false">
            授权要求已满足，导入后默认停用，确认无误后手动启用。
          </NAlert>
        </div>
      </NSpin>
    </div>

    <template #footer>
      <div class="flex justify-end gap-2">
        <NButton :disabled="importing" @click="close">
          取消
        </NButton>
        <NButton
          v-if="hasPermission('plugin:manage')"
          type="primary"
          :disabled="!analysis"
          :loading="importing"
          @click="confirmImport"
        >
          {{ isUpgrade ? '确认覆盖升级' : '确认导入' }}
        </NButton>
      </div>
    </template>
  </NModal>
</template>
