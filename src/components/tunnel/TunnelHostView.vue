<script setup lang="ts">
import { NButton, NCollapse, NCollapseItem, NInput, NInputNumber, NSwitch, NTag, useMessage } from 'naive-ui'
import { computed, ref, watch } from 'vue'
import type { TunnelCheckItem, TunnelConfigPayload, TunnelStatusSnapshot } from '../../../shared/contracts/tunnel'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import { getDesktopBridge } from '@/utils/desktop-bridge'

defineOptions({
  name: 'TunnelHostView',
})

const props = withDefaults(defineProps<{
  snapshot: TunnelStatusSnapshot
  busy?: boolean
  variant?: 'desktop' | 'web'
  installPaths?: string[]
}>(), {
  busy: false,
  variant: 'desktop',
  installPaths: () => [],
})

const emit = defineEmits<{
  (e: 'start', config?: Partial<TunnelConfigPayload>): void
  (e: 'stop'): void
  (e: 'open-share'): void
  (e: 'open-asset'): void
  (e: 'save-config', config: Partial<TunnelConfigPayload>): void
  (e: 'open-ai'): void
}>()

const message = useMessage()
const { auth: hasPermission } = useAppAuth()
const isDesktop = computed(() => props.variant === 'desktop')
const canManage = computed(() => hasPermission('tunnel:manage'))
const bridge = getDesktopBridge()

const latencyFirst = ref(props.snapshot.config.latencyFirst)
const disableP2p = ref(props.snapshot.config.disableP2p)
const preferredMode = ref<'tun' | 'no-tun'>(props.snapshot.config.preferredMode)
const customPeersText = ref(props.snapshot.config.customPeers.join('\n'))
const customSubnetOctet = ref<number | null>(props.snapshot.config.customSubnetOctet)
const firewallBusy = ref(false)

watch(() => props.snapshot.config, (cfg) => {
  latencyFirst.value = cfg.latencyFirst
  disableP2p.value = cfg.disableP2p
  preferredMode.value = cfg.preferredMode
  customPeersText.value = cfg.customPeers.join('\n')
  customSubnetOctet.value = cfg.customSubnetOctet
}, { deep: true })

const lightDotClass = (light: TunnelCheckItem['light']): string => {
  if (light === 'green') return 'bg-[#55C77A]'
  if (light === 'yellow') return 'bg-[#E8923A]'
  if (light === 'red') return 'bg-[#EF6B6B]'
  return 'bg-[#6D645B]'
}

function buildConfigPayload(): Partial<TunnelConfigPayload> {
  const customPeers = customPeersText.value
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  return {
    latencyFirst: latencyFirst.value,
    disableP2p: disableP2p.value,
    preferredMode: preferredMode.value,
    customPeers,
    customSubnetOctet: customSubnetOctet.value,
  }
}

function handleToggleLatencyFirst(val: boolean) {
  latencyFirst.value = val
  if (canManage.value) {
    emit('save-config', { latencyFirst: val })
  }
}

function handleSaveAdvanced() {
  emit('save-config', buildConfigPayload())
}

async function handleCheckAction(item: TunnelCheckItem) {
  const action = item.action
  if (!action) return
  if (action.kind === 'copy-command' && action.payload) {
    const ok = await copyTextToClipboard(action.payload)
    if (ok) message.success('命令已复制')
    else message.error('复制失败，请手动复制')
    return
  }
  if (action.kind === 'open-firewall-uac') {
    if (!bridge?.configureGenericFirewallWithUac) {
      message.warning('当前环境不支持桌面一键放行')
      return
    }
    firewallBusy.value = true
    try {
      const programs = (props.installPaths ?? []).filter(Boolean)
      const res = await bridge.configureGenericFirewallWithUac({
        programs,
      })
      if (res.ok) {
        message.success('Windows 防火墙规则已放行')
      }
      else {
        message.warning(res.error || '未能放行防火墙规则')
      }
    }
    finally {
      firewallBusy.value = false
    }
    return
  }
  if (action.kind === 'open-ai-diagnose') {
    emit('open-ai')
  }
}
</script>

