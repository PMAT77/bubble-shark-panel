<script setup lang="ts">
import { NButton, NModal, NProgress, NTag, useMessage } from 'naive-ui'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { TunnelAssetStatus } from '../../../shared/contracts/tunnel'
import apiTunnel from '@/api/modules/tunnel'
import { apiErrorMessage } from '@/utils/apiErrorMessage'

defineOptions({
  name: 'TunnelAssetModal',
})

export interface TunnelAssetApiAdapter {
  getStatus: () => Promise<{ data: TunnelAssetStatus }>
  download: () => Promise<{ data: { message: string, status: TunnelAssetStatus } }>
  importArchive: (file: File) => Promise<{ data: { message: string, status: TunnelAssetStatus } }>
}

const props = withDefaults(defineProps<{
  show: boolean
  asset: TunnelAssetStatus | null
  variant?: 'desktop' | 'web'
  engineName?: string
  modalTitle?: string
  archiveAccept?: string
  apiAdapter?: TunnelAssetApiAdapter
}>(), {
  variant: 'desktop',
  engineName: 'EasyTier',
  modalTitle: undefined,
  archiveAccept: undefined,
  apiAdapter: undefined,
})

const emit = defineEmits<{
  (e: 'update:show', value: boolean): void
  (e: 'updated', status: TunnelAssetStatus): void
  (e: 'ready', status: TunnelAssetStatus): void
}>()

import { getDesktopBridge } from '@/utils/desktop-bridge'

const message = useMessage()
const { auth: hasPermission } = useAppAuth()
const desktopBridge = getDesktopBridge()
const isDesktop = computed(() => props.variant === 'desktop')
const canManage = computed(() => hasPermission('tunnel:manage'))
const effectiveTitle = computed(() => props.modalTitle || `准备 ${props.engineName} 组网引擎`)
const effectiveAdapter = computed<TunnelAssetApiAdapter>(() => props.apiAdapter ?? {
  getStatus: () => apiTunnel.getTunnelAssetStatus(),
  download: () => apiTunnel.downloadTunnelAsset(),
  importArchive: (file: File) => apiTunnel.importTunnelAsset(file),
})
const effectiveArchiveFormat = computed<'zip' | 'tar.gz'>(() => {
  if (localAsset.value?.archiveFormat) return localAsset.value.archiveFormat
  return (props.archiveAccept ?? '').includes('tar.gz') ? 'tar.gz' : 'zip'
})
const effectiveAccept = computed(() =>
  props.archiveAccept ?? (effectiveArchiveFormat.value === 'tar.gz' ? '.tar.gz,.tgz' : '.zip'),
)
const isSecurityBlockError = computed(() =>
  Boolean(localAsset.value?.error && /Defender|安全软件|杀毒|隔离/i.test(localAsset.value.error)),
)

const localAsset = ref<TunnelAssetStatus | null>(props.asset)
const startingDownload = ref(false)
const importing = ref(false)
const dragOver = ref(false)
const watchedDownload = ref(false)
const fileInputRef = ref<HTMLInputElement | null>(null)
let pollTimer: ReturnType<typeof setInterval> | null = null

watch(() => props.asset, (next) => {
  if (next) localAsset.value = next
})

watch(() => props.show, (visible) => {
  if (visible) {
    void refreshStatus()
  }
  else {
    watchedDownload.value = false
    stopPolling()
  }
}, { immediate: true })

function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return '0 B'
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

function ensurePolling() {
  if (pollTimer || !props.show) return
  pollTimer = setInterval(() => {
    void refreshStatus()
  }, 1200)
}

async function refreshStatus() {
  if (!hasPermission('tunnel:read')) return
  try {
    const res = await effectiveAdapter.value.getStatus()
    localAsset.value = res.data
    emit('updated', res.data)
    if (res.data.downloading) {
      watchedDownload.value = true
      ensurePolling()
    }
    else {
      stopPolling()
      if (watchedDownload.value && res.data.ready) {
        watchedDownload.value = false
        message.success(`${props.engineName} 引擎已就绪`)
        emit('ready', res.data)
        emit('update:show', false)
      }
    }
  }
  catch {
    stopPolling()
  }
}

