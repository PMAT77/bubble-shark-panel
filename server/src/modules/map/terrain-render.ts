import { darken, mix, type Rgb } from './color'
import { createRgbImage, fillCircle, fillDiamond, fillRect, setPixel, type RgbImage } from './png'
import { DEFAULT_TILE_PALETTE, resolveTileColor } from './terrain-catalog'
import type { TileGrid } from './terrain-rle'

/**
 * 地形网格 → RGB 位图。
 *
 * 支持两种渲染风格：
 * - `classic`（默认，保持历史单测像素断言兼容）：放大平涂 + 统一边界描边 + 可选网格与地标。
 * - `native`（v2 交互地图底图使用）：贴合 DST 原生小地图的手绘水彩/木刻质感——
 *   分生物群系程序化地皮笔触、海面横波纹、陆海炭墨勾边 + 浅滩白浪岸线、外角柔化抗锯齿，
 *   且不烤死地标与网格（交给前端高清交互 SVG 层）。
 */

export type { Rgb }
export { DEFAULT_TILE_PALETTE }

export type TerrainRenderStyle = 'classic' | 'native'

export const LANDMARK_COLOR: Rgb = { r: 255, g: 64, b: 48 }
const MARK_RING_COLOR: Rgb = { r: 255, g: 255, b: 255 }
const GRID_COLOR: Rgb = { r: 128, g: 128, b: 128 }
const NATIVE_INK_COLOR: Rgb = { r: 20, g: 16, b: 12 }
const NATIVE_FOAM_COLOR: Rgb = { r: 168, g: 210, b: 224 }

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
  /** 游戏官方地块名映射（用于按官方名二级匹配色板） */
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

const VOID_TILES = new Set([0, 1, 65535])
const OCEAN_TILES = new Set([200, 201, 203, 204, 205, 207, 208])
const SHALLOW_TILES = new Set([202, 206])
const NON_WATER_HIGH_TILES = new Set([263, 264, 269, 272])
const FOREST_TILES = new Set([7, 30, 35])
const GRASS_TILES = new Set([5, 6, 36])
const DESERT_TILES = new Set([31, 42, 44, 257])
const MARSH_TILES = new Set([8, 17])
const ROCK_TILES = new Set([3, 13, 15, 16, 43, 45])
const FUNGUS_TILES = new Set([14, 24, 25, 46])

function isVoidTile(tile: number): boolean {
  return VOID_TILES.has(tile)
}

function isWaterTile(tile: number): boolean {
  return OCEAN_TILES.has(tile) || SHALLOW_TILES.has(tile) || (tile >= 261 && tile <= 288 && !NON_WATER_HIGH_TILES.has(tile))
}

function isLandTile(tile: number): boolean {
  return !isVoidTile(tile) && !isWaterTile(tile)
}

/**
 * 原版小地图程序化手绘像素着色：
 * 根据地块生物群系叠加克制的手绘纹理、纸面微噪与笔触，避免僵硬纯色块感。
 */
