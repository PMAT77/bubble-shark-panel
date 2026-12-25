<script setup lang="ts">
import type { SelectOption } from 'naive-ui'
import { NButton, NCard, NInput, NInputNumber, NSelect, NTag, NTooltip, useDialog } from 'naive-ui'
import { computed, nextTick, ref, watch } from 'vue'
import DstEmojiPicker from '@/components/DstEmojiPicker.vue'
import type { DstEmojiItem } from '@/constants/dstEmoji'
import type { PlayerOnlineEntry } from '@/api/modules/player'
import { createDstEmojiInserter } from '@/utils/dstEmojiInsert'
import type {
  ConsoleCommandDef,
  ConsoleCommandParamDef,
  ConsoleCommandSubmitPayload,
  ConsoleFavoriteItem,
  SlashCommandSuggestion,
} from '../consoleCommands'
import {
  ALL_RUNNING_WORLDS_VALUE,
  CONSOLE_COMMANDS,
  QUICK_STARTER_COMMAND_IDS,
  buildCommandDisplayTitle,
  consoleCommandCategoryLabel,
  filterSlashCommands,
  isDangerousRawCommand,
} from '../consoleCommands'
import { searchDstPrefabs } from '../dstPrefabDictionary'

defineOptions({
  name: 'ConsoleCommandInputBar',
})

const props = defineProps<{
  running: boolean
  sending: boolean
  targetValue: string | null
  targetOptions: readonly SelectOption[]
  targetAvailable: boolean
  favorites: readonly ConsoleFavoriteItem[]
  onlinePlayers: readonly PlayerOnlineEntry[]
  onlinePlayersLoading: boolean
  worldNames: Record<string, string>
  activeCommandDef: ConsoleCommandDef | null
  draftInput: string
}>()

const emit = defineEmits<{
  'update:targetValue': [value: string | null]
  'update:draftInput': [value: string]
  'update:activeCommandDef': [def: ConsoleCommandDef | null]
  submit: [payload: ConsoleCommandSubmitPayload]
  openCatalog: []
  refreshPlayers: []
  autoSelectWorld: [worldId: string]
}>()

const dialog = useDialog()
const { auth: hasPermission } = useAppAuth()

const canCommand = computed(() => hasPermission('console:command'))
const canReadPlayers = computed(() => hasPermission('player:read'))

const inputRef = ref<InstanceType<typeof NInput> | null>(null)
const pendingMeta = ref<{ title: string, commandId?: string } | null>(null)
const slashDismissed = ref(false)
const activeSlashIndex = ref(0)

const paramValues = ref<Record<string, string | number>>({})
const prefabQuery = ref('')
const paramInputRefs = new Map<string, InstanceType<typeof NInput>>()
const paramEmojiInserters = new Map<string, ReturnType<typeof createDstEmojiInserter>>()

function setParamInputRef(key: string, el: unknown) {
  if (el) {
    paramInputRefs.set(key, el as InstanceType<typeof NInput>)
  }
  else {
    paramInputRefs.delete(key)
  }
}

function getParamEmojiInserter(param: ConsoleCommandParamDef) {
  let inserter = paramEmojiInserters.get(param.key)
  if (!inserter) {
    inserter = createDstEmojiInserter({
      getValue: () => String(paramValues.value[param.key] ?? ''),
      setValue: (next) => {
        paramValues.value[param.key] = next
      },
      getInputRef: () => paramInputRefs.get(param.key) ?? null,
      maxLength: param.maxLength,
    })
    paramEmojiInserters.set(param.key, inserter)
  }
  return inserter
}

function handleInsertParamEmoji(param: ConsoleCommandParamDef, emoji: DstEmojiItem) {
  if (!getParamEmojiInserter(param).insert(emoji.char)) {
    faToast.warning(`已达 ${param.maxLength ?? 500} 字符上限`)
  }
}

const inputEmoji = createDstEmojiInserter({
  getValue: () => props.draftInput,
  setValue: next => emit('update:draftInput', next),
  getInputRef: () => inputRef.value,
})

function handleInsertEmoji(emoji: DstEmojiItem) {
  inputEmoji.insert(emoji.char)
}

const starterCommands = computed(() =>
  QUICK_STARTER_COMMAND_IDS
    .map(id => CONSOLE_COMMANDS.find(cmd => cmd.id === id))
    .filter((cmd): cmd is ConsoleCommandDef => Boolean(cmd)),
)

const currentTargetLabel = computed(() => {
  const matched = props.targetOptions.find(opt => opt.value === props.targetValue)
  return typeof matched?.label === 'string' ? matched.label : '未选择'
})

