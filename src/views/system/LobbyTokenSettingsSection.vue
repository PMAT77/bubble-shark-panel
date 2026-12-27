<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { NButton, NInput, NSpace, NTag, useMessage } from 'naive-ui'
import apiLobby, { type LobbyTokenStatusDto } from '@/api/modules/lobby'
import { apiErrorMessage } from '@/utils/apiErrorMessage'

defineOptions({
  name: 'LobbyTokenSettingsSection',
})

const message = useMessage()
const { auth: hasPermission } = useAppAuth()

const loading = ref(false)
const saving = ref(false)
const status = ref<LobbyTokenStatusDto | null>(null)
const tokenInput = ref('')

const statusSummary = computed(() => {
  if (!status.value) return '读取中…'
  if (status.value.source === 'system') {
    return `已配置系统专用令牌（${status.value.maskedToken ?? 'pds-****'}）`
  }
  if (status.value.source === 'instance') {
    return `未配专用令牌，当前自动复用实例「${status.value.fallbackInstanceName ?? '已有实例'}」的令牌（${status.value.maskedToken ?? 'pds-****'}）`
  }
  return '尚未配置；列表检索仍免费可用，但查看在线玩家名单与完整 Mod 列表需要任意有效 Klei 令牌。'
})

async function loadStatus() {
  if (!hasPermission('settings:read') && !hasPermission('lobby:read')) return
  loading.value = true
  try {
    const { data } = await apiLobby.getLobbyTokenStatus()
    status.value = data
  }
  catch {
    // 忽略加载失败
  }
  finally {
    loading.value = false
  }
}

async function handleSave() {
  if (!tokenInput.value.trim() || saving.value) return
  saving.value = true
  try {
    const { data } = await apiLobby.saveLobbyToken({ lobbyToken: tokenInput.value.trim() })
    status.value = data
    tokenInput.value = ''
    message.success('已保存 Klei 大厅查询令牌')
  }
  catch (error) {
    message.error(apiErrorMessage(error, '保存大厅查询令牌失败'))
  }
  finally {
    saving.value = false
  }
}

async function handleClear() {
  if (saving.value) return
  saving.value = true
  try {
    const { data } = await apiLobby.saveLobbyToken({ lobbyToken: null })
    status.value = data
    tokenInput.value = ''
    message.success('已清除系统专用大厅令牌')
  }
  catch (error) {
    message.error(apiErrorMessage(error, '清除令牌失败'))
  }
  finally {
    saving.value = false
  }
}

onMounted(() => {
  void loadStatus()
})
</script>

<template>
  <div class="space-y-2.5 text-sm">
    <div class="flex flex-wrap items-center gap-2">
      <NTag
        size="small"
        :bordered="false"
        :type="status?.configured ? 'success' : 'default'"
      >
        {{ status?.source === 'system' ? '专用令牌生效' : status?.source === 'instance' ? '自动复用实例令牌' : '未配置' }}
      </NTag>
      <span class="text-xs text-muted-foreground">{{ statusSummary }}</span>
    </div>

    <div v-if="hasPermission('settings:write')" class="flex flex-wrap items-center gap-2">
      <NInput
        v-model:value="tokenInput"
        size="small"
        type="password"
        show-password-on="click"
        placeholder="输入可选的 Klei 集群令牌（pds-g^...）"
        class="w-80 max-w-full"
        :disabled="loading || saving"
      />
      <NSpace size="small">
        <NButton
          size="small"
          type="primary"
          secondary
          :loading="saving"
          :disabled="!tokenInput.trim()"
          @click="handleSave"
        >
          保存令牌
        </NButton>
        <NButton
          v-if="status?.source === 'system'"
          size="small"
          secondary
          :loading="saving"
          @click="handleClear"
        >
          清除专用令牌
        </NButton>
      </NSpace>
    </div>
  </div>
</template>
