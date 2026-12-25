<script setup lang="ts">
import { NButton, NCollapse, NCollapseItem, NModal, NPopconfirm, NTag } from 'naive-ui'
import { computed, ref, watch } from 'vue'
import type { TunnelSharePayload } from '../../../shared/contracts/tunnel'
import { copyTextToClipboard } from '@/utils/copyToClipboard'

defineOptions({
  name: 'TunnelShareModal',
})

const props = withDefaults(defineProps<{
  show: boolean
  payload: TunnelSharePayload | null
  loading?: boolean
  canManage?: boolean
  variant?: 'desktop' | 'web'
}>(), {
  loading: false,
  canManage: false,
  variant: 'desktop',
})

const emit = defineEmits<{
  (e: 'update:show', value: boolean): void
  (e: 'rotate'): void
}>()

const isDesktop = computed(() => props.variant === 'desktop')
const secretRevealed = ref(false)
const copiedKey = ref<'' | 'code' | 'invite' | 'secret'>('')

watch(() => props.show, (visible) => {
  if (!visible) {
    secretRevealed.value = false
    copiedKey.value = ''
  }
})

const displayTitle = computed(() => props.payload?.isCustomNodes ? '邀请码' : '房间码')

async function copyWithFeedback(text: string | null | undefined, label: string, key: 'code' | 'invite' | 'secret') {
  if (!text) return
  const ok = await copyTextToClipboard(text)
  if (!ok) {
    faToast.error(`复制${label}失败，请手动选中复制`)
    return
  }
  copiedKey.value = key
  faToast.success(`${label}已复制`)
  setTimeout(() => {
    if (copiedKey.value === key) copiedKey.value = ''
  }, 1800)
}
</script>

<template>
  <NModal
    :show="show"
    preset="card"
    title="邀请好友"
    style="width: 460px; max-width: 94vw;"
    @update:show="val => emit('update:show', val)"
  >
    <div v-if="loading && !payload" class="py-10 text-center text-xs text-muted-foreground">
      正在生成联机分享信息…
    </div>
    <div v-else-if="payload" class="space-y-4">
      <div v-if="payload.roomName" class="text-xs" :class="isDesktop ? 'text-[#B5A99D]' : 'text-muted-foreground'">
        {{ payload.roomName }} 已就绪
      </div>

      <!-- 房间码展台 -->
      <div
        role="button"
        tabindex="0"
        class="room-code-stage group relative cursor-pointer overflow-hidden rounded-xl p-5 transition-transform active:scale-[0.99]"
        @click="copyWithFeedback(payload.formattedCode, displayTitle, 'code')"
        @keydown.enter.prevent="copyWithFeedback(payload.formattedCode, displayTitle, 'code')"
      >
        <div class="mb-3 flex items-center justify-between gap-2">
          <div class="flex items-center gap-1.5 text-xs font-medium text-[#D6CBC0]">
            <span class="h-2 w-2 rounded-full bg-[#55C77A]" />
            <span>{{ displayTitle }}</span>
            <NTag v-if="payload.isCustomNodes" size="tiny" :bordered="false" type="warning">
              自建节点
            </NTag>
          </div>
          <span class="inline-flex items-center gap-1 rounded-full border border-white/15 bg-black/25 px-2.5 py-0.5 text-[11px] text-[#E5DCD2]">
            <FaIcon :name="copiedKey === 'code' ? 'i-lucide:check' : 'i-lucide:copy'" class="size-3" />
            {{ copiedKey === 'code' ? '已复制' : '点此复制' }}
          </span>
        </div>

        <div
          class="select-all text-center font-mono font-bold tracking-[0.12em] text-[#FAF4EE]"
          :class="payload.isCustomNodes ? 'break-all text-sm leading-relaxed' : 'text-[28px] leading-tight'"
        >
          {{ payload.formattedCode }}
        </div>
      </div>

      <p class="m-0 text-xs leading-relaxed" :class="isDesktop ? 'text-[#9E9388]' : 'text-muted-foreground'">
        好友打开 BubbleSharkPanel 桌面端「加入朋友」，粘贴{{ displayTitle }}或整段邀请文字即可加入。
      </p>

      <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
        <NPopconfirm v-if="canManage" @positive-click="emit('rotate')">
          <template #trigger>
            <NButton size="small" quaternary>
              <template #icon><FaIcon name="i-lucide:refresh-cw" class="size-3.5" /></template>
              刷新房间码
            </NButton>
          </template>
          刷新后旧房间码立即失效，已连接好友需使用新码重新加入。确定刷新？
        </NPopconfirm>
        <div v-else />

        <div class="flex items-center gap-2">
          <NButton
            size="small"
            secondary
            @click="copyWithFeedback(payload.beginnerInviteText, '新手邀请', 'invite')"
          >
            {{ copiedKey === 'invite' ? '已复制邀请' : '复制新手邀请' }}
          </NButton>
          <NButton
            size="small"
            type="primary"
            @click="copyWithFeedback(payload.formattedCode, displayTitle, 'code')"
          >
            复制{{ displayTitle }}
          </NButton>
        </div>
      </div>

      <NCollapse class="pt-1">
        <NCollapseItem title="EasyTier 官方 GUI 原生参数" name="native">
          <div class="space-y-2 rounded-lg border p-3 text-xs" :class="isDesktop ? 'border-[#2E2720] bg-[#161311]' : 'border-border bg-muted/40'">
            <div class="flex items-center justify-between gap-2">
              <span class="shrink-0 opacity-70">网络名</span>
              <code class="truncate font-mono">{{ payload.nativeEasyTier.networkName }}</code>
            </div>
            <div class="flex items-center justify-between gap-2">
              <span class="shrink-0 opacity-70">密钥</span>
              <div class="flex min-w-0 items-center gap-1.5">
                <code class="truncate font-mono">
                  {{ secretRevealed ? payload.nativeEasyTier.networkSecret : '••••••••••••••••' }}
                </code>
                <NButton size="tiny" quaternary @click="secretRevealed = !secretRevealed">
                  {{ secretRevealed ? '隐藏' : '显示' }}
                </NButton>
                <NButton size="tiny" quaternary @click="copyWithFeedback(payload.nativeEasyTier.networkSecret, '网络密钥', 'secret')">
                  复制
                </NButton>
              </div>
            </div>
            <div class="flex items-start justify-between gap-2">
              <span class="shrink-0 opacity-70">节点</span>
              <code class="break-all text-right font-mono">{{ payload.nativeEasyTier.peers.join(' , ') }}</code>
            </div>
            <div v-if="payload.nativeEasyTier.connectIp" class="flex items-center justify-between gap-2">
              <span class="shrink-0 opacity-70">虚拟地址</span>
              <code class="font-mono">
                {{ payload.nativeEasyTier.connectIp }}{{ payload.nativeEasyTier.port ? `:${payload.nativeEasyTier.port}` : '' }}
              </code>
            </div>
          </div>
        </NCollapseItem>
      </NCollapse>
    </div>
  </NModal>
</template>

<style scoped>
.room-code-stage {
  background:
    repeating-linear-gradient(
      -15deg,
      rgba(255, 255, 255, 0.028) 0px,
      rgba(255, 255, 255, 0.028) 1px,
      transparent 1px,
      transparent 22px
    ),
    radial-gradient(circle at 82% 20%, rgba(232, 146, 58, 0.2), transparent 55%),
    linear-gradient(135deg, #211c17 0%, #191512 100%);
  border: 1px solid rgba(232, 146, 58, 0.45);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06);
}
</style>
