import { darken, mix, type Rgb } from './color'
import { createRgbImage, fillCircle, fillDiamond, fillRect, setPixel, type RgbImage } from './png'
import { DEFAULT_TILE_PALETTE, resolveTileMeta, type ResolvedTileMeta } from './terrain-catalog'
import type { TileGrid } from './terrain-rle'

/**
 * 地形网格 → RGB 位图。
 *
 * 支持两种渲染风格：
 * - `classic`（默认，保持历史单测像素断言兼容）：放大平涂 + 统一边界描边 + 可选网格与地标。
 * - `native`（v2 交互地图底图使用）：贴合 DST 原生小地图的手绘水彩/木刻质感——
 *   基于 `resolveTileMeta` 解析出的分类与地貌语义（不再硬编码数字 ID 区间），
 *   叠加分生物群系程序化地皮笔触、宏观水彩起伏、海面横波纹、陆海炭墨勾边 + 浅滩白浪岸线、
 *   外角柔化抗锯齿，且不烤死地标与网格（交给前端高清交互 SVG 层）。
 */

export type { Rgb }
export { DEFAULT_TILE_PALETTE }

export type TerrainRenderStyle = 'classic' | 'native'

export const LANDMARK_COLOR: Rgb = { r: 255, g: 64, b: 48 }
const MARK_RING_COLOR: Rgb = { r: 255, g: 255, b: 255 }
const GRID_COLOR: Rgb = { r: 128, g: 128, b: 128 }
const NATIVE_INK_COLOR: Rgb = { r: 20, g: 16, b: 12 }
const NATIVE_FOAM_COLOR: Rgb = { r: 168, g: 202, b: 210 }

const GRID_BLEND_RATIO = 0.35
const OUTLINE_DARKEN = 0.35

export const DEFAULT_RENDER_SCALE = 3
export const MAX_RENDER_SCALE = 6
export const DEFAULT_GRID_STEP = 50

export type MarkShape = 'circle' | 'square' | 'diamond'

export interface MapLandmark {
  key: string
  x: number
  z: number
  color?: Rgb
  shape?: MarkShape
}

export interface WorldToTileTransform {
  unitsPerTile: number
}

export const DEFAULT_WORLD_TO_TILE: WorldToTileTransform = {
  unitsPerTile: 4,
}

export function worldToTile(
  x: number,
  z: number,
  width: number,
  height: number,
  transform: WorldToTileTransform = DEFAULT_WORLD_TO_TILE,
): { tileX: number, tileZ: number } {
  const perTile = transform.unitsPerTile > 0 ? transform.unitsPerTile : DEFAULT_WORLD_TO_TILE.unitsPerTile
  return {
    tileX: Math.floor(x / perTile + width / 2),
    tileZ: Math.floor(z / perTile + height / 2),
  }
}

export interface RenderTerrainInput {
  width: number
  height: number
  tiles: TileGrid
  landmarks?: MapLandmark[]
  palette?: Record<number, Rgb>
  /** 游戏官方地块名映射（用于按官方名优先识别与语义兜底） */
  gameNames?: ReadonlyMap<number, string>
  transform?: WorldToTileTransform
  /** 每格像素数，默认 3，钳制 1–6 */
  scale?: number
  /** 地块边界描边，默认 true */
  outline?: boolean
  /** 坐标网格间隔（格）；0 或负数关闭，默认 50 */
  gridStep?: number
  /** 标记半径（像素） */
  markRadius?: number
  /** 是否把地标烤进 PNG；v2 交互地图传 false 输出纯净底图 */
  drawLandmarks?: boolean
  /** 渲染风格：classic（兼容旧单测）或 native（原版小地图手绘质感） */
  style?: TerrainRenderStyle
  /** 是否按 DST 右手俯视坐标系水平翻转 X 轴（+X 朝左）；默认 false 保持单测兼容 */
  flipX?: boolean
}

