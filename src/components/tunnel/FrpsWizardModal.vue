<script setup lang="ts">
import { NButton, NInput, NInputNumber, NModal, NSelect, NSwitch, NTabPane, NTabs, NTag, useMessage } from 'naive-ui'
import { computed, ref, watch } from 'vue'
import type { FrpsWizardResult, FrpTransportProtocol } from '../../../shared/contracts/frp'
import apiFrp from '@/api/modules/frp'
import { apiErrorMessage } from '@/utils/apiErrorMessage'
import { copyTextToClipboard } from '@/utils/copyToClipboard'

defineOptions({
  name: 'FrpsWizardModal',
})

const props = withDefaults(defineProps<{
  show: boolean
  defaultServerAddr?: string
  defaultBindPort?: number
  defaultProtocol?: FrpTransportProtocol
  variant?: 'desktop' | 'web'
}>(), {
  defaultServerAddr: '',
  defaultBindPort: 7000,
  defaultProtocol: 'tcp',
  variant: 'desktop',
})

const emit = defineEmits<{
  (e: 'update:show', value: boolean): void
  (e: 'apply-client', payload: {
    serverAddr: string
    serverPort: number
    authToken: string
    protocol: FrpTransportProtocol
    tlsEnable: boolean
  }): void
}>()

const message = useMessage()
const { auth: hasPermission } = useAppAuth()
const isDesktop = computed(() => props.variant === 'desktop')
const canManage = computed(() => hasPermission('tunnel:manage'))

const serverAddr = ref(props.defaultServerAddr)
const bindPort = ref<number>(props.defaultBindPort)
const protocol = ref<FrpTransportProtocol>(props.defaultProtocol)
const tlsOnly = ref(true)
const generating = ref(false)
const result = ref<FrpsWizardResult | null>(null)

const protocolOptions = [
  { label: 'TCP（兼容最稳，默认推荐）', value: 'tcp' },
  { label: 'QUIC（跨网丢包可尝试，易受 UDP QoS 影响）', value: 'quic' },
  { label: 'KCP（低延迟但流量消耗较高）', value: 'kcp' },
]

watch(() => props.show, (visible) => {
  if (visible) {
    serverAddr.value = props.defaultServerAddr || serverAddr.value
    bindPort.value = props.defaultBindPort || 7000
    protocol.value = props.defaultProtocol || 'tcp'
    if (!result.value && canManage.value) {
      void handleGenerate()
    }
  }
})

async function handleGenerate() {
  if (!canManage.value || generating.value) return
  generating.value = true
  try {
    const res = await apiFrp.generateFrpsWizard({
      serverAddr: serverAddr.value.trim() || undefined,
      bindPort: bindPort.value || 7000,
      protocol: protocol.value,
      tlsOnly: tlsOnly.value,
    })
    result.value = res.data
  }
  catch (err) {
    message.error(apiErrorMessage(err, '生成部署配置失败'))
  }
  finally {
    generating.value = false
  }
}

async function copyBlock(text: string, label: string) {
  const ok = await copyTextToClipboard(text)
  if (ok) message.success(`${label}已复制`)
  else message.error('复制失败，请手动复制')
}

function handleApplyToClient() {
  if (!result.value || !canManage.value) return
  const resolvedAddr = serverAddr.value.trim() || (result.value.serverAddr.includes('你的云服务器') ? '' : result.value.serverAddr)
  emit('apply-client', {
    serverAddr: resolvedAddr,
    serverPort: result.value.bindPort,
    authToken: result.value.generatedToken,
    protocol: result.value.protocol,
    tlsEnable: result.value.tlsOnly,
  })
  message.success('已回填到客户端表单，部署完云服务器后点击保存并开启穿透即可')
  emit('update:show', false)
}
</script>

