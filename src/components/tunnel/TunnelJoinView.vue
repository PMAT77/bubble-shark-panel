<script setup lang="ts">
import { NButton, NInput, NTag, useMessage } from 'naive-ui'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { TunnelStatusSnapshot } from '../../../shared/contracts/tunnel'
import { extractJoinCode } from '../../../shared/tunnel/room-code'
import { copyTextToClipboard } from '@/utils/copyToClipboard'

defineOptions({
  name: 'TunnelJoinView',
})

const props = withDefaults(defineProps<{
  snapshot: TunnelStatusSnapshot
  busy?: boolean
  variant?: 'desktop' | 'web'
}>(), {
  busy: false,
  variant: 'desktop',
})

const emit = defineEmits<{
  (e: 'connect', code: string): void
  (e: 'disconnect'): void
  (e: 'open-asset'): void
}>()

const message = useMessage()
const { auth: hasPermission } = useAppAuth()
const isDesktop = computed(() => props.variant === 'desktop')
const canManage = computed(() => hasPermission('tunnel:manage'))

const rawInput = ref('')
const clipboardHintCode = ref<string | null>(null)

const parsedCode = computed(() => extractJoinCode(rawInput.value))
const isConnected = computed(() => props.snapshot.running && props.snapshot.role === 'guest')
const guest = computed(() => props.snapshot.guestConnection ?? null)

const validationHint = computed(() => {
  if (!rawInput.value.trim()) return null
  if (parsedCode.value) {
    return {
      ok: true,
      text: parsedCode.value.kind === 'room-code'
        ? `已识别房间码：${parsedCode.value.formattedCode}`
        : '已识别自建节点邀请码',
    }
  }
  return {
    ok: false,
    text: '未识别到有效房间码或邀请码，请核对是否漏填字符',
  }
})

async function probeClipboardForCode() {
  if (isConnected.value || typeof navigator === 'undefined' || !navigator.clipboard?.readText) return
  try {
    const text = await navigator.clipboard.readText()
    const hit = extractJoinCode(text)
    clipboardHintCode.value = hit && hit.formattedCode !== parsedCode.value?.formattedCode
      ? hit.formattedCode
      : null
  }
  catch {
    // 浏览器未授予剪贴板读权限时静默跳过
  }
}

async function handlePasteClipboard() {
  if (!navigator.clipboard?.readText) {
    message.warning('当前环境不支持自动读取剪贴板，请直接 Ctrl+V 粘贴')
    return
  }
  try {
    const text = await navigator.clipboard.readText()
    rawInput.value = text.trim()
    clipboardHintCode.value = null
  }
  catch {
    message.warning('请直接在输入框内按 Ctrl+V 粘贴')
  }
}

function applyClipboardHint() {
  if (!clipboardHintCode.value) return
  rawInput.value = clipboardHintCode.value
  clipboardHintCode.value = null
}

function handleSubmitConnect() {
  if (!parsedCode.value) {
    message.warning('请输入有效的 12 位房间码或 BSP1- 邀请码')
    return
  }
  emit('connect', parsedCode.value.code)
}

async function copyDirectText(text: string | null | undefined, label: string) {
  if (!text) return
  const ok = await copyTextToClipboard(text)
  if (ok) message.success(`${label}已复制`)
  else message.error('复制失败，请手动复制')
}

onMounted(() => {
  window.addEventListener('focus', probeClipboardForCode)
  void probeClipboardForCode()
})

onBeforeUnmount(() => {
  window.removeEventListener('focus', probeClipboardForCode)
})
</script>

