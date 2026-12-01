import type { FormRules } from 'naive-ui'
import type { ShardSavePayload } from '@/api/modules/shard'
import { shardSavePayloadSchema } from '@/api/modules/shard'

export const shardPortRules: FormRules = {
  serverPort: [
    { type: 'number', required: true, min: 1, max: 65535, message: '端口须在 1–65535', trigger: ['blur', 'change'] },
  ],
  steamAuthPort: [
    { type: 'number', required: true, min: 1, max: 65535, message: '端口须在 1–65535', trigger: ['blur', 'change'] },
  ],
  steamMasterPort: [
    { type: 'number', required: true, min: 1, max: 65535, message: '端口须在 1–65535', trigger: ['blur', 'change'] },
  ],
}

/** 保存前客户端预校验：把 zod 问题翻译成可定位的提示，避免后端原始报错直出 */
export function describeShardPayloadIssues(payload: ShardSavePayload): string | null {
  const parsed = shardSavePayloadSchema.safeParse(payload)
  if (parsed.success) {
    return null
  }
  for (const issue of parsed.error.issues) {
    const issuePath = issue.path.map(p => String(p)).join('.')
    if (issuePath.startsWith('worldRuleOverrides.') || issuePath.startsWith('worldgenOverrides.')) {
      const key = String(issue.path[1] ?? '')
      return `世界规则项 ${key} 的值无效，请检查世界规则设置`
    }
    if (issuePath === 'worldgenPreset') {
      return issue.message
    }
    if (issuePath === 'worldSeed') {
      return '世界种子只能是 1–15 位数字'
    }
    if (issuePath.endsWith('Port')) {
      return '端口须为 1–65535 的整数，请检查网络设置'
    }
    return issue.message
  }
  return '保存失败，请检查填写内容'
}
