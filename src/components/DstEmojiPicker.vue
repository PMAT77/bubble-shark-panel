<script setup lang="ts">
import type { PopoverPlacement } from 'naive-ui'
import { NButton, NInput, NPopover } from 'naive-ui'
import { computed, nextTick, onBeforeUpdate, ref, watch } from 'vue'
import {
  DST_EMOJI_BY_CODE_POINT,
  DST_EMOJI_CATEGORIES,
  filterDstEmojis,
  loadRecentDstEmojiCodePoints,
  recordRecentDstEmojiCodePoint,
  type DstEmojiFilterCategory,
  type DstEmojiItem,
} from '@/constants/dstEmoji'

defineOptions({
  name: 'DstEmojiPicker',
})

const props = withDefaults(defineProps<{
  disabled?: boolean
  size?: 'tiny' | 'small' | 'medium'
  placement?: PopoverPlacement
  triggerLabel?: string
  showText?: boolean
  closeOnSelect?: boolean
}>(), {
  disabled: false,
  size: 'small',
  placement: 'bottom-end',
  triggerLabel: '插入饥荒表情',
  showText: false,
  closeOnSelect: false,
})

const emit = defineEmits<{
  select: [emoji: DstEmojiItem]
  open: []
  close: []
}>()

const GRID_COLUMNS = 8

const open = ref(false)
const query = ref('')
const activeCategory = ref<DstEmojiFilterCategory>('all')
const recentCodePoints = ref<number[]>([])
const previewEmoji = ref<DstEmojiItem | null>(null)
const triggerRef = ref<InstanceType<typeof NButton> | null>(null)
const gridButtons = new Map<number, HTMLButtonElement>()

onBeforeUpdate(() => {
  gridButtons.clear()
})

function setGridButtonRef(index: number, el: unknown) {
  if (el instanceof HTMLButtonElement) {
    gridButtons.set(index, el)
  }
}

const recentEmojis = computed(() =>
  recentCodePoints.value
    .map(cp => DST_EMOJI_BY_CODE_POINT.get(cp))
    .filter((item): item is DstEmojiItem => Boolean(item)),
)

const filteredEmojis = computed(() => filterDstEmojis(query.value, activeCategory.value))

const showRecentSection = computed(() =>
  recentEmojis.value.length > 0 && activeCategory.value === 'all' && query.value.trim().length === 0,
)

function handleUpdateShow(next: boolean) {
  if (next && props.disabled) {
    return
  }
  if (next === open.value) {
    return
  }
  open.value = next
  if (next) {
    recentCodePoints.value = loadRecentDstEmojiCodePoints()
    previewEmoji.value = null
    emit('open')
  }
  else {
    emit('close')
  }
}

watch(() => props.disabled, (disabled) => {
  if (disabled && open.value) {
    open.value = false
    emit('close')
  }
})

function closePopover(returnFocus = false) {
  if (!open.value) {
    return
  }
  open.value = false
  emit('close')
  if (returnFocus) {
    void nextTick(() => {
      const el = triggerRef.value?.$el as HTMLElement | undefined
      el?.focus?.()
    })
  }
}

function handleSelect(item: DstEmojiItem) {
  if (props.disabled) {
    return
  }
  recentCodePoints.value = recordRecentDstEmojiCodePoint(item.codePoint, recentCodePoints.value)
  previewEmoji.value = item
  emit('select', item)
  if (props.closeOnSelect) {
    closePopover(true)
  }
}

function handleGridKeydown(event: KeyboardEvent, index: number) {
  const total = filteredEmojis.value.length
  if (total === 0) {
    return
  }

  let nextIndex: number | null = null
  switch (event.key) {
    case 'ArrowRight':
      nextIndex = index + 1 < total ? index + 1 : 0
      break
    case 'ArrowLeft':
      nextIndex = index - 1 >= 0 ? index - 1 : total - 1
      break
    case 'ArrowDown':
      nextIndex = index + GRID_COLUMNS < total ? index + GRID_COLUMNS : index
      break
    case 'ArrowUp':
      nextIndex = index - GRID_COLUMNS >= 0 ? index - GRID_COLUMNS : index
      break
    case 'Home':
      nextIndex = 0
      break
    case 'End':
      nextIndex = total - 1
      break
    case 'Escape':
      event.preventDefault()
      event.stopPropagation()
      closePopover(true)
      return
  }

  if (nextIndex !== null) {
    event.preventDefault()
    gridButtons.get(nextIndex)?.focus()
  }
}
</script>

