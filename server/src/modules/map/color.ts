/**
 * 颜色小工具。
 *
 * 单独成文件，是为了让「只有数据的色板目录」（`terrain-catalog.ts`）与「只有绘制的渲染器」
 * （`terrain-render.ts`）都不必为对方负责：目录要能查到颜色，渲染要能把颜色调暗、转成
 * CSS 用的十六进制，两者都只需要这几个纯函数。
 */

export interface Rgb {
  r: number
  g: number
  b: number
}

/** 地貌语义色调：供未收录 Mod 地块按名称语义落入 DST 低饱和复古色系 */
export type TileSemanticTone =
  | 'ocean'
  | 'shallow'
  | 'shore'
  | 'forest'
  | 'grass'
  | 'desert'
  | 'marsh'
  | 'rock'
  | 'fungus'
  | 'volcano'
  | 'snow'
  | 'underwater'
  | 'road'
  | 'floor'

/** 线性混合：`t=0` 取 `a`，`t=1` 取 `b`；`t` 会被钳到 0–1 */
export function mix(a: Rgb, b: Rgb, t: number): Rgb {
  const ratio = Math.min(1, Math.max(0, t))
  return {
    r: Math.round(a.r + (b.r - a.r) * ratio),
    g: Math.round(a.g + (b.g - a.g) * ratio),
    b: Math.round(a.b + (b.b - a.b) * ratio),
  }
}

/** 调暗：`amount=0` 原色，`amount=1` 全黑 */
export function darken(color: Rgb, amount: number): Rgb {
  return mix(color, { r: 0, g: 0, b: 0 }, amount)
}

/** 转 `#rrggbb`；图例要把颜色直接交给 CSS，必须带前导零 */
export function toHexColor(color: Rgb): string {
  const part = (value: number) => Math.min(255, Math.max(0, Math.round(value))).toString(16).padStart(2, '0')
  return `#${part(color.r)}${part(color.g)}${part(color.b)}`
}

/**
 * HSL → RGB。
 *
 * 只有"给没收录的地块派生一个颜色"这一处用它，所以不做色域映射之类的高级处理，
 * 按标准公式算就行。
 */
function hslToRgb(hue: number, saturation: number, lightness: number): Rgb {
  const c = (1 - Math.abs(2 * lightness - 1)) * saturation
  const h = ((hue % 360) + 360) % 360 / 60
  const x = c * (1 - Math.abs((h % 2) - 1))
  const [r1, g1, b1] = h < 1
    ? [c, x, 0]
    : h < 2
      ? [x, c, 0]
      : h < 3
        ? [0, c, x]
        : h < 4
          ? [0, x, c]
          : h < 5
            ? [x, 0, c]
            : [c, 0, x]
  const m = lightness - c / 2
  return {
    r: Math.round((r1 + m) * 255),
    g: Math.round((g1 + m) * 255),
    b: Math.round((b1 + m) * 255),
  }
}

/** DST 原版手绘复古低饱和语义基调表 */
export const SEMANTIC_TILE_TINTS: Record<TileSemanticTone, { hue: number, saturation: number, lightness: number }> = {
  ocean: { hue: 202, saturation: 0.36, lightness: 0.25 },
  shallow: { hue: 188, saturation: 0.30, lightness: 0.36 },
  shore: { hue: 40, saturation: 0.26, lightness: 0.50 },
  forest: { hue: 112, saturation: 0.26, lightness: 0.27 },
  grass: { hue: 86, saturation: 0.28, lightness: 0.38 },
  desert: { hue: 36, saturation: 0.28, lightness: 0.46 },
  marsh: { hue: 98, saturation: 0.14, lightness: 0.29 },
  rock: { hue: 34, saturation: 0.08, lightness: 0.36 },
  fungus: { hue: 210, saturation: 0.24, lightness: 0.38 },
  volcano: { hue: 14, saturation: 0.26, lightness: 0.27 },
  snow: { hue: 204, saturation: 0.20, lightness: 0.64 },
  underwater: { hue: 176, saturation: 0.22, lightness: 0.33 },
  road: { hue: 34, saturation: 0.20, lightness: 0.44 },
  floor: { hue: 30, saturation: 0.16, lightness: 0.38 },
}

/**
 * 地块 ID 段的类别基调。
 *
 * 用途只有一个：**未收录地块的派生色按它所属的色系走**，而不是自由散色相。
 * **257–288 这一段必须拆成两截**：257 猴岛沙滩偏黄，264 浮冰偏蓝。
 */
export const TILE_TINTS: readonly { from: number, to: number, hue: number, saturation: number, lightness: number, tone: string }[] = [
  { from: 200, to: 256, hue: 204, saturation: 0.42, lightness: 0.30, tone: '海洋' },
  { from: 257, to: 260, hue: 38, saturation: 0.30, lightness: 0.56, tone: '沙滩' },
  { from: 261, to: 288, hue: 202, saturation: 0.30, lightness: 0.42, tone: '海洋（新增段）' },
]

/** 给未收录地块挑一个类别基调；落在所有区段之外时返回 null */
function tileTintFor(id: number): { hue: number, saturation: number, lightness: number } | null {
  const tint = TILE_TINTS.find(item => id >= item.from && id <= item.to)
  return tint ? { hue: tint.hue, saturation: tint.saturation, lightness: tint.lightness } : null
}

/**
 * 未收录地块的派生色。
 *
 * 优先级：
 * 1. 传入了 `semanticTone` → 在对应 DST 复古低饱和基调上做黄金角小幅色相偏移（±18°）与微幅明度偏移（±0.03）；
 * 2. 落在 `TILE_TINTS` ID 段 → 在该段基调上做 ±26° 色相偏移，兼容既有海洋/沙滩区段；
 * 3. 其余无语义线索冷门 ID → 按黄金角散色相，但压回低饱和复古暗暖色域，避免高亮荧光糖果色。
 */
export function deriveTileColor(id: number, semanticTone?: TileSemanticTone | null): Rgb {
  if (semanticTone) {
    const base = SEMANTIC_TILE_TINTS[semanticTone]
    const hueOffset = ((((Math.abs(id) * 137.508) % 36) + 18) % 36) - 18
    const lightOffset = (((Math.abs(id) * 31) % 7) - 3) * 0.01
    return hslToRgb(base.hue + hueOffset, base.saturation, base.lightness + lightOffset)
  }
  const tint = tileTintFor(id)
  if (tint) {
    // 偏移量取 ±26 度以内：够让同类里的两三个地块分得开，又不足以跨出色系
    const offset = ((((Math.abs(id) * 137.508) % 52) + 26) % 52) - 26
    return hslToRgb(tint.hue + offset, tint.saturation, tint.lightness)
  }
  const hue = (Math.abs(id) * 137.508) % 360
  return hslToRgb(hue, 0.22, 0.34)
}
