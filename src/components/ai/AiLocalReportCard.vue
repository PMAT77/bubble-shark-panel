<script setup lang="ts">
import { NButton, NTag } from 'naive-ui'
import { reactive } from 'vue'
import type { AiLocalDiagnosisReport, AiSuggestedAction } from '@/api/modules/ai'

defineOptions({
  name: 'AiLocalReportCard',
})

withDefaults(defineProps<{
  report: AiLocalDiagnosisReport
  variant?: 'web' | 'desktop'
}>(), {
  variant: 'web',
})

const emit = defineEmits<{
  action: [action: AiSuggestedAction]
}>()

const expandedEvidence = reactive<Record<string, boolean>>({})

function toggleEvidence(ruleId: string) {
  expandedEvidence[ruleId] = !expandedEvidence[ruleId]
}

function severityTagType(severity: 'critical' | 'warning' | 'info'): 'error' | 'warning' | 'info' {
  if (severity === 'critical') return 'error'
  if (severity === 'warning') return 'warning'
  return 'info'
}

function severityLabel(severity: 'critical' | 'warning' | 'info'): string {
  if (severity === 'critical') return '严重'
  if (severity === 'warning') return '警告'
  return '提示'
}

function healthBadge(status: AiLocalDiagnosisReport['healthStatus']): { type: 'success' | 'warning' | 'error'; label: string } {
  if (status === 'error') return { type: 'error', label: '发现严重异常' }
  if (status === 'warning') return { type: 'warning', label: '存在待排查项' }
  return { type: 'success', label: '运行健康' }
}
</script>

<template>
  <div
    class="rounded-xl border p-4 flex flex-col gap-3.5 text-xs"
    :class="variant === 'desktop'
      ? 'border-[#322B24] bg-[#161311] text-[#D6CBC0]'
      : 'border-border bg-muted/25 text-foreground'"
  >
    <div
      class="flex items-center justify-between gap-2 pb-3 border-b"
      :class="variant === 'desktop' ? 'border-[#29231D]' : 'border-border/70'"
    >
      <div class="flex items-center gap-2 min-w-0">
        <FaIcon
          name="ri:stethoscope-line"
          class="size-4 shrink-0"
          :class="variant === 'desktop' ? 'text-[#E8923A]' : 'text-primary'"
        />
        <span class="text-[13px] font-semibold truncate">本地离线体检 · {{ report.instanceName }}</span>
      </div>
      <NTag size="small" :type="healthBadge(report.healthStatus).type" :bordered="false">
        {{ healthBadge(report.healthStatus).label }}
      </NTag>
    </div>

    <p
      class="m-0 text-xs leading-relaxed"
      :class="variant === 'desktop' ? 'text-[#B8ACA0]' : 'text-muted-foreground'"
    >
      {{ report.summary }}
    </p>

    <div v-if="report.findings.length > 0" class="flex flex-col gap-3">
      <div
        v-for="item in report.findings"
        :key="item.ruleId"
        class="rounded-lg border p-3.5 flex flex-col gap-3"
        :class="variant === 'desktop' ? 'border-[#2D251E] bg-[#1C1814]' : 'border-border bg-background'"
      >
        <!-- ① 严重度 + 标题 -->
        <div class="flex items-center gap-2 flex-wrap">
          <NTag size="tiny" :type="severityTagType(item.severity)">
            {{ severityLabel(item.severity) }}
          </NTag>
          <span
            class="text-[13px] font-semibold leading-snug"
            :class="variant === 'desktop' ? 'text-[#F2E8DC]' : 'text-foreground'"
          >
            {{ item.title }}
          </span>
          <NTag v-if="item.workshopId" size="tiny" :bordered="false">
            Mod {{ item.workshopId }}
          </NTag>
        </div>

        <!-- ② 原因说明 -->
        <p
          class="m-0 text-xs leading-relaxed"
          :class="variant === 'desktop' ? 'text-[#B8ACA0]' : 'text-muted-foreground'"
        >
          {{ item.summary }}
        </p>

        <!-- ③ 排查建议 -->
        <div v-if="item.steps.length > 0" class="flex flex-col gap-1.5">
          <div
            class="text-[11px] font-medium"
            :class="variant === 'desktop' ? 'text-[#9E9388]' : 'text-muted-foreground'"
          >
            排查建议
          </div>
          <ul
            class="m-0 pl-4 list-disc flex flex-col gap-1.5 leading-relaxed"
            :class="variant === 'desktop' ? 'text-[#D6CBC0]' : 'text-foreground/90'"
          >
            <li v-for="(step, idx) in item.steps" :key="idx">
              {{ step }}
            </li>
          </ul>
        </div>

        <!-- ④ 底部操作栏与日志展开开关 -->
        <div
          v-if="item.actions.length > 0 || item.evidence.length > 0"
          class="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t"
          :class="variant === 'desktop' ? 'border-[#29231D]' : 'border-border/70'"
        >
          <div class="flex flex-wrap items-center gap-1.5">
            <NButton
              v-for="(act, aIdx) in item.actions"
              :key="aIdx"
              size="tiny"
              secondary
              @click="emit('action', act)"
            >
              {{ act.label }}
            </NButton>
          </div>

          <button
            v-if="item.evidence.length > 0"
            type="button"
            class="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors"
            :class="variant === 'desktop'
              ? 'text-[#A99E93] hover:bg-[#26201A] hover:text-[#F5B36B]'
              : 'text-muted-foreground hover:bg-muted hover:text-foreground'"
            @click="toggleEvidence(item.ruleId)"
          >
            <FaIcon name="ri:file-text-line" class="size-3" />
            <span>{{ expandedEvidence[item.ruleId] ? '收起日志' : '查看相关日志' }}</span>
            <FaIcon :name="expandedEvidence[item.ruleId] ? 'ri:arrow-up-s-line' : 'ri:arrow-down-s-line'" class="size-3.5" />
          </button>
        </div>

        <!-- 展开的相关日志片段 -->
        <div
          v-if="item.evidence.length > 0 && expandedEvidence[item.ruleId]"
          class="flex flex-col gap-1.5 rounded-md border p-2.5"
          :class="variant === 'desktop' ? 'border-[#29231D] bg-[#110E0C]' : 'border-border bg-muted/60'"
        >
          <div
            class="text-[11px]"
            :class="variant === 'desktop' ? 'text-[#8D8277]' : 'text-muted-foreground'"
          >
            相关日志片段（已自动隐藏敏感凭据）
          </div>
          <pre
            class="m-0 overflow-x-auto text-[11px] leading-relaxed font-mono whitespace-pre-wrap break-all"
            :class="variant === 'desktop' ? 'text-[#D8C3AD]' : 'text-foreground'"
          >{{ item.evidence.join('\n') }}</pre>
        </div>
      </div>
    </div>
  </div>
</template>
