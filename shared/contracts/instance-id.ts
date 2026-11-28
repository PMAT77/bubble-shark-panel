import { z } from 'zod'

/** 身份原语独立于实例状态和世界模型，避免共享契约互相初始化。 */
export const instanceIdSchema = z.string().trim().min(1).max(128)