function clampScale(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_RENDER_SCALE
  }
  return Math.min(MAX_RENDER_SCALE, Math.max(1, Math.round(value)))
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)))
}

function adjustLightness(color: Rgb, delta: number): Rgb {
  return {
    r: clampByte(color.r + delta),
    g: clampByte(color.g + delta),
    b: clampByte(color.b + delta),
  }
}

function lineWidthFor(scale: number): number {
  return scale < 2 ? 0 : Math.max(1, Math.round(scale / 2))
}

/** 确定性 2D 整数哈希（0..1），确保同一世界每次导出像素完全一致 */
function hash2d(x: number, y: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263)
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295
}

/** 轻量 2D 平滑值噪点（用于柔和有机笔触与纸张颗粒） */
function valueNoise(x: number, y: number, cell: number): number {
  const gx = Math.floor(x / cell)
  const gy = Math.floor(y / cell)
  const fx = (x - gx * cell) / cell
  const fy = (y - gy * cell) / cell
  const u = fx * fx * (3 - 2 * fx)
  const v = fy * fy * (3 - 2 * fy)
  const n00 = hash2d(gx, gy)
  const n10 = hash2d(gx + 1, gy)
  const n01 = hash2d(gx, gy + 1)
  const n11 = hash2d(gx + 1, gy + 1)
  const top = n00 + (n10 - n00) * u
  const bottom = n01 + (n11 - n01) * u
  return top + (bottom - top) * v
}

function isVoidMeta(meta: ResolvedTileMeta): boolean {
  return meta.biome === 'void'
}

function isWaterMeta(meta: ResolvedTileMeta): boolean {
  return meta.category === 'ocean' || meta.biome === 'shallow'
}

function isLandMeta(meta: ResolvedTileMeta): boolean {
  return !isVoidMeta(meta) && !isWaterMeta(meta)
}

function buildTileMetaMap(
  tiles: TileGrid,
  palette: Record<number, Rgb>,
  gameNames?: ReadonlyMap<number, string>,
): Map<number, ResolvedTileMeta> {
  const metaMap = new Map<number, ResolvedTileMeta>()
  for (let i = 0; i < tiles.length; i += 1) {
    const tile = tiles[i]!
    if (!metaMap.has(tile)) {
      metaMap.set(tile, resolveTileMeta(tile, gameNames?.get(tile), palette))
    }
  }
  return metaMap
}

/**
 * 原版小地图程序化手绘像素着色：
 * 根据地块地貌语义叠加克制的手绘纹理、宏观水彩起伏与纸面微噪，
 * 确保 527×527 / 705×705 大图在缩略状态下仍保留复古手绘层次。
 */