<template>
  <div class="space-y-4">
    <!-- Hero 连线状态卡 -->
    <div
      class="relative overflow-hidden rounded-xl border p-5"
      :class="isDesktop ? 'border-[#2E2720] bg-gradient-to-br from-[#1D1814] to-[#151210]' : 'border-border bg-card'"
    >
      <div class="flex flex-wrap items-center justify-between gap-4">
        <div class="space-y-1.5">
          <div class="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px]" :class="isConnected ? 'bg-[#55C77A]/15 text-[#82D99D]' : (isDesktop ? 'bg-[#28221D] text-[#CBBFB3]' : 'bg-muted text-muted-foreground')">
            <span class="h-1.5 w-1.5 rounded-full" :class="isConnected ? 'bg-[#55C77A]' : 'bg-[#E8923A]'" />
            {{ isConnected ? '已接入好友房间' : '准备就绪' }}
          </div>
          <h2 class="m-0 text-lg font-semibold" :class="isDesktop ? 'text-[#FAF4EE]' : 'text-foreground'">
            {{ isConnected ? (guest?.roomCodeFormatted || '已连接房间') : '和朋友一起开黑' }}
          </h2>
          <p class="m-0 text-xs" :class="isDesktop ? 'text-[#9E9388]' : 'text-muted-foreground'">
            {{ isConnected ? '保持本窗口开启即可低延迟直连房主游戏世界' : '粘贴房主发来的房间码，无需公网 IP 直接进服' }}
          </p>
        </div>

        <!-- 极简双机虚线 SVG 示意图 -->
        <svg viewBox="0 0 180 72" class="h-16 w-40 shrink-0 opacity-90" aria-hidden="true">
          <rect x="8" y="10" width="44" height="30" rx="5" fill="none" :stroke="isConnected ? '#55C77A' : '#8D8277'" stroke-width="1.5" />
          <line x1="20" y1="45" x2="40" y2="45" :stroke="isConnected ? '#55C77A' : '#8D8277'" stroke-width="1.5" stroke-linecap="round" />
          <rect x="128" y="10" width="44" height="30" rx="5" fill="none" :stroke="isConnected ? '#55C77A' : '#8D8277'" stroke-width="1.5" />
          <line x1="140" y1="45" x2="160" y2="45" :stroke="isConnected ? '#55C77A' : '#8D8277'" stroke-width="1.5" stroke-linecap="round" />
          <path d="M 32 50 Q 90 74 148 50" fill="none" :stroke="isConnected ? '#55C77A' : '#4E443B'" stroke-width="1.5" stroke-dasharray="4 4" />
          <circle cx="90" cy="61" r="3.5" :fill="isConnected ? '#55C77A' : '#E8923A'">
            <animate v-if="isConnected" attributeName="opacity" values="1;0.35;1" dur="1.8s" repeatCount="indefinite" />
          </circle>
        </svg>
      </div>
    </div>

    <!-- 已连接状态驾驶舱 -->
    <div
      v-if="isConnected"
      class="space-y-4 rounded-xl border p-5"
      :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
    >
      <div class="flex flex-wrap items-center gap-3 text-xs">
        <NTag size="small" :bordered="false" :type="guest?.routeKind === 'p2p' ? 'success' : (guest?.routeKind === 'relay' ? 'warning' : 'default')">
          {{ guest?.routeKind === 'p2p' ? 'P2P 直连' : (guest?.routeKind === 'relay' ? '中继转发' : '链路探测中') }}
        </NTag>
        <span class="font-mono">
          延迟：{{ guest?.latencyMs !== null && guest?.latencyMs !== undefined ? `${guest.latencyMs.toFixed(1)} ms` : '探测中' }}
        </span>
        <span class="font-mono">
          丢包：{{ guest?.packetLossPct !== null && guest?.packetLossPct !== undefined ? `${guest.packetLossPct.toFixed(1)}%` : '-' }}
        </span>
      </div>

      <div class="rounded-lg border p-3.5" :class="isDesktop ? 'border-[#29231D] bg-[#141210]' : 'border-border bg-muted/30'">
        <div class="mb-1.5 text-[11px] opacity-65">
          进服直连指令 / 地址
        </div>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <code class="break-all font-mono text-sm text-[#F5B36B]">
            {{ guest?.directCommand || guest?.directAddress || '正在自动绑定房主游戏端口…' }}
          </code>
          <NButton
            size="small"
            type="primary"
            :disabled="!guest?.directCommand && !guest?.directAddress"
            @click="copyDirectText(guest?.directCommand || guest?.directAddress, '进服指令')"
          >
            复制进服代码
          </NButton>
        </div>
      </div>

      <div class="flex justify-end">
        <NButton v-if="canManage" size="small" type="warning" secondary :loading="busy" @click="emit('disconnect')">
          断开连接
        </NButton>
      </div>
    </div>

    <!-- 未连接输入面板 -->
    <div
      v-else
      class="space-y-3 rounded-xl border p-5"
      :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-xs font-medium" :class="isDesktop ? 'text-[#E5DCD2]' : 'text-foreground'">
          粘贴邀请码或房间码
        </span>
        <button
          v-if="clipboardHintCode"
          type="button"
          class="cursor-pointer rounded-full border border-[#E8923A]/45 bg-[#E8923A]/15 px-2.5 py-0.5 text-[11px] text-[#F5B36B] hover:bg-[#E8923A]/25"
          @click="applyClipboardHint"
        >
          剪贴板检测到：{{ clipboardHintCode }}（填入）
        </button>
      </div>

      <NInput
        v-model:value="rawInput"
        type="textarea"
        :autosize="{ minRows: 3, maxRows: 5 }"
        class="font-mono"
        placeholder="粘贴房间码（如 F403 AEF7 0E49）、BSP1- 邀请码或整段邀请文字"
      />

      <div class="flex min-h-[20px] items-center text-xs">
        <span v-if="validationHint?.ok" class="inline-flex items-center gap-1.5 text-[#55C77A]">
          <FaIcon name="i-lucide:check-circle-2" class="size-3.5" />
          {{ validationHint.text }}
        </span>
        <span v-else-if="validationHint && !validationHint.ok" class="inline-flex items-center gap-1.5 text-[#E8923A]">
          <FaIcon name="i-lucide:alert-circle" class="size-3.5" />
          {{ validationHint.text }}
        </span>
      </div>

      <div class="flex flex-wrap items-center gap-2 pt-1">
        <NButton size="small" secondary @click="handlePasteClipboard">
          从剪贴板粘贴
        </NButton>
        <NButton
          v-if="canManage"
          size="small"
          type="primary"
          :loading="busy"
          :disabled="!parsedCode"
          @click="handleSubmitConnect"
        >
          开始连接
        </NButton>
        <NButton
          v-if="!snapshot.asset.ready"
          size="small"
          quaternary
          class="ml-auto"
          @click="emit('open-asset')"
        >
          准备引擎
        </NButton>
      </div>
    </div>
  </div>
</template>
