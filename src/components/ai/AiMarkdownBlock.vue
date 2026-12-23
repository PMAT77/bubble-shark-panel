<script setup lang="ts">
import { NButton, useMessage } from 'naive-ui'
import { computed } from 'vue'
import { copyTextToClipboard } from '@/utils/copyToClipboard'
import AiMarkdownInline from './AiMarkdownInline.vue'
import { type MarkdownTableAlign, parseMarkdownBlocks } from './markdown-parser'

defineOptions({
  name: 'AiMarkdownBlock',
})

const props = withDefaults(defineProps<{
  content: string
  variant?: 'web' | 'desktop'
}>(), {
  variant: 'web',
})

const message = useMessage()

const blocks = computed(() => parseMarkdownBlocks(props.content))

function getAlignClass(align?: MarkdownTableAlign): string {
  if (align === 'center') return 'text-center'
  if (align === 'right') return 'text-right'
  return 'text-left'
}

async function handleCopyCode(code: string) {
  const ok = await copyTextToClipboard(code)
  if (ok) message.success('已复制代码片段')
  else message.error('复制失败')
}
</script>

<template>
  <div class="flex flex-col gap-2.5 text-[13px] leading-6 break-words">
    <template v-for="(block, bIdx) in blocks" :key="bIdx">
      <div
        v-if="block.type === 'heading'"
        :class="[
          block.level <= 2
            ? [
              'mt-1.5 first:mt-0 pb-1 text-[14.5px] font-semibold border-b',
              variant === 'desktop' ? 'border-[#2E2720] text-[#F8EFE5]' : 'border-border/70 text-foreground',
            ]
            : block.level === 3
              ? [
                'mt-1 first:mt-0 text-[13.5px] font-semibold',
                variant === 'desktop' ? 'text-[#F5E6D3]' : 'text-foreground',
              ]
              : [
                'text-[13px] font-semibold',
                variant === 'desktop' ? 'text-[#F5E6D3]' : 'text-foreground',
              ],
        ]"
      >
        <AiMarkdownInline :tokens="block.tokens" :variant="variant" />
      </div>

      <p v-else-if="block.type === 'paragraph'" class="m-0 whitespace-pre-wrap">
        <AiMarkdownInline :tokens="block.tokens" :variant="variant" />
      </p>

      <div
        v-else-if="block.type === 'table'"
        class="w-full overflow-x-auto rounded-lg border"
        :class="variant === 'desktop'
          ? 'bsp-scroll border-[#322B24] bg-[#14110E]'
          : 'border-border bg-background'"
      >
        <table class="w-full border-collapse text-[12.5px] leading-5">
          <thead>
            <tr
              :class="variant === 'desktop'
                ? 'bg-[#211B16] text-[#F5E6D3]'
                : 'bg-muted/60 text-foreground'"
            >
              <th
                v-for="(headerTokens, cIdx) in block.headers"
                :key="cIdx"
                class="px-3 py-2 font-medium whitespace-nowrap border-b"
                :class="[
                  getAlignClass(block.alignments[cIdx]),
                  variant === 'desktop' ? 'border-[#322B24]' : 'border-border',
                ]"
              >
                <AiMarkdownInline :tokens="headerTokens" :variant="variant" />
              </th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="(row, rIdx) in block.rows"
              :key="rIdx"
              class="border-b last:border-b-0 transition-colors"
              :class="variant === 'desktop'
                ? 'border-[#29231D] even:bg-[#191511]/60 hover:bg-[#231D17]/70'
                : 'border-border/60 even:bg-muted/25 hover:bg-muted/40'"
            >
              <td
                v-for="(cellTokens, cIdx) in row"
                :key="cIdx"
                class="px-3 py-1.5 align-top"
                :class="getAlignClass(block.alignments[cIdx])"
              >
                <AiMarkdownInline :tokens="cellTokens" :variant="variant" />
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <ol v-else-if="block.type === 'list' && block.ordered" class="m-0 pl-5 flex flex-col gap-1 list-decimal">
        <li v-for="(item, lIdx) in block.items" :key="lIdx">
          <AiMarkdownInline :tokens="item" :variant="variant" />
        </li>
      </ol>

      <ul v-else-if="block.type === 'list'" class="m-0 pl-5 flex flex-col gap-1 list-disc">
        <li v-for="(item, lIdx) in block.items" :key="lIdx">
          <AiMarkdownInline :tokens="item" :variant="variant" />
        </li>
      </ul>

      <blockquote
        v-else-if="block.type === 'quote'"
        class="m-0 rounded-r-md border-l-2 px-3 py-1.5 text-xs leading-relaxed"
        :class="variant === 'desktop'
          ? 'border-[#E8923A] bg-[#1F1A15]/60 text-[#C8BDB2]'
          : 'border-primary bg-muted/40 text-muted-foreground'"
      >
        <AiMarkdownInline :tokens="block.tokens" :variant="variant" />
      </blockquote>

      <hr
        v-else-if="block.type === 'hr'"
        class="my-0.5 border-0 border-t"
        :class="variant === 'desktop' ? 'border-[#2E2720]' : 'border-border/70'"
      >

      <div
        v-else-if="block.type === 'code'"
        class="overflow-hidden rounded-md border"
        :class="variant === 'desktop' ? 'border-[#322B24] bg-[#120F0D]' : 'border-border bg-muted/60'"
      >
        <div
          class="flex items-center justify-between border-b px-2.5 py-1 text-[11px]"
          :class="variant === 'desktop' ? 'border-[#29231D] text-[#9E9388]' : 'border-border text-muted-foreground'"
        >
          <span>{{ block.lang || 'log' }}</span>
          <NButton text size="tiny" @click="handleCopyCode(block.code)">
            复制
          </NButton>
        </div>
        <pre class="m-0 overflow-x-auto p-2.5 text-[12px] leading-5 font-mono whitespace-pre">{{ block.code }}</pre>
      </div>
    </template>
  </div>
</template>