function shadeNativePixel(base: Rgb, meta: ResolvedTileMeta, px: number, py: number): Rgb {
  const grain = (hash2d(px, py) - 0.5) * 7
  const macro = (valueNoise(px, py, 9) - 0.5) * 12

  if (isVoidMeta(meta)) {
    // 暖炭墨暗雾纸底：极微细颗粒，与前端画布无缝融合
    return adjustLightness(base, grain * 0.4)
  }

  const broad = (valueNoise(px, py, 24) - 0.5) * 14

  switch (meta.biome) {
    case 'ocean': {
      const wave = Math.sin(px * 0.24 + valueNoise(px, py, 14) * 5.2)
      const crest = (py % 6 === 0 && wave > 0.42) ? 7.5 : (py % 6 === 3 && wave < -0.5) ? -4.5 : 0
      return adjustLightness(base, broad * 0.45 + macro * 0.55 + grain * 0.45 + crest)
    }
    case 'shallow': {
      const ripple = Math.sin((px + py * 0.4) * 0.32) > 0.62 ? 8 : 0
      return adjustLightness(base, broad * 0.5 + macro * 0.5 + grain * 0.5 + ripple)
    }
    case 'forest': {
      const canopy = valueNoise(px, py, 4)
      const dapple = canopy > 0.66 ? 11 : canopy < 0.3 ? -12 : 0
      return adjustLightness(base, broad * 0.65 + dapple + macro * 0.45 + grain * 0.7)
    }
    case 'grass': {
      const blade = (px % 4 === 0 && hash2d(px, py >> 1) > 0.7) ? 7 : 0
      return adjustLightness(base, broad * 0.7 + macro * 0.75 + grain * 0.65 + blade)
    }
    case 'desert':
    case 'shore': {
      const dune = Math.sin((px * 0.35 + py * 0.18) + valueNoise(px, py, 12) * 2.5) * 6.5
      return adjustLightness(base, broad * 0.55 + dune + macro * 0.45 + grain * 0.85)
    }
    case 'marsh': {
      const puddle = valueNoise(px, py, 5)
      const shift = puddle < 0.28 ? -14 : puddle > 0.76 ? 8 : 0
      return adjustLightness(base, broad * 0.55 + shift + grain * 0.9)
    }
    case 'rock': {
      const crack = ((px + py) % 7 === 0 && hash2d(px >> 1, py >> 1) > 0.62) ? -10 : 0
      return adjustLightness(base, broad * 0.6 + macro * 0.6 + grain * 1.15 + crack)
    }
    case 'fungus': {
      const spore = hash2d(px >> 1, py >> 1) > 0.86 ? 16 : 0
      return adjustLightness(base, broad * 0.55 + macro * 0.65 + grain * 0.7 + spore)
    }
    case 'volcano': {
      // 粗砺焦岩颗粒 + 偶尔出现的暗红微暖熔岩裂纹
      const ridge = valueNoise(px, py, 6)
      const fissure = ridge < 0.22 && hash2d(px >> 1, py >> 1) > 0.55
      const delta = broad * 0.65 + macro * 0.5 + grain * 1.15 + (ridge > 0.72 ? 8 : ridge < 0.25 ? -9 : 0)
      const shaded = adjustLightness(base, delta)
      if (!fissure) return shaded
      return {
        r: clampByte(shaded.r + 18),
        g: clampByte(shaded.g - 4),
        b: clampByte(shaded.b - 6),
      }
    }
    case 'underwater': {
      // 深海柔和暗波影 + 细沙颗粒
      const caustic = Math.sin(px * 0.18 + py * 0.12 + valueNoise(px, py, 10) * 3.8) > 0.72 ? 7 : 0
      return adjustLightness(base, broad * 0.6 + macro * 0.5 + grain * 0.75 + caustic)
    }
    case 'snow': {
      const glint = hash2d(px, py) > 0.94 ? 9 : 0
      return adjustLightness(base, broad * 0.45 + macro * 0.4 + grain * 0.5 + glint)
    }
    case 'road': {
      const pebble = ((px ^ py) & 1) === 0 ? 5 : -4
      return adjustLightness(base, broad * 0.45 + pebble + grain * 0.8)
    }
    case 'floor': {
      const seam = (px % 6 === 0 || py % 6 === 0) ? -5 : 2
      return adjustLightness(base, broad * 0.4 + macro * 0.35 + grain * 0.55 + seam)
    }
    default:
      return adjustLightness(base, broad * 0.5 + macro * 0.55 + grain * 0.7)
  }
}

function getPixelRgb(image: RgbImage, x: number, y: number): Rgb {
  const offset = (y * image.width + x) * 3
  return {
    r: image.pixels[offset]!,
    g: image.pixels[offset + 1]!,
    b: image.pixels[offset + 2]!,
  }
}

function blendPixel(image: RgbImage, x: number, y: number, overlay: Rgb, ratio: number): void {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) {
    return
  }
  setPixel(image, x, y, mix(getPixelRgb(image, x, y), overlay, ratio))
}