<template>
  <NModal
    :show="show"
    preset="card"
    title="自建 BGP 服务端（frps）一键部署向导"
    style="width: 680px; max-width: 95vw;"
    @update:show="val => emit('update:show', val)"
  >
    <div class="space-y-4 text-xs">
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-12">
        <div class="space-y-1 sm:col-span-5">
          <div class="opacity-75">
            云服务器公网 IP / 域名
          </div>
          <NInput v-model:value="serverAddr" size="small" placeholder="例如 1.2.3.4 或 frp.example.com" />
        </div>
        <div class="space-y-1 sm:col-span-2">
          <div class="opacity-75">
            控制端口
          </div>
          <NInputNumber v-model:value="bindPort" size="small" :min="1" :max="65535" :show-button="false" />
        </div>
        <div class="space-y-1 sm:col-span-3">
          <div class="opacity-75">
            传输协议
          </div>
          <NSelect v-model:value="protocol" size="small" :options="protocolOptions" />
        </div>
        <div class="flex flex-col justify-between space-y-1 sm:col-span-2">
          <div class="opacity-75">
            强制 TLS
          </div>
          <div class="flex h-[28px] items-center">
            <NSwitch v-model:value="tlsOnly" size="small" />
          </div>
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="opacity-65">
          每次生成高强度随机 auth.token，并按已勾选游戏端口自动收窄 allowPorts。
        </span>
        <NButton v-if="canManage" size="small" secondary :loading="generating" @click="handleGenerate">
          重新生成密钥与脚本
        </NButton>
      </div>

      <template v-if="result">
        <div
          class="space-y-2 rounded-xl border p-3"
          :class="isDesktop ? 'border-[#2E2720] bg-[#161311]' : 'border-border bg-muted/20'"
        >
          <div class="flex items-center justify-between">
            <span class="font-semibold">云厂商安全组需放行端口清单</span>
            <NTag size="tiny" :bordered="false" type="warning">
              共 {{ result.firewallPorts.length }} 条
            </NTag>
          </div>
          <div class="flex flex-wrap gap-1.5">
            <NTag
              v-for="item in result.firewallPorts"
              :key="`${item.protocol}:${item.port}`"
              size="small"
              :bordered="false"
            >
              {{ item.protocol.toUpperCase() }} {{ item.port }} · {{ item.purpose }}
            </NTag>
          </div>
        </div>

        <NTabs type="line" size="small">
          <NTabPane name="docker" tab="Docker 一键启动">
            <div class="space-y-2">
              <pre
                class="m-0 max-h-60 overflow-auto rounded-lg border p-3 font-mono text-[11px] leading-relaxed"
                :class="isDesktop ? 'border-[#2E2720] bg-[#12100E] text-[#E6DDD4]' : 'border-border bg-muted/30'"
              >{{ result.dockerCommand }}</pre>
              <div class="flex justify-end">
                <NButton size="tiny" secondary @click="copyBlock(result.dockerCommand, 'Docker 启动命令')">
                  复制命令
                </NButton>
              </div>
            </div>
          </NTabPane>

          <NTabPane name="binary" tab="Linux 二进制 + systemd">
            <div class="space-y-2">
              <pre
                class="m-0 max-h-60 overflow-auto rounded-lg border p-3 font-mono text-[11px] leading-relaxed"
                :class="isDesktop ? 'border-[#2E2720] bg-[#12100E] text-[#E6DDD4]' : 'border-border bg-muted/30'"
              >{{ result.binaryScript }}</pre>
              <div class="flex justify-end">
                <NButton size="tiny" secondary @click="copyBlock(result.binaryScript, 'Linux 部署脚本')">
                  复制脚本
                </NButton>
              </div>
            </div>
          </NTabPane>

          <NTabPane name="toml" tab="frps.toml">
            <div class="space-y-2">
              <pre
                class="m-0 max-h-60 overflow-auto rounded-lg border p-3 font-mono text-[11px] leading-relaxed"
                :class="isDesktop ? 'border-[#2E2720] bg-[#12100E] text-[#E6DDD4]' : 'border-border bg-muted/30'"
              >{{ result.frpsToml }}</pre>
              <div class="flex justify-end">
                <NButton size="tiny" secondary @click="copyBlock(result.frpsToml, 'frps.toml')">
                  复制配置
                </NButton>
              </div>
            </div>
          </NTabPane>
        </NTabs>

        <div class="flex items-center justify-end gap-2 border-t pt-3" :class="isDesktop ? 'border-[#2B241D]' : 'border-border'">
          <NButton size="small" quaternary @click="emit('update:show', false)">
            关闭
          </NButton>
          <NButton v-if="canManage" size="small" type="primary" @click="handleApplyToClient">
            一键回填到客户端配置
          </NButton>
        </div>
      </template>
    </div>
  </NModal>
</template>
