<script setup lang="ts">
import type { FormInst, FormRules } from 'naive-ui'
import type { CreateInstancePayload, InstallableGameItem, InstanceItem } from '@/api/modules/instance'
import type { NodeListItem } from '@/api/modules/node'
import apiInstance from '@/api/modules/instance'
import apiSystem from '@/api/modules/system'
import { routeToConsoleMonitor } from '@/navigation/game-routes'
import { blurFocusedElement } from '@/utils'
import { tryNotifyHostMemoryPressure } from '@/utils/hostMemoryPressure'
import { createRequestId } from '@/utils/requestId'
import { NButton, NCollapse, NCollapseItem, NForm, NFormItem, NInput, NModal, NSelect, NSpace, useNotification } from 'naive-ui'
import { useInstallDirectoryBrowser } from '../composables/useInstallDirectoryBrowser'

defineOptions({
  name: 'InstanceCreateModal',
})

const props = defineProps<{
  show: boolean
  nodes: NodeListItem[]
  installableGames: InstallableGameItem[]
  isSingleNode: boolean
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  created: [instance: InstanceItem & { taskId?: string }]
}>()

const notification = useNotification()
const router = useRouter()

const createLoading = ref(false)
const createFormRef = ref<FormInst | null>(null)
const submitRequestId = ref('')

const createForm = reactive<CreateInstancePayload>({
  nodeId: '',
  name: '',
  gameCode: '',
  installPath: '',
})

const createNodeOptions = computed(() =>
  props.nodes.map(node => ({ label: node.name, value: node.id })),
)

const createGameOptions = computed(() =>
  props.installableGames.map(game => ({
    label: `${game.name} (${game.appId})`,
    value: game.appId,
  })),
)

const createFormRules: FormRules = {
  nodeId: [
    {
      required: true,
      message: '请选择节点',
      trigger: ['change', 'blur'],
    },
  ],
  name: [
    {
      required: true,
      trigger: ['input', 'blur'],
      validator: (_rule, value: string) => (value?.trim() ? true : new Error('请输入实例名称')),
    },
  ],
  gameCode: [
    {
      required: true,
      trigger: ['change', 'blur'],
      validator: (_rule, value: string) => (value?.trim() ? true : new Error('请选择游戏')),
    },
  ],
}

watch(() => props.nodes, (list) => {
  if (!createForm.nodeId && list.length > 0) {
    createForm.nodeId = list[0]!.id
  }
}, { immediate: true })

watch(() => props.show, (visible) => {
  if (visible) {
    blurFocusedElement()
    submitRequestId.value = createRequestId()
    if (!createForm.nodeId && props.nodes.length > 0) {
      createForm.nodeId = props.nodes[0]!.id
    }
    resetCreateForm()
    if (props.installableGames.length > 0) {
      createForm.gameCode = props.installableGames[0]!.appId
    }
    nextTick(() => {
      createFormRef.value?.restoreValidation()
    })
  }
})

function resetCreateForm() {
  createForm.name = ''
  createForm.gameCode = ''
  createForm.installPath = ''
}

function closeCreateModal() {
  if (createLoading.value) return
  emit('update:show', false)
  createFormRef.value?.restoreValidation()
}

const {
  dirBrowseVisible,
  dirBrowseLoading,
  dirBrowsePath,
  dirBrowseParentPath,
  dirBrowseItems,
  dirBrowseError,
  isRootBrowsePath,
  canApplyBrowseDirectory,
  openDirectoryBrowser: browseInstallPath,
  closeDirectoryBrowser,
  enterBrowseDirectory,
  goBrowseParentDirectory,
  applyBrowseDirectory,
} = useInstallDirectoryBrowser(toRef(createForm, 'installPath'), apiSystem.getDirectoryList)

function openDirectoryBrowser() {
  blurFocusedElement()
  return browseInstallPath()
}

async function createInstance() {
  if (createLoading.value) return
  createLoading.value = true
  try {
    try {
      await createFormRef.value?.validate()
    }
    catch {
      return
    }
    if (!submitRequestId.value) {
      submitRequestId.value = createRequestId()
    }
    const created = await apiInstance.createInstance({
      nodeId: createForm.nodeId,
      name: createForm.name.trim(),
      gameCode: createForm.gameCode,
      requestId: submitRequestId.value,
      installPath: createForm.installPath?.trim() || undefined,
    })
    faToast.success('实例创建成功，正在安装')
    emit('update:show', false)
    resetCreateForm()
    emit('created', created.data as InstanceItem & { taskId?: string })
  }
  catch (error) {
    if (tryNotifyHostMemoryPressure(notification, error, () => router.push(routeToConsoleMonitor()))) {
      return
    }
  }
  finally {
    createLoading.value = false
  }
}
</script>

