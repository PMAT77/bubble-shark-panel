import type { AiRedactionStats } from '../../../../shared/contracts/ai'
import {
  mergeRedactionStats as mergeSharedRedactionStats,
  redactSensitiveText,
  type RedactOptions,
  type RedactResult,
} from '../../shared/security/redactor'

export type { RedactOptions, RedactResult }

export function redactAiText(input: string, options: RedactOptions = {}): RedactResult {
  return redactSensitiveText(input, options)
}

export function mergeRedactionStats(target: AiRedactionStats, delta: AiRedactionStats): AiRedactionStats {
  return mergeSharedRedactionStats(target, delta)
}