function blendRect(
  image: RgbImage,
  left: number,
  top: number,
  right: number,
  bottom: number,
  overlay: Rgb,
  ratio: number,
): void {
  const x0 = Math.max(0, Math.floor(left))
  const y0 = Math.max(0, Math.floor(top))
  const x1 = Math.min(image.width, Math.ceil(right))
  const y1 = Math.min(image.height, Math.ceil(bottom))
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      blendPixel(image, x, y, overlay, ratio)
    }
  }
}

function drawTileOutlines(
  image: RgbImage,
  input: {
    width: number
    height: number
    tiles: TileGrid
    tileMetaMap: ReadonlyMap<number, ResolvedTileMeta>
    scale: number
    lineWidth: number
  },
): void {
  const { width, height, tiles, tileMetaMap, scale, lineWidth } = input
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x
      const tile = tiles[index]!
      const edge = darken(tileMetaMap.get(tile)!.color, OUTLINE_DARKEN)
      if (x + 1 < width && tiles[index + 1] !== tile) {
        fillRect(image, (x + 1) * scale - lineWidth, y * scale, (x + 1) * scale, (y + 1) * scale, edge)
      }
      if (y + 1 < height && tiles[index + width] !== tile) {
        fillRect(image, x * scale, (y + 1) * scale - lineWidth, (x + 1) * scale, (y + 1) * scale, edge)
      }
    }
  }
}

/**
 * 原版小地图风格海岸线、崖边与群系柔和过渡：
 * 1. 陆海 / 陆渊交界：陆地边缘炭墨勾边 + 靠岸海面浅青白浪花晕染；
 * 2. 陆地外角抗锯齿柔化，消除生硬阶梯感；
 * 3. 不同陆地群系之间做克制的水彩晕染式柔和边界。
 */