<template>
  <NModal
    :show="show"
    preset="card"
    title="创建实例"
    :style="{ width: '640px' }"
    :mask-closable="!createLoading"
    :closable="!createLoading"
    :close-on-esc="!createLoading"
    @update:show="(value: boolean) => { if (!createLoading || value) emit('update:show', value) }"
  >
    <NForm
      ref="createFormRef"
      :model="createForm"
      :rules="createFormRules"
      label-placement="left"
      class="space-y-3"
    >
      <NFormItem v-if="!isSingleNode" label="目标节点" path="nodeId">
        <NSelect
          v-model:value="createForm.nodeId"
          :options="createNodeOptions"
          placeholder="请选择目标节点"
        />
      </NFormItem>
      <NFormItem label="实例名称" path="name">
        <NInput v-model:value="createForm.name" placeholder="如：饥荒联机#1" />
      </NFormItem>
      <NFormItem label="游戏" path="gameCode">
        <NSelect
          v-model:value="createForm.gameCode"
          :options="createGameOptions"
          placeholder="请选择要安装的游戏"
        />
      </NFormItem>
      <NCollapse class="mt-1">
        <NCollapseItem title="高级选项" name="advanced">
          <p class="mb-2 text-xs text-muted-foreground">
            保持默认即可；如需自定义安装目录再填写。
          </p>
          <NFormItem label="安装目录" path="installPath">
            <div class="flex items-center gap-2 w-full">
              <NInput v-model:value="createForm.installPath" class="flex-1" placeholder="默认自动分配" />
              <!--
                目录浏览走的是 `/app/system/filesystem/directories`（settings:write）：
                没有这个权限就把入口收起来，输入框仍可手填路径——点开只会报 403。
              -->
              <AppAuth value="settings:write">
                <NButton class="shrink-0" @click="openDirectoryBrowser">
                  浏览
                </NButton>
              </AppAuth>
            </div>
          </NFormItem>
        </NCollapseItem>
      </NCollapse>
    </NForm>

    <template #footer>
      <NSpace justify="end">
        <NButton :disabled="createLoading" @click="closeCreateModal">
          取消
        </NButton>
        <AppAuth value="instance:create">
          <NButton type="primary" :loading="createLoading" :disabled="createLoading" @click="createInstance">
            确定
          </NButton>
        </AppAuth>
      </NSpace>
    </template>
  </NModal>

  <NModal
    v-model:show="dirBrowseVisible"
    preset="card"
    title="选择安装目录"
    :style="{ width: '560px' }"
  >
    <div class="space-y-3">
      <div class="flex items-center gap-2">
        <div class="flex-1 min-w-0 text-xs text-muted-foreground truncate">
          {{ dirBrowsePath || '选择要安装到的位置' }}
        </div>
        <NButton
          size="small"
          secondary
          :disabled="dirBrowseParentPath === null"
          @click="goBrowseParentDirectory"
        >
          返回上一级
        </NButton>
      </div>

      <div class="h-64 overflow-auto border border-border/70 rounded-lg">
        <div v-if="dirBrowseLoading" class="py-10 text-center text-sm text-muted-foreground">
          正在读取…
        </div>
        <div v-else-if="dirBrowseError" class="p-4 text-center text-sm text-rose-600 dark:text-rose-400">
          {{ dirBrowseError }}
        </div>
        <div v-else-if="dirBrowseItems.length === 0" class="py-10 text-center text-sm text-muted-foreground">
          这个目录下没有子目录
        </div>
        <button
          v-for="item in dirBrowseItems"
          :key="item.path"
          type="button"
          class="flex items-center w-full px-3 py-2 text-sm text-left transition-colors hover:bg-muted/70 cursor-pointer"
          @click="enterBrowseDirectory(item)"
        >
          <span class="truncate">{{ item.name }}</span>
        </button>
      </div>

      <p v-if="isRootBrowsePath" class="text-xs text-amber-600 dark:text-amber-400">
        磁盘根目录不能直接作为安装目录，请进入一个子目录后再选择。
      </p>
      <p v-else class="text-xs text-muted-foreground">
        点开子目录后，可以用「选择当前目录」把所在位置填到安装目录里。
      </p>
    </div>

    <template #footer>
      <NSpace justify="end">
        <NButton @click="closeDirectoryBrowser">
          取消
        </NButton>
        <NButton type="primary" :disabled="!canApplyBrowseDirectory" @click="applyBrowseDirectory">
          选择当前目录
        </NButton>
      </NSpace>
    </template>
  </NModal>
</template>
