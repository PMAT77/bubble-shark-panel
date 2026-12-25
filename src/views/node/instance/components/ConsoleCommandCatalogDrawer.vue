<script setup lang="ts">
import { NButton, NDrawer, NDrawerContent, NEmpty, NInput, NTag, NTooltip } from 'naive-ui'
import { computed, ref } from 'vue'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import type {
  ConsoleCommandDef,
  ConsoleCommandFilterCategory,
  ConsoleFavoriteCustom,
  ConsoleFavoriteItem,
} from '../consoleCommands'
import {
  CONSOLE_COMMAND_CATEGORIES,
  consoleCommandCategoryLabel,
  searchConsoleCommands,
} from '../consoleCommands'

defineOptions({
  name: 'ConsoleCommandCatalogDrawer',
})

const props = defineProps<{
  show: boolean
  running: boolean
  favorites: readonly ConsoleFavoriteItem[]
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  useBuiltin: [command: ConsoleCommandDef]
  useCustom: [favorite: ConsoleFavoriteCustom]
  toggleBuiltinFavorite: [commandId: string]
  addCustomFavorite: [payload: { name: string, command: string, description: string }]
  removeFavorite: [id: string]
}>()

const { auth: hasPermission } = useAppAuth()
const canCommand = computed(() => hasPermission('console:command'))

const searchQuery = ref('')
const activeCategory = ref<ConsoleCommandFilterCategory>('all')

const showAddCustom = ref(false)
const customName = ref('')
const customLua = ref('')
const customDesc = ref('')

const categoryTabs = computed<Array<{ id: ConsoleCommandFilterCategory, label: string }>>(() => [
  { id: 'all', label: '全部' },
  { id: 'favorites', label: `我的常用${props.favorites.length ? ` (${props.favorites.length})` : ''}` },
  ...CONSOLE_COMMAND_CATEGORIES,
])

const builtinResults = computed(() =>
  searchConsoleCommands(searchQuery.value, activeCategory.value, props.favorites),
)

const customFavorites = computed(() => {
  if (activeCategory.value !== 'all' && activeCategory.value !== 'favorites') {
    return []
  }
  const q = searchQuery.value.trim().toLowerCase()
  return props.favorites
    .filter((item): item is ConsoleFavoriteCustom => item.kind === 'custom')
    .filter(item => !q
      || item.name.toLowerCase().includes(q)
      || item.command.toLowerCase().includes(q)
      || item.description.toLowerCase().includes(q))
})

function isBuiltinFavorited(commandId: string): boolean {
  return props.favorites.some(item => item.kind === 'builtin' && item.commandId === commandId)
}

async function copyText(text: string) {
  const ok = await copyTextToClipboard(text)
  if (ok) {
    faToast.success('指令已复制')
  }
  else {
    faToast.error('复制失败，请手动复制')
  }
}

function submitCustomFavorite() {
  const name = customName.value.trim()
  const command = customLua.value.trim()
  if (!name || !command) {
    faToast.warning('请填写指令名称与 Lua 代码')
    return
  }
  emit('addCustomFavorite', {
    name,
    command,
    description: customDesc.value.trim(),
  })
  customName.value = ''
  customLua.value = ''
  customDesc.value = ''
  showAddCustom.value = false
  faToast.success('已添加到我的常用')
}
</script>

