import { z } from 'zod'

/** 标准分页 / 游标查询参数契约（`/api/v1/*` 统一采用） */
export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().positive().max(200).default(20),
  cursor: z.string().trim().min(1).max(200).optional(),
})
export type PaginationQuery = z.infer<typeof paginationQuerySchema>

/** 标准分页 / 游标列表响应结构 */
export interface PaginatedList<T> {
  items: T[]
  total?: number
  page?: number
  pageSize?: number
  nextCursor?: string | null
  hasMore?: boolean
}
