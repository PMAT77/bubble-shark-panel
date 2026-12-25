<script setup lang="ts">
import type { InstanceConnectInfo } from '@/api/modules/instance'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import { NButton, NCard, NDescriptions, NDescriptionsItem, NSpin, NTooltip } from 'naive-ui'

defineOptions({
  name: 'ConsoleConnectCard',
})

type ConnectCopyMode = 'public' | 'local' | 'lan' | 'tunnel'

const props = defineProps<{
  connectInfo: InstanceConnectInfo | null
  loading: boolean
  tunnelCommand?: string | null
  tunnelVirtualIp?: string | null
}>()

const connectDisplayMode = ref<ConnectCopyMode>('public')
// 只在首次拿到 connectInfo 时套用面板推荐档位，避免轮询覆盖用户的手动切换
let connectModeApplied = false

const availableConnectModes = computed<ConnectCopyMode[]>(() =>
  props.tunnelCommand?.trim()
    ? ['public', 'local', 'lan', 'tunnel']
    : ['public', 'local', 'lan'],
)

watch(() => props.connectInfo, (info) => {
  if (!info) {
    connectModeApplied = false
    return
  }
  if (!connectModeApplied) {
    connectModeApplied = true
    connectDisplayMode.value = info.preferredMode
  }
}, { immediate: true })

const connectDisplayBlock = computed(() => {
  const info = props.connectInfo
  if (!info) {
    return null
  }
  if (connectDisplayMode.value === 'local') {
    return {
      title: '本机进服',
      command: info.localCommand,
      hint: '游戏和面板在同一台电脑上时用这一档。',
    }
  }
  if (connectDisplayMode.value === 'lan') {
    return {
      title: '局域网进服',
      command: info.lanCommand ?? '',
      hint: info.lanCommand
        ? '同一 WiFi 或内网的其他电脑用这一档。'
        : '没能自动识别内网地址，请在服务器上查看本机 IP 后手动填写。',
    }
  }
  if (connectDisplayMode.value === 'tunnel') {
    return {
      title: '异地组网',
      command: props.tunnelCommand ?? '',
      hint: props.tunnelVirtualIp
        ? `EasyTier 虚拟内网（${props.tunnelVirtualIp}），好友加入同一房间码后使用。`
        : 'EasyTier 异地组网运行中，好友加入同一房间码后使用。',
    }
  }
  return {
    title: '公网 / 对外',
    command: info.command,
    hint: '云服务器，或已做端口映射的独立主机用这一档。',
  }
})

const canCopyConnectDisplay = computed(() => {
  const block = connectDisplayBlock.value
  return Boolean(block?.command?.trim())
})

const connectModeToggleTitle = computed(() => {
  const modes = availableConnectModes.value
  const idx = modes.indexOf(connectDisplayMode.value)
  const next = modes[(idx + 1) % modes.length]
  const nextLabel = next === 'local' ? '本机' : next === 'lan' ? '局域网' : next === 'tunnel' ? '异地组网' : '公网'
  return `切换为${nextLabel}直连命令`
})

const udpPortsLabel = computed(() => {
  const ports = props.connectInfo?.udpPorts
  if (!ports?.length) {
    return ''
  }
  return ports.join('、')
})

function cycleConnectDisplayMode() {
  const modes = availableConnectModes.value
  const idx = modes.indexOf(connectDisplayMode.value)
  connectDisplayMode.value = modes[(idx + 1) % modes.length]!
}

async function copyConnectCommand(mode: ConnectCopyMode) {
  const info = props.connectInfo
  if (!info && mode !== 'tunnel') {
    faToast.warning('暂无直连命令')
    return
  }
  const command = mode === 'tunnel'
    ? props.tunnelCommand
    : mode === 'local'
      ? info?.localCommand
      : mode === 'lan'
        ? info?.lanCommand
        : info?.command
  if (!command?.trim()) {
    faToast.warning('暂无直连命令')
    return
  }
  const ok = await copyTextToClipboard(command)
  if (!ok) {
    faToast.error('复制失败，请手动选中命令文本复制')
    return
  }
  const label = mode === 'tunnel' ? '异地组网直连' : mode === 'local' ? '本机直连' : mode === 'lan' ? '局域网直连' : '公网直连'
  faToast.success(`${label}命令已复制`)
}
</script>

<template>
  <NCard title="连接与加入" size="small">
    <NSpin v-if="loading && !connectInfo" class="block mx-auto my-6" />
    <template v-else-if="connectInfo">
      <NDescriptions :column="1" label-placement="left" size="small" class="mb-3">
        <NDescriptionsItem label="房间名">
          <span class="dst-emoji-text">{{ connectInfo.roomName }}</span>
        </NDescriptionsItem>
        <NDescriptionsItem label="联网模式">
          {{ connectInfo.networkModeLabel }}
        </NDescriptionsItem>
        <NDescriptionsItem label="连接地址">
          {{ connectInfo.host }}:{{ connectInfo.port }}
          <span class="text-muted-foreground ml-1">（{{ connectInfo.hostSourceLabel }}）</span>
        </NDescriptionsItem>
      </NDescriptions>
      <p class="text-sm text-muted-foreground mb-3 leading-relaxed">
        在游戏内按 ~ 打开控制台，粘贴下方连接命令。
      </p>

      <template v-if="connectDisplayBlock">
        <p class="text-xs text-muted-foreground mb-1">
          {{ connectDisplayBlock.title }}
        </p>
        <div class="flex gap-2 items-stretch mb-1">
          <div
            class="min-w-0 flex-1 font-mono text-xs p-3 rounded-md bg-zinc-950 text-zinc-100 break-all min-h-10"
            :class="{ 'text-zinc-500': !connectDisplayBlock.command }"
          >
            {{ connectDisplayBlock.command || '暂无可用命令' }}
          </div>
          <div class="flex shrink-0 items-center gap-1 self-center">
            <NTooltip>
              <template #trigger>
                <NButton
                  quaternary
                  circle
                  size="small"
                  aria-label="复制当前直连命令"
                  :disabled="!canCopyConnectDisplay"
                  @click="copyConnectCommand(connectDisplayMode)"
                >
                  <FaIcon name="i-lucide:copy" class="size-4" />
                </NButton>
              </template>
              复制当前直连命令
            </NTooltip>
            <NTooltip>
              <template #trigger>
                <NButton
                  quaternary
                  circle
                  size="small"
                  :aria-label="connectModeToggleTitle"
                  @click="cycleConnectDisplayMode"
                >
                  <FaIcon name="i-ri:arrow-left-right-line" class="size-4" />
                </NButton>
              </template>
              {{ connectModeToggleTitle }}
            </NTooltip>
          </div>
        </div>
        <p class="text-xs text-muted-foreground/80 mb-3 leading-relaxed">
          {{ connectDisplayBlock.hint }}
        </p>
      </template>

      <p v-if="udpPortsLabel" class="text-xs text-muted-foreground mb-2">
        直连进服需放行 UDP 端口：{{ udpPortsLabel }}。从游戏列表进入不需要。
      </p>
      <ul
        v-if="connectInfo.hints.length > 0"
        class="text-xs text-muted-foreground list-disc pl-4 mb-3 space-y-1"
      >
        <li v-for="(hint, index) in connectInfo.hints" :key="index">
          {{ hint }}
        </li>
      </ul>
    </template>
    <p v-else class="text-sm text-muted-foreground">
      无法加载连接信息。
    </p>
  </NCard>
</template>