const paramGridClass = computed(() => {
  const def = props.activeCommandDef
  if (!def) return 'grid grid-cols-1 gap-4'
  const count = def.params.length
  const hasFull = def.params.some(p => p.type === 'textarea' || p.fullWidth)
  if (count === 1 && !hasFull) {
    return 'grid grid-cols-1 gap-4 max-w-lg'
  }
  if (count === 2) {
    return 'grid grid-cols-1 gap-4 md:grid-cols-2'
  }
  if (count === 3 && !hasFull) {
    return 'grid grid-cols-1 gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_140px]'
  }
  return 'grid grid-cols-1 gap-4 md:grid-cols-2'
})

const playerNameMap = computed(() => {
  const map = new Map<string, string>()
  for (const player of props.onlinePlayers) {
    if (player.kuId && player.name) {
      map.set(player.kuId, player.name)
    }
  }
  return map
})

const playerSelectOptions = computed<SelectOption[]>(() =>
  props.onlinePlayers.map((player) => {
    const worldKey = player.worldId ?? player.shard ?? 'master'
    const worldLabel = props.worldNames[worldKey] ?? (worldKey === 'caves' ? '洞穴' : '地上')
    const id = player.kuId || player.name || ''
    return {
      value: id,
      label: `${player.name || id} · ${worldLabel}${player.kuId ? ` (${player.kuId})` : ''}`,
    }
  }),
)

const prefabOptions = computed<SelectOption[]>(() =>
  searchDstPrefabs(prefabQuery.value)
    .slice(0, 60)
    .map(item => ({
      value: item.code,
      label: `${item.label} · ${item.code}`,
    })),
)

const slashSuggestions = computed<SlashCommandSuggestion[]>(() => {
  if (slashDismissed.value) return []
  return filterSlashCommands(props.draftInput, props.favorites)
})

const showSlashMenu = computed(() =>
  props.draftInput.startsWith('/') && !slashDismissed.value && slashSuggestions.value.length > 0,
)

watch(() => props.draftInput, (val, prev) => {
  if (val !== prev) {
    slashDismissed.value = false
    activeSlashIndex.value = 0
    if (pendingMeta.value && !val.trim()) {
      pendingMeta.value = null
    }
  }
})

watch(() => props.activeCommandDef, (def) => {
  paramEmojiInserters.clear()
  if (!def) {
    paramValues.value = {}
    prefabQuery.value = ''
    return
  }
  const nextValues: Record<string, string | number> = {}
  for (const param of def.params) {
    if (param.defaultValue !== undefined) {
      nextValues[param.key] = param.defaultValue
    }
    else if (param.type === 'player' && props.onlinePlayers.length > 0) {
      const first = props.onlinePlayers[0]!
      nextValues[param.key] = first.kuId || first.name || ''
      emit('autoSelectWorld', first.worldId ?? first.shard ?? 'master')
    }
    else {
      nextValues[param.key] = ''
    }
  }
  paramValues.value = nextValues
  prefabQuery.value = ''
  if (canReadPlayers.value && props.running && def.params.some(p => p.type === 'player')) {
    emit('refreshPlayers')
  }
}, { immediate: true })

function handlePlayerParamChange(key: string, value: string | null) {
  const next = value ?? ''
  paramValues.value[key] = next
  const matched = props.onlinePlayers.find(p => p.kuId === next || p.name === next)
  if (matched && key === props.activeCommandDef?.params.find(p => p.type === 'player')?.key) {
    emit('autoSelectWorld', matched.worldId ?? matched.shard ?? 'master')
  }
}

function focusInput() {
  void nextTick(() => {
    inputRef.value?.focus()
  })
}

function applyCommandDef(def: ConsoleCommandDef) {
  slashDismissed.value = true
  if (def.params.length > 0) {
    emit('update:draftInput', '')
    emit('update:activeCommandDef', def)
    return
  }
  emit('update:activeCommandDef', null)
  const lua = def.buildLua({})
  pendingMeta.value = { title: def.name, commandId: def.id }
  emit('update:draftInput', lua)
  focusInput()
}

function applySuggestion(suggestion: SlashCommandSuggestion) {
  slashDismissed.value = true
  if (suggestion.kind === 'custom' && suggestion.customCommand) {
    emit('update:activeCommandDef', null)
    pendingMeta.value = { title: suggestion.title }
    emit('update:draftInput', suggestion.customCommand)
    focusInput()
    return
  }
  if (suggestion.commandDef) {
    applyCommandDef(suggestion.commandDef)
  }
}

