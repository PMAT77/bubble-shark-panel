import { readOperationAudit, resolveOperationAuditRoot, type OperationAuditRecord } from '../../shared/audit/operation-audit'
import { readPluginAudit, resolvePluginAuditRoot } from '../../plugins/audit-store'
import type { PluginAuditRecord } from '../../../../shared/contracts/plugin'

export function queryOperationAudit(options: { account?: string, limit?: number } = {}): {
  auditRoot: string
  records: OperationAuditRecord[]
} {
  const limit = Number.isFinite(options.limit) ? Math.min(Math.max(Math.floor(options.limit!), 1), 500) : 100
  return {
    auditRoot: resolveOperationAuditRoot(),
    records: readOperationAudit({ account: options.account, limit }),
  }
}

export function queryPluginAudit(options: { pluginId?: string, limit?: number } = {}): {
  auditRoot: string
  records: PluginAuditRecord[]
} {
  const limit = Number.isFinite(options.limit) ? Math.min(Math.max(Math.floor(options.limit!), 1), 200) : 50
  return {
    auditRoot: resolvePluginAuditRoot(),
    records: readPluginAudit({ pluginId: options.pluginId, limit }),
  }
}