function drawNativeEdges(
  image: RgbImage,
  input: {
    width: number
    height: number
    tiles: TileGrid
    tileMetaMap: ReadonlyMap<number, ResolvedTileMeta>
    scale: number
  },
): void {
  const { width, height, tiles, tileMetaMap, scale } = input
  const voidFallback: ResolvedTileMeta = { known: true, label: '', category: 'special', biome: 'void', color: NATIVE_INK_COLOR }
  const metaAt = (tx: number, ty: number): ResolvedTileMeta =>
    (tx < 0 || ty < 0 || tx >= width || ty >= height) ? voidFallback : tileMetaMap.get(tiles[ty * width + tx]!)!
  const tileAt = (tx: number, ty: number) => (tx < 0 || ty < 0 || tx >= width || ty >= height) ? 1 : tiles[ty * width + tx]!
  const coastWidth = Math.max(1, Math.min(2, Math.floor(scale / 2)))

  for (let ty = 0; ty < height; ty += 1) {
    for (let tx = 0; tx < width; tx += 1) {
      const tile = tiles[ty * width + tx]!
      const meta = tileMetaMap.get(tile)!
      const x0 = tx * scale
      const y0 = ty * scale
      const x1 = x0 + scale
      const y1 = y0 + scale

      const leftMeta = metaAt(tx - 1, ty)
      const rightMeta = metaAt(tx + 1, ty)
      const upMeta = metaAt(tx, ty - 1)
      const downMeta = metaAt(tx, ty + 1)
      const right = tileAt(tx + 1, ty)
      const down = tileAt(tx, ty + 1)

      if (isLandMeta(meta)) {
        const lDrop = !isLandMeta(leftMeta)
        const rDrop = !isLandMeta(rightMeta)
        const uDrop = !isLandMeta(upMeta)
        const dDrop = !isLandMeta(downMeta)

        // 陆地临海/临渊炭墨勾边
        if (lDrop) blendRect(image, x0, y0, x0 + coastWidth, y1, NATIVE_INK_COLOR, 0.56)
        if (rDrop) blendRect(image, x1 - coastWidth, y0, x1, y1, NATIVE_INK_COLOR, 0.56)
        if (uDrop) blendRect(image, x0, y0, x1, y0 + coastWidth, NATIVE_INK_COLOR, 0.56)
        if (dDrop) blendRect(image, x0, y1 - coastWidth, x1, y1, NATIVE_INK_COLOR, 0.56)

        // 外角柔化：减少像素方角锯齿
        if (scale >= 3) {
          if (uDrop && lDrop) blendPixel(image, x0, y0, getPixelRgb(image, Math.max(0, x0 - 1), y0), 0.72)
          if (uDrop && rDrop) blendPixel(image, x1 - 1, y0, getPixelRgb(image, Math.min(image.width - 1, x1), y0), 0.72)
          if (dDrop && lDrop) blendPixel(image, x0, y1 - 1, getPixelRgb(image, Math.max(0, x0 - 1), y1 - 1), 0.72)
          if (dDrop && rDrop) blendPixel(image, x1 - 1, y1 - 1, getPixelRgb(image, Math.min(image.width - 1, x1), y1 - 1), 0.72)
        }

        // 不同陆地群系之间的柔和暗边（非硬格子线）
        if (!rDrop && right !== tile) blendRect(image, x1 - 1, y0, x1, y1, NATIVE_INK_COLOR, 0.22)
        if (!dDrop && down !== tile) blendRect(image, x0, y1 - 1, x1, y1, NATIVE_INK_COLOR, 0.22)
      }
      else if (isWaterMeta(meta)) {
        // 靠岸海面轻浅白浪/海岸过渡
        if (isLandMeta(leftMeta)) blendRect(image, x0, y0, x0 + coastWidth, y1, NATIVE_FOAM_COLOR, 0.36)
        if (isLandMeta(rightMeta)) blendRect(image, x1 - coastWidth, y0, x1, y1, NATIVE_FOAM_COLOR, 0.36)
        if (isLandMeta(upMeta)) blendRect(image, x0, y0, x1, y0 + coastWidth, NATIVE_FOAM_COLOR, 0.36)
        if (isLandMeta(downMeta)) blendRect(image, x0, y1 - coastWidth, x1, y1, NATIVE_FOAM_COLOR, 0.36)

        // 深海/浅海交界柔化
        if (isWaterMeta(rightMeta) && right !== tile) blendRect(image, x1 - 1, y0, x1, y1, NATIVE_INK_COLOR, 0.14)
        if (isWaterMeta(downMeta) && down !== tile) blendRect(image, x0, y1 - 1, x1, y1, NATIVE_INK_COLOR, 0.14)
      }
    }
  }
}

function drawGrid(image: RgbImage, input: { width: number, height: number, scale: number, step: number, lineWidth: number }): void {
  const { width, height, scale, step, lineWidth } = input
  for (let tileX = step; tileX < width; tileX += step) {
    blendRect(image, tileX * scale - lineWidth, 0, tileX * scale, height * scale, GRID_COLOR, GRID_BLEND_RATIO)
  }
  for (let tileZ = step; tileZ < height; tileZ += step) {
    blendRect(image, 0, tileZ * scale - lineWidth, width * scale, tileZ * scale, GRID_COLOR, GRID_BLEND_RATIO)
  }
}

function drawMark(
  image: RgbImage,
  shape: MarkShape,
  centerX: number,
  centerY: number,
  radius: number,
  color: Rgb,
): void {
  const paint = (r: number, paintColor: Rgb) => {
    if (shape === 'square') {
      fillRect(image, centerX - r, centerY - r, centerX + r + 1, centerY + r + 1, paintColor)
      return
    }
    if (shape === 'diamond') {
      fillDiamond(image, centerX, centerY, r, paintColor)
      return
    }
    fillCircle(image, centerX, centerY, r, paintColor)
  }
  paint(radius + 1, MARK_RING_COLOR)
  paint(radius, color)
}

