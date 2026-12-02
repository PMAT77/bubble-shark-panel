import { z } from 'zod'
import { instanceIdSchema } from './instance-id'
import { shardIdSchema } from './shard'
import { worldIdSchema } from './world'

/**
 * 地形地图接口的契约。
 *
 * 与「按种子预览」那版的关键区别：**没有参数指纹**。地形反映的是"当前这个世界"，
 * 因此没有"同一个种子算出不同图"的问题，只有"图有多新"的问题——新鲜度由
 * `MapService` 的时间窗口决定，不写在契约里。
 */

/** 地图生成任务的状态机 */
export const mapStatusSchema = z.enum(['idle', 'generating', 'ready', 'failed'])
export type MapStatus = z.infer<typeof mapStatusSchema>

/** 地标分组（前端图标、筛选分组与默认显隐都按它走） */
export const mapLandmarkCategorySchema = z.enum(['world_portal', 'passage', 'boss', 'poi', 'resource'])
export type MapLandmarkCategory = z.infer<typeof mapLandmarkCategorySchema>

/** 地标默认显示层级：core 默认开启，dense 为密集资源默认收起 */
export const mapLandmarkTierSchema = z.enum(['core', 'dense'])
export type MapLandmarkTier = z.infer<typeof mapLandmarkTierSchema>

/** 单点地标坐标（供前端交互地图渲染手绘图标、悬浮详情、虫洞连线与入口定位） */
export const mapLandmarkPointSchema = z.object({
  id: z.string().min(1).max(80),
  key: z.string().min(1).max(48),
  prefab: z.string().min(1).max(64),
  label: z.string().min(1).max(32),
  category: mapLandmarkCategorySchema,
  tier: mapLandmarkTierSchema,
  x: z.number().int(),
  z: z.number().int(),
  tileX: z.number().int().nonnegative(),
  tileZ: z.number().int().nonnegative(),
  /** 世界入口的 worldmigrator.id（仅地上洞口/洞穴楼梯有值） */
  portalId: z.string().min(1).max(80).nullable().optional(),
  /** 同组互通标识（当前用于虫洞 1:1 互通连线高亮） */
  pairGroup: z.string().min(1).max(32).nullable().optional(),
})
export type MapLandmarkPointDto = z.infer<typeof mapLandmarkPointSchema>

/**
 * 图例项：这张图上真实出现过的地形类别或地标类别。
 *
 * 颜色由服务端给出（与画在 PNG 上的一致），前端只负责铺成色块或映射手绘图标。
 */
export const mapLegendEntrySchema = z.object({
  /** 稳定标识：`terrain:<地块ID>` 或 `landmark:<分类键>` */
  key: z.string().min(1).max(64),
  kind: z.enum(['terrain', 'landmark']),
  /** 中文名；面板没收录的地块会用游戏报回来的官方名，并带「未收录」字样 */
  label: z.string().min(1).max(32),
  /** `#rrggbb` */
  color: z.string().regex(/^#[0-9a-f]{6}$/),
  /** 地标的标记形状（兼容旧图例）；地形项为 null */
  shape: z.enum(['circle', 'square', 'diamond']).nullable(),
  count: z.number().int().nonnegative(),
  /** 地形项占全部格子的比例；地标没有这项，为 null */
  ratio: z.number().min(0).max(1).nullable(),
  /** 地形项：这个地块有没有收录配色。为 false 时界面要标出来，提示补色板 */
  known: z.boolean(),
  /** 地标分组（旧缓存缺省） */
  category: mapLandmarkCategorySchema.optional(),
  /** 地标默认显隐层级（旧缓存缺省） */
  tier: mapLandmarkTierSchema.optional(),
  /** 默认勾选状态（旧缓存缺省） */
  defaultVisible: z.boolean().optional(),
})
export type MapLegendEntryDto = z.infer<typeof mapLegendEntrySchema>

/** 使用旧双世界 shard 或当前实例清单中的 worldId，两者互斥。 */
export const mapQuerySchema = z.object({
  instanceId: instanceIdSchema,
  shard: shardIdSchema.optional(), worldId: worldIdSchema.optional(),
}).refine(body => !!body.shard !== !!body.worldId, '请选择一个世界目标')
export type MapQuery = z.infer<typeof mapQuerySchema>

export const mapRefreshPayloadSchema = z.object({
  instanceId: instanceIdSchema,
  shard: shardIdSchema.optional(), worldId: worldIdSchema.optional(),
  /** 跳过新鲜度判断，强制重新导出 */
  force: z.boolean().optional(),
}).refine(body => !!body.shard !== !!body.worldId, '请选择一个世界目标')
export type MapRefreshPayload = z.infer<typeof mapRefreshPayloadSchema>

export const mapImageQuerySchema = mapQuerySchema
export type MapImageQuery = z.infer<typeof mapImageQuerySchema>

/**
 * 地图状态与元信息。
 *
 * `imagePath` 为 null 表示"现在没有可显示的图"，此时 `message` 必须给出人能看懂的原因
 *（实例没跑、世界还没生成、导出失败等），不允许出现"状态是 ready 但没图"这种自相矛盾。
 */
export const mapDtoSchema = z.object({
  instanceId: instanceIdSchema,
  shard: shardIdSchema.nullable(), worldId: worldIdSchema.optional(),
  status: mapStatusSchema,
  /** 出图时间（ISO）；没有图时为 null */
  exportedAt: z.string().nullable(),
  /** 取图的相对地址（前端拼 API 前缀）；没有图时为 null */
  imagePath: z.string().nullable(),
  /** 地形网格尺寸（格） */
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  /** 每格渲染成的像素数：图片实际像素 = width|height × renderScale */
  renderScale: z.number().int().positive().nullable(),
  /** 渲染版本：2 = 纯净地形底图 + 前端交互地标；1/缺失 = 旧版烤死地标图 */
  renderVersion: z.number().int().positive().optional(),
  /** 世界种子；游戏没记录时为 null */
  seed: z.string().nullable(),
  /** 图上标出的地标总数；没有图时为 null */
  landmarkCount: z.number().int().nonnegative().nullable(),
  /** 结构化地标点（v2 起提供；旧缓存为空数组） */
  landmarks: z.array(mapLandmarkPointSchema).optional(),
  /** 图例：图上真实出现过的地形与地标类别 */
  legend: z.array(mapLegendEntrySchema),
  /** 非零地块占比（0–1） */
  filledRatio: z.number().min(0).max(1).nullable(),
  /** 图有多旧（秒）；没有图时为 null。前端据此提示"建议重新生成" */
  ageSeconds: z.number().int().nonnegative().nullable(),
  /** 失败原因、跳过原因或提示；一切正常时为 null */
  message: z.string().nullable(),
})
export type MapDto = z.infer<typeof mapDtoSchema>