function handleInputKeydown(event: KeyboardEvent) {
  if (showSlashMenu.value) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      activeSlashIndex.value = (activeSlashIndex.value + 1) % slashSuggestions.value.length
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      activeSlashIndex.value = (activeSlashIndex.value - 1 + slashSuggestions.value.length) % slashSuggestions.value.length
      return
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      const target = slashSuggestions.value[activeSlashIndex.value]
      if (target) {
        event.preventDefault()
        applySuggestion(target)
        return
      }
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      slashDismissed.value = true
      return
    }
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    handleRawSubmit()
  }
}

function validateParamForm(def: ConsoleCommandDef): boolean {
  for (const param of def.params) {
    if (!param.required) continue
    const val = paramValues.value[param.key]
    if (val === undefined || val === null || String(val).trim() === '') {
      faToast.warning(`请先填写「${param.label}」`)
      return false
    }
  }
  return true
}

function dispatchSubmit(payload: ConsoleCommandSubmitPayload, dangerous?: boolean, confirmText?: string) {
  if (!canCommand.value || !props.running || !props.targetAvailable || props.sending) return
  if (dangerous) {
    dialog.warning({
      title: '确认执行高危指令',
      content: confirmText || '该指令可能删除实体、踢出玩家或重置世界，确定继续执行？',
      positiveText: '确认执行',
      negativeText: '取消',
      onPositiveClick: () => emit('submit', payload),
    })
    return
  }
  emit('submit', payload)
}

function handleParamFillToInput() {
  const def = props.activeCommandDef
  if (!def || !validateParamForm(def)) return
  const lua = def.buildLua(paramValues.value)
  const title = buildCommandDisplayTitle(def, paramValues.value, playerNameMap.value)
  pendingMeta.value = { title, commandId: def.id }
  emit('update:draftInput', lua)
  emit('update:activeCommandDef', null)
  focusInput()
}

function handleParamExecute() {
  const def = props.activeCommandDef
  if (!def || !validateParamForm(def)) return
  const lua = def.buildLua(paramValues.value)
  const title = buildCommandDisplayTitle(def, paramValues.value, playerNameMap.value)
  const targetMode = props.targetValue === ALL_RUNNING_WORLDS_VALUE ? 'all' : 'single'
  dispatchSubmit(
    { command: lua, title, commandId: def.id, targetMode },
    def.dangerous,
    def.dangerConfirmText,
  )
  emit('update:activeCommandDef', null)
}

function handleRawSubmit() {
  const text = props.draftInput.trim()
  if (!text) return
  if (text.startsWith('/') && showSlashMenu.value && slashSuggestions.value[activeSlashIndex.value]) {
    applySuggestion(slashSuggestions.value[activeSlashIndex.value]!)
    return
  }
  const meta = pendingMeta.value
  const targetMode = props.targetValue === ALL_RUNNING_WORLDS_VALUE ? 'all' : 'single'
  const dangerous = isDangerousRawCommand(text)
  const payload: ConsoleCommandSubmitPayload = {
    command: text,
    title: meta?.title || (text.length > 48 ? `${text.slice(0, 48)}…` : text),
    ...(meta?.commandId ? { commandId: meta.commandId } : {}),
    targetMode,
  }
  dispatchSubmit(payload, dangerous)
  pendingMeta.value = null
}

defineExpose({
  focusInput,
  applyCommandDef,
})
</script>