/** 渲染地形图：输出尺寸为 `width*scale × height*scale` */
export function renderTerrain(input: RenderTerrainInput): RgbImage {
  const { width, height, tiles } = input
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`地形尺寸非法：${width}x${height}`)
  }
  if (tiles.length !== width * height) {
    throw new Error(`地形数据长度不符：期望 ${width * height}，实际 ${tiles.length}`)
  }
  const palette = input.palette ?? DEFAULT_TILE_PALETTE
  const gameNames = input.gameNames
  const transform = input.transform ?? DEFAULT_WORLD_TO_TILE
  const scale = clampScale(input.scale ?? DEFAULT_RENDER_SCALE)
  const style = input.style ?? 'classic'
  const flipX = Boolean(input.flipX)
  const lineWidth = lineWidthFor(scale)
  const image = createRgbImage(width * scale, height * scale)

  let renderTiles = tiles
  if (flipX) {
    const flipped = new Uint16Array(tiles.length)
    for (let ty = 0; ty < height; ty += 1) {
      const rowOffset = ty * width
      for (let tx = 0; tx < width; tx += 1) {
        flipped[rowOffset + (width - 1 - tx)] = tiles[rowOffset + tx]!
      }
    }
    renderTiles = flipped
  }

  const tileMetaMap = buildTileMetaMap(renderTiles, palette, gameNames)

  // 1) 地皮着色：native 风格启用分生物群系程序化手绘肌理，classic 保持纯平色块
  if (style === 'native' && scale >= 2) {
    for (let ty = 0; ty < height; ty += 1) {
      for (let tx = 0; tx < width; tx += 1) {
        const meta = tileMetaMap.get(renderTiles[ty * width + tx]!)!
        const px0 = tx * scale
        const py0 = ty * scale
        for (let dy = 0; dy < scale; dy += 1) {
          const py = py0 + dy
          for (let dx = 0; dx < scale; dx += 1) {
            const px = px0 + dx
            setPixel(image, px, py, shadeNativePixel(meta.color, meta, px, py))
          }
        }
      }
    }
  }
  else {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const meta = tileMetaMap.get(renderTiles[y * width + x]!)!
        fillRect(
          image,
          x * scale,
          y * scale,
          (x + 1) * scale,
          (y + 1) * scale,
          meta.color,
        )
      }
    }
  }

  // 2) 地块边界 / 原版海岸线
  if ((input.outline ?? true) && lineWidth > 0) {
    if (style === 'native') {
      drawNativeEdges(image, { width, height, tiles: renderTiles, tileMetaMap, scale })
    }
    else {
      drawTileOutlines(image, { width, height, tiles: renderTiles, tileMetaMap, scale, lineWidth })
    }
  }

  // 3) 坐标网格（v2 底图默认传 0，由前端按需叠层绘制）
  const gridStep = Math.floor(input.gridStep ?? DEFAULT_GRID_STEP)
  if (gridStep > 0 && lineWidth > 0) {
    drawGrid(image, { width, height, scale, step: gridStep, lineWidth })
  }

  // 4) 地标（v2 纯净底图传 drawLandmarks: false；旧模式/单测保持绘制）
  if (input.drawLandmarks ?? true) {
    const markRadius = Math.max(3, Math.round(input.markRadius ?? scale * 2))
    for (const landmark of input.landmarks ?? []) {
      const { tileX, tileZ } = worldToTile(landmark.x, landmark.z, width, height, transform)
      if (tileX < 0 || tileZ < 0 || tileX >= width || tileZ >= height) {
        continue
      }
      const renderTileX = flipX ? (width - 1 - tileX) : tileX
      const centerX = renderTileX * scale + (scale - 1) / 2
      const centerY = tileZ * scale + (scale - 1) / 2
      drawMark(image, landmark.shape ?? 'circle', centerX, centerY, markRadius, landmark.color ?? LANDMARK_COLOR)
    }
  }

  return image
}
