<script setup lang="ts">
import type { LicenseStatusResponse } from '../../../../shared/contracts/license'
import { NButton, NInput, NModal, NSpin, NTag, useMessage } from 'naive-ui'
import { computed, ref, watch } from 'vue'
import apiPlugin from '@/api/modules/plugin'
import { copyTextToClipboard } from '@/utils/copyToClipboard'

const props = withDefaults(defineProps<{
  show: boolean
  variant?: 'web' | 'desktop'
}>(), {
  variant: 'web',
})

const emit = defineEmits<{
  (event: 'update:show', value: boolean): void
  (event: 'activated', status: LicenseStatusResponse): void
}>()

const { auth: hasPermission } = useAppAuth()
const message = useMessage()

const isDesktop = computed(() => props.variant === 'desktop')
const loading = ref(false)
const submitting = ref(false)
const status = ref<LicenseStatusResponse | null>(null)
const inputText = ref('')
const errorText = ref('')
const fileInputRef = ref<HTMLInputElement | null>(null)

const CAPABILITY_LABELS: Record<string, string> = {
  'remote-backup': '异地与云备份',
  'audit-log': '操作审计日志',
  'multi-node': '多节点统一管理',
  'advanced-rbac': '高级权限与角色',
}

const statusMeta = computed(() => {
  const current = status.value?.license.status
  if (current === 'active') return { label: '已激活', type: 'success' as const }
  if (current === 'expired') return { label: '已过期', type: 'warning' as const }
  if (current === 'invalid') return { label: '无效', type: 'error' as const }
  return { label: '未激活', type: 'default' as const }
})

function capabilityName(key: string): string {
  return CAPABILITY_LABELS[key] ?? key
}

function formatExpiry(expiresAt: string | null, daysRemaining: number | null): string {
  if (!expiresAt) return '永久'
  const datePart = expiresAt.slice(0, 10)
  return daysRemaining === null ? datePart : `${datePart}（剩余 ${daysRemaining} 天）`
}

async function loadStatus() {
  loading.value = true
  errorText.value = ''
  try {
    const response = await apiPlugin.getPluginLicenseStatus()
    status.value = response.data
  }
  catch {
    status.value = null
  }
  finally {
    loading.value = false
  }
}

watch(() => props.show, (visible) => {
  if (visible) {
    errorText.value = ''
    void loadStatus()
  }
})

async function copyFingerprint() {
  const fp = status.value?.fingerprint
  if (!fp) return
  const ok = await copyTextToClipboard(fp)
  if (ok) message.success('设备指纹已复制')
  else message.error('复制失败，请手动选中复制')
}

function triggerFilePick() {
  fileInputRef.value?.click()
}

async function handleFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    const text = await file.text()
    inputText.value = text.trim()
    errorText.value = ''
  }
  catch {
    message.error('读取文件失败，请直接复制内容粘贴')
  }
}

async function handleActivate() {
  if (!hasPermission('plugin:manage')) return
  const trimmed = inputText.value.trim()
  if (!trimmed) {
    errorText.value = '请先粘贴激活码或 license.json 内容'
    return
  }
  submitting.value = true
  errorText.value = ''
  try {
    const response = await apiPlugin.activatePluginLicense(trimmed)
    status.value = response.data
    inputText.value = ''
    message.success('授权已激活，商业插件权限已同步')
    emit('activated', response.data)
    emit('update:show', false)
  }
  catch (error) {
    const msg = (error as { error?: string, message?: string })?.error
      ?? (error as { message?: string })?.message
      ?? '激活失败，请检查激活码是否完整且与本机匹配'
    errorText.value = msg
  }
  finally {
    submitting.value = false
  }
}
</script>

