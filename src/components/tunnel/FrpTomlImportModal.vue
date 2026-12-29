<script setup lang="ts">
import { NButton, NInput, NModal, NTag, useMessage } from 'naive-ui'
import { computed, ref, watch } from 'vue'
import type { FrpTomlParseResult } from '../../../shared/contracts/frp'
import apiFrp from '@/api/modules/frp'
import { apiErrorMessage } from '@/utils/apiErrorMessage'

defineOptions({
  name: 'FrpTomlImportModal',
})

const props = withDefaults(defineProps<{
  show: boolean
  variant?: 'desktop' | 'web'
}>(), {
  variant: 'desktop',
})

const emit = defineEmits<{
  (e: 'update:show', value: boolean): void
  (e: 'apply', extracted: FrpTomlParseResult['extracted']): void
}>()

const message = useMessage()
const { auth: hasPermission } = useAppAuth()
const isDesktop = computed(() => props.variant === 'desktop')
const canManage = computed(() => hasPermission('tunnel:manage'))

const rawToml = ref('')
const parsing = ref(false)
const parseResult = ref<FrpTomlParseResult | null>(null)

watch(() => props.show, (visible) => {
  if (!visible) {
    parseResult.value = null
  }
})

async function handleParse() {
  if (!canManage.value || !rawToml.value.trim() || parsing.value) return
  parsing.value = true
  try {
    const res = await apiFrp.parseFrpToml(rawToml.value)
    parseResult.value = res.data
  }
  catch (err) {
    message.error(apiErrorMessage(err, '解析 frpc.toml 失败'))
  }
  finally {
    parsing.value = false
  }
}

function handleApply() {
  if (!parseResult.value || !canManage.value) return
  emit('apply', parseResult.value.extracted)
  rawToml.value = ''
  parseResult.value = null
  emit('update:show', false)
  message.success('已按白名单回填安全字段，请核对后保存')
}
</script>

<template>
  <NModal
    :show="show"
    preset="card"
    title="从标准 frpc.toml 白名单提取连接参数"
    style="width: 560px; max-width: 94vw;"
    @update:show="val => emit('update:show', val)"
  >
    <div class="space-y-4 text-xs">
      <p class="m-0 leading-relaxed opacity-70">
        原文绝不落盘执行：仅提取 serverAddr、serverPort、auth.token、协议、TLS、user、metadatas 等安全白名单字段，确认后由宿主重新渲染受控配置。
      </p>

      <NInput
        v-model:value="rawToml"
        type="textarea"
        :autosize="{ minRows: 5, maxRows: 10 }"
        placeholder="serverAddr = &quot;frp.example.com&quot;&#10;serverPort = 7000&#10;[auth]&#10;token = &quot;your-token&quot;"
      />

      <div class="flex justify-end">
        <NButton
          v-if="canManage"
          size="small"
          type="primary"
          secondary
          :loading="parsing"
          :disabled="!rawToml.trim()"
          @click="handleParse"
        >
          解析并预览提取字段
        </NButton>
      </div>

      <div
        v-if="parseResult"
        class="space-y-3 rounded-xl border p-3"
        :class="isDesktop ? 'border-[#2E2720] bg-[#161311]' : 'border-border bg-muted/20'"
      >
        <div class="space-y-1.5">
          <div class="font-semibold">
            将提取的安全字段
          </div>
          <div class="flex flex-wrap gap-1.5">
            <NTag v-if="parseResult.extracted.serverAddr" size="small" type="success" :bordered="false">
              serverAddr: {{ parseResult.extracted.serverAddr }}
            </NTag>
            <NTag v-if="parseResult.extracted.serverPort" size="small" type="success" :bordered="false">
              serverPort: {{ parseResult.extracted.serverPort }}
            </NTag>
            <NTag v-if="parseResult.extracted.authToken !== undefined" size="small" type="success" :bordered="false">
              auth.token: 已提取（脱敏）
            </NTag>
            <NTag v-if="parseResult.extracted.protocol" size="small" type="success" :bordered="false">
              protocol: {{ parseResult.extracted.protocol }}
            </NTag>
            <NTag v-if="parseResult.extracted.tlsEnable !== undefined" size="small" type="success" :bordered="false">
              tls: {{ parseResult.extracted.tlsEnable ? '开启' : '关闭' }}
            </NTag>
            <NTag v-if="parseResult.extracted.user" size="small" type="success" :bordered="false">
              user: {{ parseResult.extracted.user }}
            </NTag>
            <NTag v-if="parseResult.extracted.proxyHints.length > 0" size="small" type="info" :bordered="false">
              端口参考: {{ parseResult.extracted.proxyHints.length }} 条
            </NTag>
          </div>
        </div>

        <div v-if="parseResult.ignoredKeys.length > 0" class="space-y-1">
          <div class="font-medium opacity-75">
            已安全忽略的字段 / 块
          </div>
          <div class="flex flex-wrap gap-1">
            <NTag v-for="key in parseResult.ignoredKeys" :key="key" size="tiny" :bordered="false">
              {{ key }}
            </NTag>
          </div>
        </div>

        <ul v-if="parseResult.warnings.length > 0" class="m-0 list-disc space-y-0.5 pl-4 text-amber-500">
          <li v-for="warn in parseResult.warnings" :key="warn">
            {{ warn }}
          </li>
        </ul>

        <div class="flex justify-end gap-2 pt-1">
          <NButton size="small" quaternary @click="emit('update:show', false)">
            取消
          </NButton>
          <NButton v-if="canManage" size="small" type="primary" @click="handleApply">
            确认回填表单
          </NButton>
        </div>
      </div>
    </div>
  </NModal>
</template>