async function handleDownload() {
  if (!canManage.value || startingDownload.value) return
  startingDownload.value = true
  try {
    const res = await effectiveAdapter.value.download()
    localAsset.value = res.data.status
    emit('updated', res.data.status)
    watchedDownload.value = true
    message.info(res.data.message)
    ensurePolling()
  }
  catch (err) {
    message.error(apiErrorMessage(err, '发起下载失败'))
  }
  finally {
    startingDownload.value = false
  }
}

async function importArchiveFile(file: File | undefined) {
  if (!file || !canManage.value || importing.value) return
  importing.value = true
  try {
    const res = await effectiveAdapter.value.importArchive(file)
    localAsset.value = res.data.status
    emit('updated', res.data.status)
    message.success(res.data.message)
    if (res.data.status.ready) {
      watchedDownload.value = false
      emit('ready', res.data.status)
      emit('update:show', false)
    }
  }
  catch (err) {
    message.error(apiErrorMessage(err, '导入离线包失败'))
  }
  finally {
    importing.value = false
    if (fileInputRef.value) fileInputRef.value.value = ''
  }
}

async function handleOpenAssetDir() {
  const dir = localAsset.value?.assetDir
  if (!dir) return
  if (isDesktop.value && desktopBridge?.openPathInExplorer) {
    try {
      await desktopBridge.openPathInExplorer(dir)
      return
    }
    catch {
      // 回退为复制路径
    }
  }
  const { copyTextToClipboard } = await import('@/utils/copyToClipboard')
  const ok = await copyTextToClipboard(dir)
  if (ok) message.success('引擎目录路径已复制')
  else message.error('复制失败，请手动复制')
}

function onFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  void importArchiveFile(input.files?.[0])
}

function onDrop(event: DragEvent) {
  dragOver.value = false
  void importArchiveFile(event.dataTransfer?.files?.[0])
}

onBeforeUnmount(stopPolling)
</script>