<template>
  <NDrawer
    :show="show"
    placement="right"
    width="min(540px, 94vw)"
    @update:show="emit('update:show', $event)"
  >
    <NDrawerContent title="饥荒指令大全" closable>
      <div class="space-y-3">
        <NInput
          v-model:value="searchQuery"
          clearable
          placeholder="搜索中文指令名、用途、关键词或 Lua 代码（如 复活、季节、齿轮）"
        >
          <template #prefix>
            <FaIcon name="i-lucide:search" class="size-3.5 text-muted-foreground" />
          </template>
        </NInput>

        <div class="flex flex-wrap gap-1.5">
          <NButton
            v-for="tab in categoryTabs"
            :key="tab.id"
            size="tiny"
            :type="activeCategory === tab.id ? 'primary' : 'default'"
            :secondary="activeCategory !== tab.id"
            @click="activeCategory = tab.id"
          >
            {{ tab.label }}
          </NButton>
        </div>

        <div
          v-if="activeCategory === 'favorites'"
          class="space-y-2 rounded-lg border border-border bg-muted/30 p-2.5"
        >
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs text-muted-foreground">收藏常用指令，或添加自己的 Mod Lua 指令</span>
            <NButton size="tiny" secondary @click="showAddCustom = !showAddCustom">
              {{ showAddCustom ? '收起' : '+ 添加自定义' }}
            </NButton>
          </div>
          <div v-if="showAddCustom" class="space-y-2 pt-1">
            <NInput v-model:value="customName" size="small" placeholder="指令名称，例如：给所有人满月" />
            <NInput
              v-model:value="customLua"
              size="small"
              type="textarea"
              :autosize="{ minRows: 2, maxRows: 4 }"
              class="font-mono"
              placeholder="Lua 代码，例如：c_save()"
            />
            <NInput v-model:value="customDesc" size="small" placeholder="简短说明（可选）" />
            <div class="flex justify-end gap-2">
              <NButton size="small" @click="showAddCustom = false">取消</NButton>
              <NButton size="small" type="primary" @click="submitCustomFavorite">保存</NButton>
            </div>
          </div>
        </div>

        <NEmpty
          v-if="builtinResults.length === 0 && customFavorites.length === 0"
          :description="activeCategory === 'favorites' ? '暂无收藏，点击任意指令旁的星标即可收藏' : '没有找到匹配的指令'"
          class="py-10"
        />

        <div v-else class="space-y-2">
          <!-- 自定义常用 -->
          <div
            v-for="fav in customFavorites"
            :key="fav.id"
            class="rounded-lg border border-border bg-card p-3 space-y-1.5"
          >
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0 flex-1 space-y-0.5">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="text-sm font-medium text-foreground">{{ fav.name }}</span>
                  <NTag size="tiny" type="info" :bordered="false">自定义常用</NTag>
                </div>
                <p v-if="fav.description" class="m-0 text-xs text-muted-foreground">
                  {{ fav.description }}
                </p>
              </div>
              <NButton
                quaternary
                circle
                size="tiny"
                aria-label="删除自定义常用"
                @click="emit('removeFavorite', fav.id)"
              >
                <FaIcon name="i-lucide:trash-2" class="size-3.5 text-muted-foreground" />
              </NButton>
            </div>
            <div class="truncate rounded bg-muted/60 px-2 py-1 font-mono text-[11px] text-muted-foreground">
              {{ fav.command }}
            </div>
            <div class="flex items-center justify-end gap-2 pt-0.5">
              <NButton size="tiny" secondary @click="copyText(fav.command)">
                复制
              </NButton>
              <NTooltip v-if="canCommand" :disabled="running">
                <template #trigger>
                  <NButton
                    size="tiny"
                    type="primary"
                    :disabled="!running"
                    @click="emit('useCustom', fav)"
                  >
                    使用
                  </NButton>
                </template>
                请先启动世界后再使用
              </NTooltip>
            </div>
          </div>

          <!-- 内置常用指令 -->
          <div
            v-for="cmd in builtinResults"
            :key="cmd.id"
            class="rounded-lg border border-border bg-card p-3 space-y-1.5"
          >
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0 flex-1 space-y-0.5">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="text-sm font-medium text-foreground">{{ cmd.name }}</span>
                  <NTag v-if="cmd.dangerous" size="tiny" type="error" :bordered="false">高危</NTag>
                  <NTag size="tiny" :bordered="false">{{ consoleCommandCategoryLabel(cmd.category) }}</NTag>
                  <NTag v-if="cmd.params.length > 0" size="tiny" :bordered="false">需填参</NTag>
                </div>
                <p class="m-0 text-xs text-muted-foreground">
                  {{ cmd.description }}
                </p>
              </div>
              <NTooltip>
                <template #trigger>
                  <NButton
                    quaternary
                    circle
                    size="tiny"
                    :aria-label="isBuiltinFavorited(cmd.id) ? '取消收藏' : '收藏'"
                    @click="emit('toggleBuiltinFavorite', cmd.id)"
                  >
                    <FaIcon
                      :name="isBuiltinFavorited(cmd.id) ? 'i-ri:star-fill' : 'i-ri:star-line'"
                      class="size-3.5"
                      :class="isBuiltinFavorited(cmd.id) ? 'text-amber-500' : 'text-muted-foreground'"
                    />
                  </NButton>
                </template>
                {{ isBuiltinFavorited(cmd.id) ? '取消收藏' : '收藏到我的常用' }}
              </NTooltip>
            </div>
            <div class="truncate rounded bg-muted/60 px-2 py-1 font-mono text-[11px] text-muted-foreground">
              {{ cmd.previewLua }}
            </div>
            <div class="flex items-center justify-end gap-2 pt-0.5">
              <NButton
                size="tiny"
                secondary
                @click="copyText(cmd.params.length > 0 ? cmd.previewLua : cmd.buildLua({}))"
              >
                复制
              </NButton>
              <NTooltip v-if="canCommand" :disabled="running">
                <template #trigger>
                  <NButton
                    size="tiny"
                    type="primary"
                    :disabled="!running"
                    @click="emit('useBuiltin', cmd)"
                  >
                    使用
                  </NButton>
                </template>
                请先启动世界后再使用
              </NTooltip>
            </div>
          </div>
        </div>
      </div>
    </NDrawerContent>
  </NDrawer>
</template>