<template>
  <div class="space-y-4">
    <!-- 顶层单行控制条 -->
    <div
      class="flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3"
      :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
    >
      <div class="flex flex-wrap items-center gap-3">
        <NButton
          v-if="canManage && snapshot.running && snapshot.role === 'host'"
          size="small"
          type="warning"
          secondary
          :loading="busy"
          @click="emit('stop')"
        >
          停止联机
        </NButton>
        <NButton
          v-else-if="canManage"
          size="small"
          type="primary"
          :loading="busy"
          @click="emit('start', buildConfigPayload())"
        >
          开启联机
        </NButton>

        <button
          v-if="snapshot.roomCodePreview"
          type="button"
          class="inline-flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1 font-mono text-xs transition-colors"
          :class="isDesktop ? 'border-[#3A3128] bg-[#141210] text-[#F5B36B] hover:border-[#E8923A]/60' : 'border-border bg-muted/40 hover:border-primary'"
          title="点击查看分享信息"
          @click="emit('open-share')"
        >
          <span class="h-1.5 w-1.5 rounded-full" :class="snapshot.running ? 'bg-[#55C77A]' : 'bg-[#6D645B]'" />
          {{ snapshot.roomCodePreview }}
        </button>

        <div class="flex items-center gap-2 text-xs" :class="isDesktop ? 'text-[#B5A99D]' : 'text-muted-foreground'">
          <span>延迟优先</span>
          <NSwitch
            :value="latencyFirst"
            size="small"
            :disabled="!canManage || busy"
            @update:value="handleToggleLatencyFirst"
          />
        </div>
      </div>

      <div class="flex items-center gap-2">
        <NButton
          v-if="!snapshot.asset.ready"
          size="small"
          secondary
          @click="emit('open-asset')"
        >
          准备引擎
        </NButton>
        <NButton
          size="small"
          type="primary"
          :disabled="!snapshot.running"
          @click="emit('open-share')"
        >
          <template #icon><FaIcon name="i-lucide:share-2" class="size-3.5" /></template>
          邀请好友
        </NButton>
      </div>
    </div>

    <!-- 5:7 双栏：左 4 项连接体检 + 右好友链路表 -->
    <div class="grid grid-cols-1 gap-4 lg:grid-cols-12">
      <section
        class="space-y-2.5 rounded-xl border p-4 lg:col-span-5"
        :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
      >
        <div class="flex items-center justify-between">
          <h3 class="m-0 text-xs font-semibold tracking-wide" :class="isDesktop ? 'text-[#D6CBC0]' : 'text-foreground'">
            连接体检
          </h3>
          <NTag size="tiny" :bordered="false">
            {{ snapshot.mode === 'tun' ? 'TUN' : '无 TUN' }}
          </NTag>
        </div>

        <div class="space-y-2">
          <div
            v-for="item in snapshot.checks"
            :key="item.id"
            class="flex items-start justify-between gap-2 rounded-lg border px-3 py-2.5"
            :class="isDesktop ? 'border-[#29231D] bg-[#141210]' : 'border-border/70 bg-muted/20'"
          >
            <div class="min-w-0 space-y-0.5">
              <div class="flex items-center gap-2 text-xs font-medium">
                <span class="h-2 w-2 shrink-0 rounded-full" :class="lightDotClass(item.light)" />
                <span>{{ item.label }}</span>
              </div>
              <div class="pl-4 text-[11px] opacity-75">
                {{ item.summary }}
              </div>
              <div v-if="item.suggestion" class="pl-4 text-[11px] leading-snug opacity-55">
                {{ item.suggestion }}
              </div>
            </div>
            <NButton
              v-if="item.action && (item.action.kind !== 'open-firewall-uac' || canManage)"
              size="tiny"
              secondary
              :loading="item.action.kind === 'open-firewall-uac' && firewallBusy"
              class="shrink-0"
              @click="handleCheckAction(item)"
            >
              {{ item.action.label || '处理' }}
            </NButton>
          </div>
        </div>
      </section>

      <section
        class="flex flex-col rounded-xl border p-4 lg:col-span-7"
        :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'"
      >
        <div class="mb-3 flex items-center justify-between">
          <h3 class="m-0 text-xs font-semibold tracking-wide" :class="isDesktop ? 'text-[#D6CBC0]' : 'text-foreground'">
            在线好友链路 ({{ snapshot.peers.length }})
          </h3>
          <span v-if="snapshot.virtualIp" class="font-mono text-[11px] opacity-65">
            本机 {{ snapshot.virtualIp }}
          </span>
        </div>

        <div v-if="snapshot.peers.length === 0" class="flex flex-1 flex-col items-center justify-center rounded-lg border border-dashed py-10 text-center text-xs opacity-60" :class="isDesktop ? 'border-[#2E2720]' : 'border-border'">
          <FaIcon name="i-lucide:users" class="mb-2 size-5 opacity-70" />
          <div>{{ snapshot.running ? '等待好友通过房间码加入' : '开启联机后在此查看好友直连与延迟' }}</div>
        </div>

        <div v-else class="overflow-x-auto">
          <table class="w-full border-collapse text-xs">
            <thead>
              <tr class="border-b text-left opacity-60" :class="isDesktop ? 'border-[#29231D]' : 'border-border'">
                <th class="pb-2 font-medium">好友 / 虚拟 IP</th>
                <th class="pb-2 font-medium">链路</th>
                <th class="pb-2 text-right font-medium">延迟</th>
                <th class="pb-2 text-right font-medium">丢包</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="peer in snapshot.peers"
                :key="peer.peerId || peer.virtualIp"
                class="border-b last:border-b-0"
                :class="isDesktop ? 'border-[#231E1A]' : 'border-border/50'"
              >
                <td class="py-2.5 pr-2">
                  <div class="font-mono font-medium">
                    {{ peer.virtualIp || '-' }}
                  </div>
                  <div class="max-w-[180px] truncate text-[11px] opacity-55">
                    {{ peer.hostname || '好友节点' }}
                  </div>
                </td>
                <td class="py-2.5 pr-2">
                  <NTag
                    size="tiny"
                    :bordered="false"
                    :type="peer.routeKind === 'p2p' ? 'success' : (peer.routeKind === 'relay' ? 'warning' : 'default')"
                  >
                    {{ peer.routeKind === 'p2p' ? 'P2P 直连' : (peer.routeKind === 'relay' ? '中继转发' : '探测中') }}
                  </NTag>
                </td>
                <td class="py-2.5 text-right font-mono">
                  {{ peer.latencyMs !== null ? `${peer.latencyMs.toFixed(1)} ms` : '-' }}
                </td>
                <td class="py-2.5 text-right font-mono">
                  {{ peer.packetLossPct !== null ? `${peer.packetLossPct.toFixed(1)}%` : '-' }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div
          v-if="snapshot.diagnosisHint"
          class="mt-auto flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-[11px]"
          :class="isDesktop ? 'border-[#29231D] text-[#A99E93]' : 'border-border/70 text-muted-foreground'"
        >
          <span>{{ snapshot.diagnosisHint.message }}</span>
          <NButton
            v-if="snapshot.diagnosisHint.level === 'check_compute_or_mod'"
            size="tiny"
            quaternary
            type="primary"
            @click="emit('open-ai')"
          >
            AI 日志诊断
          </NButton>
        </div>
      </section>
    </div>

    <!-- 默认折叠的高级设置 -->
    <div class="rounded-xl border px-4 py-3" :class="isDesktop ? 'border-[#2E2720] bg-[#181512]' : 'border-border bg-card'">
      <NCollapse>
        <NCollapseItem title="高级网络设置（自建 BGP 中继 / TUN 模式 / 自定义网段）" name="advanced">
          <div class="space-y-4 pt-2 text-xs">
            <div class="space-y-1.5">
              <div class="font-medium">
                自定义发现 / 中继节点（一行一个，留空使用公共发现节点）
              </div>
              <NInput
                v-model:value="customPeersText"
                type="textarea"
                :autosize="{ minRows: 2, maxRows: 5 }"
                :disabled="!canManage"
                placeholder="tcp://你的BGP节点域名:11010"
              />
              <div class="text-[11px] opacity-55">
                公共发现节点仅作打洞与应急中继，晚高峰可能丢包；填入自建节点后自动切换为 BSP1- 紧凑邀请码。
              </div>
            </div>

            <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div class="flex items-center justify-between rounded-lg border px-3 py-2" :class="isDesktop ? 'border-[#29231D] bg-[#141210]' : 'border-border'">
                <span>强制中继（--disable-p2p）</span>
                <NSwitch v-model:value="disableP2p" size="small" :disabled="!canManage" />
              </div>

              <div class="flex items-center justify-between rounded-lg border px-3 py-2" :class="isDesktop ? 'border-[#29231D] bg-[#141210]' : 'border-border'">
                <span>TUN 虚拟网卡</span>
                <NSwitch
                  :value="preferredMode === 'tun'"
                  size="small"
                  :disabled="!canManage"
                  @update:value="val => { preferredMode = val ? 'tun' : 'no-tun' }"
                />
              </div>

              <div class="flex items-center justify-between gap-2 rounded-lg border px-3 py-2" :class="isDesktop ? 'border-[#29231D] bg-[#141210]' : 'border-border'">
                <span class="shrink-0">网段 10.144.X.1</span>
                <NInputNumber
                  v-model:value="customSubnetOctet"
                  size="tiny"
                  :min="1"
                  :max="253"
                  clearable
                  :disabled="!canManage"
                  placeholder="自动"
                  style="width: 84px;"
                />
              </div>
            </div>

            <div class="flex flex-wrap items-center justify-between gap-2">
              <NButton size="small" secondary @click="emit('open-asset')">
                引擎下载 / 离线导入
              </NButton>
              <NButton
                v-if="canManage"
                size="small"
                type="primary"
                :loading="busy"
                @click="handleSaveAdvanced"
              >
                保存并应用
              </NButton>
            </div>
          </div>
        </NCollapseItem>
      </NCollapse>
    </div>
  </div>
</template>