<template>
  <NModal
    :show="show"
    preset="card"
    class="max-w-lg"
    title="激活商业授权"
    @update:show="emit('update:show', $event)"
  >
    <NSpin :show="loading">
      <div class="space-y-4 text-sm">
        <!-- 当前授权摘要 -->
        <div
          class="space-y-2.5 rounded-xl border p-3.5"
          :class="isDesktop ? 'border-[#2E2720] bg-[#14110E]' : 'border-border bg-muted/30'"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs font-medium" :class="isDesktop ? 'text-[#B5A99D]' : 'text-muted-foreground'">
              当前状态
            </span>
            <NTag size="small" :bordered="false" :type="statusMeta.type">
              {{ statusMeta.label }}
            </NTag>
          </div>

          <div v-if="status?.license.status === 'active'" class="space-y-1.5 text-xs">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">客户</span>
              <span>{{ status.license.customer || '—' }}</span>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">有效期</span>
              <span>{{ formatExpiry(status.license.expiresAt, status.license.daysRemaining) }}</span>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">已开通能力</span>
              <div class="flex flex-wrap justify-end gap-1">
                <NTag
                  v-for="cap in status.license.capabilities"
                  :key="cap"
                  size="tiny"
                  :bordered="false"
                  type="success"
                >
                  {{ capabilityName(cap) }}
                </NTag>
              </div>
            </div>
          </div>
          <p v-else class="text-xs leading-relaxed" :class="isDesktop ? 'text-[#9E9388]' : 'text-muted-foreground'">
            {{ status?.license.message || '未激活授权；面板核心功能完整可用，不受任何影响。' }}
          </p>

          <div
            v-if="status?.fingerprint"
            class="flex items-center justify-between gap-2 border-t pt-2.5 text-xs"
            :class="isDesktop ? 'border-[#2B241D]' : 'border-border/70'"
          >
            <div class="min-w-0">
              <span :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">本机指纹：</span>
              <code class="font-mono text-[11px] select-all break-all">{{ status.fingerprint }}</code>
            </div>
            <NButton size="tiny" secondary class="shrink-0" @click="copyFingerprint">
              复制
            </NButton>
          </div>
          <p
            v-if="status && !status.publicKeyConfigured"
            class="text-[11px] leading-relaxed"
            :class="isDesktop ? 'text-[#C89F72]' : 'text-amber-600 dark:text-amber-400'"
          >
            当前构建尚未内置授权公钥，如需校验官方激活码请使用官方发行版或配置 BSP_LICENSE_PUBLIC_KEY。
          </p>
        </div>

        <!-- 激活输入区 -->
        <div v-if="hasPermission('plugin:manage')" class="space-y-2">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-medium">粘贴激活码或授权文件</span>
            <NButton size="tiny" quaternary @click="triggerFilePick">
              <template #icon>
                <FaIcon name="ri:file-upload-line" class="size-3.5" aria-hidden="true" />
              </template>
              从文件读取
            </NButton>
            <input
              ref="fileInputRef"
              type="file"
              accept=".json,.txt,application/json,text/plain"
              class="hidden"
              @change="handleFileChange"
            >
          </div>

          <NInput
            v-model:value="inputText"
            type="textarea"
            :rows="4"
            placeholder="粘贴以 bsp_lic_ 开头的单行激活码，或粘贴 license.json 内容"
            @input="errorText = ''"
          />

          <p v-if="errorText" class="text-xs leading-relaxed text-rose-600 dark:text-rose-400">
            {{ errorText }}
          </p>
          <p v-else class="text-[11px]" :class="isDesktop ? 'text-[#8D8277]' : 'text-muted-foreground'">
            校验通过后将自动保存并立即同步商业插件权限，校验失败不会覆盖已有有效授权。
          </p>
        </div>

        <div class="flex items-center justify-end gap-2 pt-1">
          <NButton size="small" secondary @click="emit('update:show', false)">
            关闭
          </NButton>
          <NButton
            v-if="hasPermission('plugin:manage')"
            size="small"
            type="primary"
            :loading="submitting"
            @click="handleActivate"
          >
            验证并激活
          </NButton>
        </div>
      </div>
    </NSpin>
  </NModal>
</template>