function shadeNativePixel(base: Rgb, tile: number, px: number, py: number): Rgb {
  const grain = (hash2d(px, py) - 0.5) * 7
  const macro = (valueNoise(px, py, 9) - 0.5) * 12

  if (isVoidTile(tile)) {
    // 暗雾纸底：极微细炭墨颗粒，与前端画布无缝融合
    return adjustLightness(base, grain * 0.45)
  }

  if (OCEAN_TILES.has(tile) || (tile >= 261 && tile <= 288 && !NON_WATER_HIGH_TILES.has(tile))) {
    // 海面：柔和水平水波短纹 + 深浅微起伏
    const wave = Math.sin(px * 0.24 + valueNoise(px, py, 14) * 5.2)
    const crest = (py % 6 === 0 && wave > 0.42) ? 7.5 : (py % 6 === 3 && wave < -0.5) ? -4.5 : 0
    return adjustLightness(base, macro * 0.55 + grain * 0.45 + crest)
  }

  if (SHALLOW_TILES.has(tile)) {
    const ripple = Math.sin((px + py * 0.4) * 0.32) > 0.62 ? 8 : 0
    return adjustLightness(base, macro * 0.5 + grain * 0.5 + ripple)
  }

  if (FOREST_TILES.has(tile)) {
    // 森林/落叶林：手绘树冠点描斑驳感
    const canopy = valueNoise(px, py, 4)
    const dapple = canopy > 0.66 ? 11 : canopy < 0.3 ? -12 : 0
    return adjustLightness(base, dapple + macro * 0.45 + grain * 0.7)
  }

  if (GRASS_TILES.has(tile)) {
    // 草地/草原：细腻竖向短草丝与温暖起伏
    const blade = (px % 4 === 0 && hash2d(px, py >> 1) > 0.7) ? 7 : 0
    return adjustLightness(base, macro * 0.75 + grain * 0.65 + blade)
  }

  if (DESERT_TILES.has(tile)) {
    // 沙漠/沙滩：柔和斜向沙丘细纹
    const dune = Math.sin((px * 0.35 + py * 0.18) + valueNoise(px, py, 12) * 2.5) * 6.5
    return adjustLightness(base, dune + macro * 0.45 + grain * 0.85)
  }

  if (MARSH_TILES.has(tile)) {
    // 沼泽/泥沼：暗斑水洼 + 斑驳枯泥点
    const puddle = valueNoise(px, py, 5)
    const shift = puddle < 0.28 ? -14 : puddle > 0.76 ? 8 : 0
    return adjustLightness(base, shift + grain * 0.9)
  }

  if (ROCK_TILES.has(tile)) {
    // 岩石/洞穴地面：碎石斜向肌理与粗砺颗粒
    const crack = ((px + py) % 7 === 0 && hash2d(px >> 1, py >> 1) > 0.62) ? -10 : 0
    return adjustLightness(base, macro * 0.6 + grain * 1.15 + crack)
  }

  if (FUNGUS_TILES.has(tile)) {
    // 洞穴荧光菌毯：细微菌落亮斑
    const spore = hash2d(px >> 1, py >> 1) > 0.86 ? 16 : 0
    return adjustLightness(base, macro * 0.65 + grain * 0.7 + spore)
  }

  if (tile === 2) {
    // 小路：卵石暖棕颗粒
    const pebble = ((px ^ py) & 1) === 0 ? 5 : -4
    return adjustLightness(base, pebble + grain * 0.8)
  }

  return adjustLightness(base, macro * 0.55 + grain * 0.7)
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
    palette: Record<number, Rgb>
    gameNames?: ReadonlyMap<number, string>
    scale: number
    lineWidth: number
  },
): void {
  const { width, height, tiles, palette, gameNames, scale, lineWidth } = input
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x
      const tile = tiles[index]!
      const edge = darken(resolveTileColor(tile, palette, gameNames?.get(tile)), OUTLINE_DARKEN)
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
    scale: number
  },
): void {
  const { width, height, tiles, scale } = input
  const tileAt = (tx: number, ty: number) => (tx < 0 || ty < 0 || tx >= width || ty >= height) ? 1 : tiles[ty * width + tx]!
  const coastWidth = Math.max(1, Math.min(2, Math.floor(scale / 2)))

  for (let ty = 0; ty < height; ty += 1) {
    for (let tx = 0; tx < width; tx += 1) {
      const tile = tiles[ty * width + tx]!
      const x0 = tx * scale
      const y0 = ty * scale
      const x1 = x0 + scale
      const y1 = y0 + scale

      const left = tileAt(tx - 1, ty)
      const right = tileAt(tx + 1, ty)
      const up = tileAt(tx, ty - 1)
      const down = tileAt(tx, ty + 1)

      if (isLandTile(tile)) {
        const lDrop = !isLandTile(left)
        const rDrop = !isLandTile(right)
        const uDrop = !isLandTile(up)
        const dDrop = !isLandTile(down)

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
      else if (isWaterTile(tile)) {
        // 靠岸海面轻浅白浪/海岸过渡
        if (isLandTile(left)) blendRect(image, x0, y0, x0 + coastWidth, y1, NATIVE_FOAM_COLOR, 0.36)
        if (isLandTile(right)) blendRect(image, x1 - coastWidth, y0, x1, y1, NATIVE_FOAM_COLOR, 0.36)
        if (isLandTile(up)) blendRect(image, x0, y0, x1, y0 + coastWidth, NATIVE_FOAM_COLOR, 0.36)
        if (isLandTile(down)) blendRect(image, x0, y1 - coastWidth, x1, y1, NATIVE_FOAM_COLOR, 0.36)

        // 深海/浅海交界柔化（轻微浅色混合）
        if (isWaterTile(right) && right !== tile) blendRect(image, x1 - 1, y0, x1, y1, NATIVE_INK_COLOR, 0.14)
        if (isWaterTile(down) && down !== tile) blendRect(image, x0, y1 - 1, x1, y1, NATIVE_INK_COLOR, 0.14)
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

  // 1) 地皮着色：native 风格启用分生物群系程序化手绘肌理，classic 保持纯平色块
  if (style === 'native' && scale >= 2) {
    for (let ty = 0; ty < height; ty += 1) {
      for (let tx = 0; tx < width; tx += 1) {
        const tile = renderTiles[ty * width + tx]!
        const base = resolveTileColor(tile, palette, gameNames?.get(tile))
        const px0 = tx * scale
        const py0 = ty * scale
        for (let dy = 0; dy < scale; dy += 1) {
          const py = py0 + dy
          for (let dx = 0; dx < scale; dx += 1) {
            const px = px0 + dx
            setPixel(image, px, py, shadeNativePixel(base, tile, px, py))
          }
        }
      }
    }
  }
  else {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const tile = renderTiles[y * width + x]!
        fillRect(
          image,
          x * scale,
          y * scale,
          (x + 1) * scale,
          (y + 1) * scale,
          resolveTileColor(tile, palette, gameNames?.get(tile)),
        )
      }
    }
  }

  // 2) 地块边界 / 原版海岸线
  if ((input.outline ?? true) && lineWidth > 0) {
    if (style === 'native') {
      drawNativeEdges(image, { width, height, tiles: renderTiles, scale })
    }
    else {
      drawTileOutlines(image, { width, height, tiles: renderTiles, palette, gameNames, scale, lineWidth })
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
