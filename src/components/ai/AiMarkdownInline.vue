<script setup lang="ts">
import type { MarkdownInlineToken } from './markdown-parser'

defineOptions({
  name: 'AiMarkdownInline',
})

withDefaults(defineProps<{
  tokens: MarkdownInlineToken[]
  variant?: 'web' | 'desktop'
}>(), {
  variant: 'web',
})
</script>

<template>
  <template v-for="(tok, tIdx) in tokens" :key="tIdx">
    <strong v-if="tok.type === 'bold'" class="font-semibold">{{ tok.text }}</strong>
    <em v-else-if="tok.type === 'italic'" class="italic">{{ tok.text }}</em>
    <del v-else-if="tok.type === 'strike'" class="line-through opacity-75">{{ tok.text }}</del>
    <code
      v-else-if="tok.type === 'code'"
      class="rounded px-1.5 py-0.5 text-[12px] font-mono"
      :class="variant === 'desktop' ? 'bg-[#2C251E] text-[#F5B36B]' : 'bg-muted text-foreground'"
    >{{ tok.text }}</code>
    <a
      v-else-if="tok.type === 'link'"
      :href="tok.url"
      target="_blank"
      rel="noopener noreferrer"
      class="underline decoration-1 underline-offset-2 transition-opacity hover:opacity-80"
      :class="variant === 'desktop' ? 'text-[#F5B36B]' : 'text-primary'"
    >{{ tok.text }}</a>
    <span v-else>{{ tok.text }}</span>
  </template>
</template>