<template>
  <NModal
    :show="show"
    preset="card"
    :title="effectiveTitle"
    style="width: 480px; max-width: 94vw;"
    @update:show="val => emit('update:show', val)"
  >
    <div class="space-y-4">
      <div class="flex items-center justify-between gap-2 text-xs">
        <span :class="isDesktop ? 'text-[#B5A99D]' : 'text-muted-foreground'">
          {{ localAsset?.version || '-' }} · {{ localAsset?.platformArch || '-' }}
        </span>
        <NTag v-if="localAsset?.ready" size="small" type="success" :bordered="false">
          SHA-256 已校验
        </NTag>
        <NTag v-else-if="localAsset?.downloading" size="small" type="warning" :bordered="false">
          下载中
        </NTag>
        <NTag v-else size="small" :bordered="false">
          未安装
        </NTag>
      </div>

      <div v-if="localAsset?.downloading" class="space-y-2 rounded-lg border p-3" :class="isDesktop ? 'border-[#2E2720] bg-[#161311]' : 'border-border bg-muted/40'">
        <div class="flex items-center justify-between text-xs">
          <span>{{ localAsset.sourceLabel || '正在连接镜像源' }}</span>
          <span class="font-mono">
            {{ formatBytes(localAsset.downloadedBytes) }}
            <template v-if="localAsset.totalBytes"> / {{ formatBytes(localAsset.totalBytes) }}</template>
            <template v-if="localAsset.speedBytesPerSec"> · {{ formatBytes(localAsset.speedBytesPerSec) }}/s</template>
          </span>
        </div>
        <NProgress type="line" :percentage="localAsset.progressPercent" color="#E8923A" />
      </div>

      <div v-if="localAsset?.error" class="space-y-1.5 rounded-lg border p-2.5 text-xs" :class="isDesktop ? 'border-rose-500/30 bg-rose-500/8 text-rose-300' : 'border-rose-500/30 bg-rose-500/5 text-rose-600 dark:text-rose-400'">
        <p class="m-0 leading-relaxed">
          {{ localAsset.error }}
        </p>
        <div v-if="isSecurityBlockError && localAsset.assetDir" class="flex flex-wrap items-center justify-between gap-2 pt-1">
          <code class="max-w-full truncate font-mono text-[11px] opacity-85">{{ localAsset.assetDir }}</code>
          <NButton size="tiny" secondary @click="handleOpenAssetDir">
            {{ isDesktop && desktopBridge?.openPathInExplorer ? '打开白名单目录' : '复制目录路径' }}
          </NButton>
        </div>
      </div>

      <input
        ref="fileInputRef"
        type="file"
        :accept="effectiveAccept"
        class="hidden"
        @change="onFileChange"
      >

      <div
        v-if="localAsset?.ready && !localAsset?.downloading"
        class="space-y-4"
      >
        <div
          class="flex items-start gap-3 rounded-xl border p-4"
          :class="isDesktop ? 'border-[#2D4032] bg-[#161D18]' : 'border-emerald-500/30 bg-emerald-500/5'"
        >
          <FaIcon name="i-lucide:circle-check-big" class="mt-0.5 size-5 shrink-0 text-[#55C77A]" />
          <div class="space-y-1">
            <div class="text-sm font-semibold" :class="isDesktop ? 'text-[#E8F5EC]' : 'text-foreground'">
              {{ engineName }} {{ localAsset.version }} 已就绪
            </div>
            <div class="text-xs" :class="isDesktop ? 'text-[#9FB8A7]' : 'text-muted-foreground'">
              已通过 SHA-256 校验，可直接开启联机
            </div>
          </div>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2">
          <div v-if="canManage" class="flex flex-wrap items-center gap-1">
            <NButton
              size="small"
              quaternary
              :loading="startingDownload"
              @click="handleDownload"
            >
              重新下载
            </NButton>
            <NButton
              size="small"
              quaternary
              :loading="importing"
              @click="fileInputRef?.click()"
            >
              导入离线包替换
            </NButton>
          </div>
          <div v-else />
          <NButton
            size="small"
            type="primary"
            @click="emit('update:show', false)"
          >
            完成
          </NButton>
        </div>
      </div>

      <div
        v-else
        class="rounded-xl border border-dashed p-5 text-center transition-colors"
        :class="[
          dragOver ? 'border-[#E8923A] bg-[#E8923A]/10' : (isDesktop ? 'border-[#3A3128] bg-[#161311]' : 'border-border bg-muted/20'),
        ]"
        @dragover.prevent="dragOver = true"
        @dragleave.prevent="dragOver = false"
        @drop.prevent="onDrop"
      >
        <FaIcon name="i-lucide:package-check" class="mx-auto mb-2 size-6 opacity-75" />
        <div class="text-xs font-medium">
          拖拽官方 {{ engineName }} {{ effectiveArchiveFormat === 'tar.gz' ? '.tar.gz' : '.zip' }} 离线包到此处
        </div>
        <div v-if="localAsset?.archiveFileName" class="mt-1 font-mono text-[11px] opacity-55">
          {{ localAsset.archiveFileName }}
        </div>
        <div class="mt-1 text-[11px] opacity-65">
          自动执行压缩包与核心可执行文件 SHA-256 强校验
        </div>
        <div class="mt-3 flex flex-wrap justify-center gap-2">
          <NButton
            v-if="canManage"
            size="small"
            secondary
            :loading="importing"
            :disabled="Boolean(localAsset?.downloading)"
            @click="fileInputRef?.click()"
          >
            选择离线包
          </NButton>
          <NButton
            v-if="canManage"
            size="small"
            type="primary"
            :loading="startingDownload || Boolean(localAsset?.downloading)"
            @click="handleDownload"
          >
            镜像加速下载
          </NButton>
        </div>
      </div>
    </div>
  </NModal>
</template>