<template>
  <div class="relative space-y-2.5 rounded-lg border border-border bg-card/60 p-3">
    <!-- 带参指令配置卡片 -->
    <NCard
      v-if="activeCommandDef"
      size="small"
      class="param-builder-card border-l-2 border-l-primary shadow-md"
      content-class="!p-4"
      data-testid="param-builder-bar"
    >
      <div class="space-y-4">
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0 space-y-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-sm font-semibold text-foreground">{{ activeCommandDef.name }}</span>
              <NTag size="tiny" :bordered="false">
                {{ consoleCommandCategoryLabel(activeCommandDef.category) }}
              </NTag>
              <NTag v-if="activeCommandDef.dangerous" size="tiny" type="error" :bordered="false">
                高危
              </NTag>
            </div>
            <p class="m-0 text-xs leading-relaxed text-muted-foreground">
              {{ activeCommandDef.description }}
            </p>
          </div>
          <NButton quaternary size="tiny" class="shrink-0" @click="emit('update:activeCommandDef', null)">
            <template #icon>
              <FaIcon name="i-lucide:x" class="size-3.5" />
            </template>
            取消
          </NButton>
        </div>

        <div :class="paramGridClass">
          <div
            v-for="param in activeCommandDef.params"
            :key="param.key"
            class="min-w-0 space-y-1.5"
            :class="(param.type === 'textarea' || param.fullWidth) ? 'col-span-full' : ''"
          >
            <div class="flex items-center justify-between gap-2">
              <label class="text-xs font-medium text-foreground">
                {{ param.label }}
                <span v-if="param.required" class="ml-0.5 text-rose-500">*</span>
              </label>
              <span
                v-if="param.type === 'player' && canReadPlayers && running"
                class="text-[11px] text-muted-foreground"
              >
                {{ onlinePlayers.length > 0 ? `在线 ${onlinePlayers.length} 人` : '暂未检测到在线玩家' }}
              </span>
              <DstEmojiPicker
                v-else-if="param.type === 'textarea' && param.allowEmoji"
                size="tiny"
                show-text
                placement="bottom-end"
                :trigger-label="`向${param.label}插入饥荒表情`"
                :disabled="sending"
                @open="getParamEmojiInserter(param).captureSelection()"
                @close="getParamEmojiInserter(param).clearSelection()"
                @select="handleInsertParamEmoji(param, $event)"
              />
            </div>

            <div v-if="param.type === 'player' && canReadPlayers" class="flex items-center gap-2">
              <NSelect
                :value="String(paramValues[param.key] ?? '') || null"
                :options="playerSelectOptions"
                filterable
                tag
                clearable
                size="medium"
                class="min-w-0 flex-1"
                :placeholder="param.placeholder || '选择在线玩家或输入 KU_...'"
                @update:value="handlePlayerParamChange(param.key, $event)"
              />
              <NTooltip v-if="running">
                <template #trigger>
                  <NButton
                    secondary
                    size="medium"
                    class="shrink-0"
                    :loading="onlinePlayersLoading"
                    aria-label="刷新在线玩家"
                    @click="emit('refreshPlayers')"
                  >
                    <template #icon>
                      <FaIcon name="i-lucide:refresh-cw" class="size-4" />
                    </template>
                  </NButton>
                </template>
                刷新在线玩家
              </NTooltip>
            </div>

            <NInput
              v-else-if="param.type === 'player'"
              :value="String(paramValues[param.key] ?? '')"
              size="medium"
              :placeholder="param.placeholder || '输入玩家昵称或 KU_...'"
              @update:value="paramValues[param.key] = $event"
            />

            <NSelect
              v-else-if="param.type === 'prefab'"
              :value="String(paramValues[param.key] ?? '') || null"
              :options="prefabOptions"
              filterable
              tag
              clearable
              size="medium"
              :placeholder="param.placeholder || '输入中文或英文代码'"
              @search="prefabQuery = $event"
              @update:value="paramValues[param.key] = $event ?? ''"
            />

            <NInputNumber
              v-else-if="param.type === 'number'"
              :value="Number(paramValues[param.key] ?? param.defaultValue ?? 1)"
              :min="param.min"
              :max="param.max"
              :step="param.step ?? 1"
              size="medium"
              class="w-full"
              @update:value="paramValues[param.key] = $event ?? param.defaultValue ?? 1"
            />

            <NSelect
              v-else-if="param.type === 'select'"
              :value="String(paramValues[param.key] ?? param.defaultValue ?? '')"
              :options="[...(param.options ?? [])]"
              size="medium"
              @update:value="paramValues[param.key] = $event"
            />

            <NInput
              v-else-if="param.type === 'textarea'"
              :ref="el => setParamInputRef(param.key, el)"
              :value="String(paramValues[param.key] ?? '')"
              type="textarea"
              :maxlength="param.maxLength ?? 500"
              show-count
              :autosize="{ minRows: 3, maxRows: 6 }"
              :class="param.allowEmoji ? 'dst-emoji-input' : ''"
              :placeholder="param.placeholder || ''"
              @update:value="paramValues[param.key] = $event"
            />

            <NInput
              v-else
              :value="String(paramValues[param.key] ?? '')"
              size="medium"
              :placeholder="param.placeholder || ''"
              @update:value="paramValues[param.key] = $event"
            />
          </div>
        </div>

        <p
          v-if="activeCommandDef.dangerous && activeCommandDef.dangerConfirmText"
          class="m-0 flex items-center gap-1.5 text-xs text-rose-500 dark:text-rose-300"
        >
          <FaIcon name="i-lucide:triangle-alert" class="size-3.5 shrink-0" />
          <span>{{ activeCommandDef.dangerConfirmText }}</span>
        </p>

        <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
          <span class="text-xs text-muted-foreground">
            目标世界：<span class="font-medium text-foreground">{{ currentTargetLabel }}</span>
          </span>
          <div class="flex items-center gap-2">
            <NButton size="medium" secondary @click="handleParamFillToInput">
              填入代码
            </NButton>
            <NButton
              v-if="canCommand"
              size="medium"
              :type="activeCommandDef.dangerous ? 'error' : 'primary'"
              :loading="sending"
              :disabled="!running || !targetAvailable || sending"
              @click="handleParamExecute"
            >
              <template #icon>
                <FaIcon name="i-lucide:send" class="size-3.5" />
              </template>
              立即执行
            </NButton>
          </div>
        </div>
      </div>
    </NCard>

    <!-- / 斜杠快捷联想浮层 -->
    <div
      v-if="showSlashMenu"
      class="absolute bottom-full left-0 right-0 z-30 mb-1.5 max-h-72 overflow-y-auto rounded-lg border border-border bg-popover p-1.5 shadow-lg"
      role="listbox"
      aria-label="快捷指令筛选"
      data-testid="slash-command-menu"
    >
      <button
        v-for="(item, idx) in slashSuggestions"
        :key="item.key"
        type="button"
        class="flex w-full items-center justify-between gap-3 rounded-md px-2.5 py-2 text-left transition-colors"
        :class="idx === activeSlashIndex ? 'bg-primary/15 text-foreground' : 'hover:bg-muted/70 text-foreground'"
        @mouseenter="activeSlashIndex = idx"
        @mousedown.prevent="applySuggestion(item)"
      >
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-1.5">
            <FaIcon v-if="item.isFavorite" name="i-ri:star-fill" class="size-3 text-amber-500" />
            <span class="text-sm font-medium">{{ item.title }}</span>
            <NTag v-if="item.dangerous" size="tiny" type="error" :bordered="false">高危</NTag>
            <NTag v-if="item.hasParams" size="tiny" :bordered="false">需填参</NTag>
          </div>
          <div class="truncate text-xs text-muted-foreground">
            {{ item.subtitle }}
          </div>
        </div>
        <span class="shrink-0 text-[11px] text-muted-foreground">
          {{ item.categoryLabel }}
        </span>
      </button>
    </div>

    <!-- 底部主输入栏 -->
    <div class="flex flex-wrap items-center gap-2">
      <div class="flex shrink-0 items-center gap-1.5">
        <span class="text-xs text-muted-foreground">发送到</span>
        <NSelect
          :value="targetValue"
          :options="[...targetOptions]"
          aria-label="命令目标世界"
          placeholder="选择世界"
          class="min-w-36 w-40"
          @update:value="emit('update:targetValue', $event)"
        />
      </div>

      <NInput
        ref="inputRef"
        :value="draftInput"
        :input-props="{ 'aria-label': '游戏控制台命令', spellcheck: false }"
        class="min-w-[200px] flex-1 font-mono dst-emoji-mono"
        placeholder="输入 / 搜索中文指令（如 /复活、/保存），或直接输入 Lua 命令"
        :disabled="!running || !targetAvailable || sending"
        @update:value="emit('update:draftInput', $event)"
        @keydown="handleInputKeydown"
      />

      <DstEmojiPicker
        v-if="canCommand"
        size="medium"
        trigger-label="向控制台命令插入饥荒表情"
        :disabled="!running || !targetAvailable || sending"
        @open="inputEmoji.captureSelection()"
        @close="inputEmoji.clearSelection()"
        @select="handleInsertEmoji"
      />

      <NTooltip>
        <template #trigger>
          <NButton
            size="small"
            secondary
            @click="emit('openCatalog')"
          >
            <template #icon>
              <FaIcon name="i-lucide:book-open" class="size-3.5" />
            </template>
            指令大全
          </NButton>
        </template>
        打开饥荒常用指令大全（随时可搜索与复制）
      </NTooltip>

      <NButton
        v-if="canCommand"
        size="small"
        type="primary"
        :loading="sending"
        :disabled="!running || !targetAvailable || sending || !draftInput.trim()"
        @click="handleRawSubmit"
      >
        发送
      </NButton>
    </div>

    <!-- 常驻常用快捷指令条 -->
    <div
      class="flex flex-wrap items-center gap-1.5 border-t border-border/50 pt-2.5"
      data-testid="quick-command-strip"
    >
      <span class="mr-0.5 shrink-0 text-xs text-muted-foreground">常用</span>
      <NButton
        v-for="cmd in starterCommands"
        :key="cmd.id"
        size="tiny"
        secondary
        :disabled="!canCommand || !running"
        @click="applyCommandDef(cmd)"
      >
        {{ cmd.name }}
      </NButton>
    </div>
  </div>
</template>
