import { z } from 'zod'

export interface ModVersionItemDto {
  id: string
  workshopId: string
  contentSha256: string
  shortDigest: string
  modVersion: string | null
  workshopUpdatedAt: string | null
  sizeBytes: number
  lastGoodBootAt: string | null
  isCurrent: boolean
  archiveAvailable: boolean
  createdAt: string
}

export interface ModVersionHistoryDto {
  instanceId: string
  workshopId: string
  modName: string
  currentSha256: string | null
  maxVersionsPerMod: number
  maxTotalBytes: number
  totalInstanceBytes: number
  versions: ModVersionItemDto[]
  clientMismatchTip: string
}

export const modVersionRollbackRequestSchema = z.object({
  versionId: z.string().trim().min(1, '请选择要回退的历史版本').max(128),
})
export type ModVersionRollbackRequest = z.infer<typeof modVersionRollbackRequestSchema>

export interface ModVersionRollbackResultDto {
  rolledBack: true
  workshopId: string
  versionId: string
  modVersion: string | null
  contentSha256: string
  restartRequired: true
  clientMismatchTip: string
  riskTip: string | null
}