<template>
  <NPopover
    :show="open"
    :disabled="disabled"
    trigger="click"
    :placement="placement"
    :show-arrow="false"
    content-style="padding: 10px;"
    @update:show="handleUpdateShow"
  >
    <template #trigger>
      <NButton
        ref="triggerRef"
        :secondary="showText"
        :size="size"
        :disabled="disabled"
        attr-type="button"
        class="dst-emoji-trigger shrink-0 text-muted-foreground hover:text-foreground"
        :aria-label="triggerLabel"
        :aria-expanded="open"
        :title="triggerLabel"
      >
        <template #icon>
          <FaIcon name="i-lucide:smile" />
        </template>
        <template v-if="showText">
          表情
        </template>
      </NButton>
    </template>

    <div class="dst-emoji-panel space-y-2" @keydown.escape.stop="closePopover(true)">
      <NInput
        v-model:value="query"
        size="small"
        clearable
        placeholder="搜索表情..."
        :input-props="{ 'aria-label': '搜索饥荒表情', spellcheck: false }"
      />

      <div class="flex flex-wrap items-center gap-1">
        <button
          v-for="tab in DST_EMOJI_CATEGORIES"
          :key="tab.id"
          type="button"
          class="dst-emoji-category-btn"
          :class="{ 'is-active': activeCategory === tab.id }"
          :aria-pressed="activeCategory === tab.id"
          @click="activeCategory = tab.id"
        >
          {{ tab.label }}
        </button>
      </div>

      <div v-if="showRecentSection" class="space-y-1 border-b border-border pb-2">
        <div class="text-[11px] leading-none text-muted-foreground">
          最近
        </div>
        <div class="dst-emoji-grid">
          <button
            v-for="item in recentEmojis"
            :key="`recent-${item.codePoint}`"
            type="button"
            class="dst-emoji-cell"
            :aria-label="`插入最近 ${item.label}`"
            :title="`${item.label} (:${item.code}:)`"
            @click="handleSelect(item)"
            @mouseenter="previewEmoji = item"
            @focus="previewEmoji = item"
          >
            <span class="dst-emoji-text dst-emoji-glyph" aria-hidden="true">{{ item.char }}</span>
          </button>
        </div>
      </div>

      <div v-if="filteredEmojis.length > 0" class="dst-emoji-grid dst-emoji-grid-scroll">
        <button
          v-for="(item, index) in filteredEmojis"
          :key="item.codePoint"
          :ref="(el) => setGridButtonRef(index, el)"
          type="button"
          class="dst-emoji-cell"
          :aria-label="`插入 ${item.label}`"
          :title="`${item.label} (:${item.code}:)`"
          @click="handleSelect(item)"
          @mouseenter="previewEmoji = item"
          @focus="previewEmoji = item"
          @keydown="handleGridKeydown($event, index)"
        >
          <span class="dst-emoji-text dst-emoji-glyph" aria-hidden="true">{{ item.char }}</span>
        </button>
      </div>
      <div v-else class="py-5 text-center text-xs text-muted-foreground">
        没有匹配的表情
      </div>

      <div class="dst-emoji-preview-bar flex h-6 items-center gap-2 border-t border-border pt-1.5 text-xs">
        <template v-if="previewEmoji">
          <span class="dst-emoji-text text-base leading-none" aria-hidden="true">{{ previewEmoji.char }}</span>
          <span class="truncate font-medium">{{ previewEmoji.label }}</span>
          <span class="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground">:{{ previewEmoji.code }}:</span>
        </template>
        <span v-else class="text-muted-foreground">
          共 {{ filteredEmojis.length }} 个表情
        </span>
      </div>
    </div>
  </NPopover>
</template>

<style scoped>
.dst-emoji-panel {
  width: min(312px, calc(100vw - 32px));
}

.dst-emoji-category-btn {
  padding: 2px 8px;
  border: 1px solid transparent;
  border-radius: 4px;
  background: transparent;
  color: oklch(var(--muted-foreground));
  font-size: 12px;
  line-height: 1.4;
  cursor: pointer;
  transition: background-color 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}

.dst-emoji-category-btn:hover {
  background: oklch(var(--accent));
  color: oklch(var(--accent-foreground, var(--foreground)));
}

.dst-emoji-category-btn.is-active {
  border-color: oklch(var(--primary) / 0.35);
  background: oklch(var(--primary) / 0.14);
  color: oklch(var(--primary));
  font-weight: 500;
}

.dst-emoji-grid {
  display: grid;
  grid-template-columns: repeat(8, minmax(34px, 1fr));
  gap: 2px;
}

.dst-emoji-grid-scroll {
  max-height: 224px;
  overflow-y: auto;
  padding: 1px;
}

.dst-emoji-cell {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 34px;
  min-height: 34px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  cursor: pointer;
  transition: background-color 0.12s ease, transform 0.12s ease, border-color 0.12s ease;
}

.dst-emoji-cell:hover {
  background: oklch(var(--accent));
  border-color: oklch(var(--border));
}

.dst-emoji-cell:active {
  transform: scale(0.94);
}

.dst-emoji-category-btn:focus-visible,
.dst-emoji-cell:focus-visible {
  outline: 2px solid oklch(var(--ring, var(--primary)));
  outline-offset: -2px;
}

.dst-emoji-glyph {
  font-size: 20px;
  line-height: 1;
}

@media (pointer: coarse) {
  .dst-emoji-cell {
    min-width: 36px;
    min-height: 36px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .dst-emoji-category-btn,
  .dst-emoji-cell {
    transition: none;
  }
}
</style>
