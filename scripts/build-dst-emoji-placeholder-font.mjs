/**
 * 零依赖构建 100% 开源免费的「饥荒 Emoji 彩色矢量占位字体」(WOFF 1.0)。
 *
 * 技术选型：
 * - 使用 TrueType (`glyf`) + `COLR` v0 + `CPAL` + `cmap` Format 12 补充平面映射，
 *   全平台浏览器（Chrome / Edge / Firefox / Safari / Electron）原生彩色渲染。
 * - 严格只映射饥荒（DST）私有区码位 U+F0000–U+F003F，绝不触碰任何常规 ASCII 或中文码位。
 * - 后续取得社区原版 `Dst Emoji.ttf` 授权后，可执行 `scripts/install-dst-emoji-font.mjs` 单文件无痛替换。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const DEFAULT_OUT_PATH = path.join(repoRoot, 'src/assets/fonts/dst-emoji.woff')

const UNITS_PER_EM = 1000
const ASCENDER = 880
const DESCENDER = -120
const TARGET_ICON_SIZE = 900
const TARGET_CENTER_X = 500
const TARGET_CENTER_Y = 380

/** CPAL 调色板（#RRGGBB 或 #RRGGBBAA） */
const PALETTE = [
  '#E8923A', // 0: 琥珀橙（火/篝火/火把/烹饪）
  '#F5B36B', // 1: 浅金橙（高光/肉丸）
  '#D94E4E', // 2: 饥荒红（红心/红宝石/大肉/攻击）
  '#F2C94C', // 3: 黄金黄（金块/灯泡/猪王冠/奖杯）
  '#55C77A', // 4: 生机绿（浆果丛/植物/切斯特绿/回复）
  '#56CCF2', // 5: 冰晶蓝（科学机器/炼金/盐/水）
  '#9B51E0', // 6: 暗影紫（暗影操控器/紫宝石/虫洞）
  '#8C6239', // 7: 木质棕（箱子/切斯特/牛/便便/背包）
  '#D8CFC4', // 8: 骨瓷白（幽灵/骷髅/墓碑/蛛网/蛋白）
  '#4A423B', // 9: 铁炭灰（锅/锤子/武器/工具描边）
  '#F4A7B9', // 10: 猪猪粉（猪人）
  '#FF8A3D', // 11: 胡萝卜橙
]

function hexToBgra(hex) {
  const clean = hex.replace('#', '')
  const r = Number.parseInt(clean.slice(0, 2), 16)
  const g = Number.parseInt(clean.slice(2, 4), 16)
  const b = Number.parseInt(clean.slice(4, 6), 16)
  const a = clean.length >= 8 ? Number.parseInt(clean.slice(6, 8), 16) : 255
  return [b, g, r, a]
}

function signedArea2(pts) {
  let sum = 0
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i]
    const [x2, y2] = pts[(i + 1) % pts.length]
    sum += x1 * y2 - x2 * y1
  }
  return sum
}

/** TrueType 外轮廓要求顺时针（+Y 向上坐标系下有向面积 < 0） */
function cw(pts) {
  const rounded = pts.map(([x, y]) => [Math.round(x), Math.round(y)])
  return signedArea2(rounded) > 0 ? [...rounded].reverse() : rounded
}

/** 内孔要求逆时针（有向面积 > 0） */
function ccw(pts) {
  const rounded = pts.map(([x, y]) => [Math.round(x), Math.round(y)])
  return signedArea2(rounded) < 0 ? [...rounded].reverse() : rounded
}

function rect(x1, y1, x2, y2) {
  return cw([[x1, y1], [x1, y2], [x2, y2], [x2, y1]])
}

function diamond(cx, cy, rx, ry = rx) {
  return cw([[cx, cy + ry], [cx + rx, cy], [cx, cy - ry], [cx - rx, cy]])
}

function circle(cx, cy, r, steps = 14) {
  const pts = []
  for (let i = 0; i < steps; i++) {
    const angle = (Math.PI * 2 * i) / steps
    pts.push([cx + Math.cos(angle) * r, cy - Math.sin(angle) * r])
  }
  return cw(pts)
}

function ring(cx, cy, outerR, innerR, steps = 14) {
  return [circle(cx, cy, outerR, steps), ccw(circle(cx, cy, innerR, steps))]
}

function triangle(x1, y1, x2, y2, x3, y3) {
  return cw([[x1, y1], [x2, y2], [x3, y3]])
}

/** 将单个图标的全部矢量图层按联合包围盒等比放大到统一视觉尺寸并居中 */
function normalizeIconLayers(layers) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const layer of layers) {
    for (const contour of layer.contours) {
      for (const [x, y] of contour) {
        if (x < minX) minX = x
        if (y < minY) minY = y
        if (x > maxX) maxX = x
        if (y > maxY) maxY = y
      }
    }
  }
  const span = Math.max(maxX - minX, maxY - minY)
  if (!Number.isFinite(span) || span <= 0) {
    return layers
  }
  const scale = TARGET_ICON_SIZE / span
  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  return layers.map(layer => ({
    ...layer,
    contours: layer.contours.map(contour => contour.map(([x, y]) => [
      Math.max(0, Math.min(UNITS_PER_EM, Math.round((x - cx) * scale + TARGET_CENTER_X))),
      Math.max(DESCENDER, Math.min(ASCENDER, Math.round((y - cy) * scale + TARGET_CENTER_Y))),
    ])),
  }))
}

/** 根据图元类型生成若干图层的矢量轮廓 */
function buildIconLayers(codePoint) {
  // 图层格式: Array<{ colorIndex: number, contours: Array<Array<[number, number]>> }>
  switch (codePoint) {
    case 0xF0000: // 魔法骷髅 Arcane
      return [
        { colorIndex: 6, contours: [circle(500, 410, 320, 14)] },
        { colorIndex: 8, contours: [circle(500, 465, 210, 14), rect(380, 160, 620, 350)] },
        { colorIndex: 6, contours: [circle(420, 475, 48, 10), circle(580, 475, 48, 10), rect(430, 160, 465, 255), rect(535, 160, 570, 255)] },
      ]
    case 0xF0001: // 皮弗娄牛 Beefalo
      return [
        { colorIndex: 7, contours: [circle(500, 360, 270, 14), rect(350, 80, 430, 240), rect(570, 80, 650, 240)] },
        { colorIndex: 8, contours: [cw([[260, 480], [170, 650], [270, 690], [340, 560]]), cw([[740, 480], [830, 650], [730, 690], [660, 560]])] },
        { colorIndex: 9, contours: [circle(420, 400, 42, 10), circle(580, 400, 42, 10)] },
      ]
    case 0xF0002: // 箱子 Chest
      return [
        { colorIndex: 7, contours: [rect(150, 120, 850, 560), rect(120, 540, 880, 700)] },
        { colorIndex: 3, contours: [rect(440, 440, 560, 590), rect(150, 320, 850, 370)] },
      ]
    case 0xF0003: // 切斯特 Chester
      return [
        { colorIndex: 0, contours: [circle(500, 390, 310, 14)] },
        { colorIndex: 8, contours: [cw([[270, 560], [180, 740], [310, 680]]), cw([[730, 560], [820, 740], [690, 680]])] },
        { colorIndex: 9, contours: [rect(280, 260, 720, 340), circle(390, 460, 42, 10), circle(610, 460, 42, 10)] },
      ]
    case 0xF0004: // 烹饪锅 Crockpot
      return [
        { colorIndex: 9, contours: [circle(500, 360, 290, 14), rect(260, 560, 740, 650), rect(430, 650, 570, 730)] },
        { colorIndex: 0, contours: [circle(500, 310, 120, 12)] },
        { colorIndex: 1, contours: [circle(500, 310, 60, 10)] },
      ]
    case 0xF0005: // 巨鹿眼球 Eyeball
      return [
        { colorIndex: 8, contours: [circle(500, 380, 310, 14)] },
        { colorIndex: 5, contours: [circle(500, 380, 170, 12)] },
        { colorIndex: 9, contours: [circle(500, 380, 85, 10)] },
      ]
    case 0xF0006: // 假牙 Faketeeth
      return [
        { colorIndex: 10, contours: [rect(190, 470, 810, 650), rect(190, 130, 810, 310)] },
        {
          colorIndex: 8,
          contours: [
            rect(230, 395, 345, 515),
            rect(370, 395, 485, 515),
            rect(515, 395, 630, 515),
            rect(655, 395, 770, 515),
            rect(230, 265, 345, 375),
            rect(370, 265, 485, 375),
            rect(515, 265, 630, 375),
            rect(655, 265, 770, 375),
          ],
        },
        { colorIndex: 9, contours: [rect(210, 372, 790, 398)] },
      ]
    case 0xF0007: // 农田 Farm
      return [
        { colorIndex: 7, contours: [rect(130, 110, 870, 340), rect(190, 340, 810, 420)] },
        {
          colorIndex: 4,
          contours: [
            rect(275, 390, 325, 590),
            triangle(300, 560, 190, 660, 290, 700),
            rect(475, 390, 525, 650),
            triangle(500, 600, 380, 730, 495, 760),
            rect(675, 390, 725, 590),
            triangle(700, 560, 810, 660, 710, 700),
          ],
        },
        { colorIndex: 3, contours: [circle(500, 690, 55, 10), circle(300, 610, 45, 10), circle(700, 610, 45, 10)] },
      ]
    case 0xF0008: // 火焰 Fire
      return [
        { colorIndex: 2, contours: [cw([[500, 790], [770, 420], [720, 160], [500, 70], [280, 160], [230, 420]])] },
        { colorIndex: 0, contours: [cw([[500, 650], [680, 370], [610, 170], [500, 110], [390, 170], [320, 370]])] },
        { colorIndex: 3, contours: [cw([[500, 460], [590, 270], [500, 140], [410, 270]])] },
      ]
    case 0xF0009: // 幽灵 Ghost
      return [
        { colorIndex: 8, contours: [circle(500, 480, 260, 14), cw([[240, 480], [240, 100], [370, 200], [500, 100], [630, 200], [760, 100], [760, 480]])] },
        { colorIndex: 9, contours: [circle(410, 510, 45, 10), circle(590, 510, 45, 10), circle(500, 380, 52, 10)] },
      ]
    case 0xF000A: // 墓碑 Grave
      return [
        { colorIndex: 8, contours: [circle(500, 510, 220, 12), rect(280, 160, 720, 510)] },
        { colorIndex: 7, contours: [rect(180, 80, 820, 170)] },
        { colorIndex: 9, contours: [rect(465, 290, 535, 590), rect(360, 430, 640, 500)] },
      ]
    case 0xF000B: // 火腿棒 Hambat
      return [
        { colorIndex: 2, contours: [circle(580, 500, 240, 14)] },
        { colorIndex: 8, contours: [cw([[210, 120], [420, 330], [360, 390], [150, 180]]), circle(170, 150, 75, 10)] },
      ]
    case 0xF000C: // 锤子 Hammer
      return [
        { colorIndex: 7, contours: [cw([[210, 130], [610, 530], [550, 590], [150, 190]])] },
        { colorIndex: 9, contours: [cw([[420, 660], [690, 390], [800, 500], [530, 770]])] },
      ]
    case 0xF000D: // 红心 Heart
      return [
        { colorIndex: 2, contours: [circle(355, 540, 175, 12), circle(645, 540, 175, 12), cw([[190, 480], [500, 80], [810, 480], [500, 620]])] },
      ]
    case 0xF000E: // 饥饿胃 Hunger
      return [
        { colorIndex: 0, contours: [circle(500, 390, 290, 14)] },
        { colorIndex: 3, contours: [circle(500, 390, 190, 12)] },
        { colorIndex: 7, contours: [rect(460, 220, 540, 560), rect(350, 350, 650, 430)] },
      ]
    case 0xF000F: // 灯泡 Lightbulb
      return [
        { colorIndex: 3, contours: [circle(500, 510, 240, 14), rect(390, 220, 610, 360)] },
        { colorIndex: 9, contours: [rect(390, 100, 610, 220)] },
      ]
    case 0xF0010: // 猪人 Pig
      return [
        { colorIndex: 10, contours: [circle(500, 380, 290, 14), triangle(230, 550, 280, 770, 430, 630), triangle(770, 550, 720, 770, 570, 630)] },
        { colorIndex: 2, contours: [circle(500, 300, 120, 12)] },
        { colorIndex: 9, contours: [circle(455, 300, 24, 8), circle(545, 300, 24, 8), circle(390, 470, 36, 10), circle(610, 470, 36, 10)] },
      ]
    case 0xF0011: // 便便 Poop
      return [
        { colorIndex: 7, contours: [circle(500, 230, 260, 14), circle(500, 420, 190, 12), circle(500, 590, 115, 10)] },
        { colorIndex: 8, contours: [circle(430, 250, 32, 8), circle(570, 250, 32, 8)] },
      ]
    case 0xF0012: // 红宝石 Redgem
      return [
        { colorIndex: 2, contours: [cw([[310, 690], [690, 690], [830, 440], [500, 70], [170, 440]])] },
        { colorIndex: 1, contours: [diamond(500, 430, 160, 180)] },
      ]
    case 0xF0013: // 理智脑 Brain
      return [
        { colorIndex: 10, contours: [circle(390, 420, 210, 12), circle(610, 420, 210, 12), circle(500, 270, 190, 12)] },
        { colorIndex: 9, contours: [rect(482, 160, 518, 610)] },
      ]
    case 0xF0014: // 科学机器 Science Machine
      return [
        { colorIndex: 5, contours: [rect(260, 100, 740, 220), rect(400, 220, 600, 560), circle(500, 620, 150, 12)] },
        { colorIndex: 3, contours: [circle(500, 620, 70, 10)] },
      ]
    case 0xF0015: // 骷髅 Skull
      return [
        { colorIndex: 8, contours: [circle(500, 490, 260, 14), rect(350, 140, 650, 350)] },
        { colorIndex: 9, contours: [circle(400, 500, 58, 10), circle(600, 500, 58, 10), rect(410, 140, 450, 250), rect(550, 140, 590, 250)] },
      ]
    case 0xF0016: // 高礼帽 Tophat
      return [
        { colorIndex: 9, contours: [rect(130, 150, 870, 255), cw([[270, 240], [230, 720], [770, 720], [730, 240]])] },
        { colorIndex: 2, contours: [rect(258, 255, 742, 365)] },
        { colorIndex: 1, contours: [rect(445, 270, 555, 350)] },
      ]
    case 0xF0017: // 蜘蛛网 Web
      return [
        { colorIndex: 8, contours: [...ring(500, 380, 310, 255, 12), ...ring(500, 380, 175, 120, 10)] },
        { colorIndex: 9, contours: [circle(500, 380, 55, 10)] },
      ]
    case 0xF0018: // 武器长矛 Spear
      return [
        { colorIndex: 7, contours: [cw([[160, 110], [670, 620], [620, 670], [110, 160]])] },
        { colorIndex: 8, contours: [triangle(560, 610, 840, 780, 680, 490)] },
      ]
    case 0xF0019: // 肌肉 Muscle
      return [
        { colorIndex: 2, contours: [circle(440, 420, 210, 12), rect(220, 170, 620, 350), circle(720, 440, 125, 10)] },
        { colorIndex: 1, contours: [circle(440, 440, 100, 10)] },
      ]
    case 0xF001A: // 金块 Gold Nugget
      return [
        { colorIndex: 3, contours: [cw([[230, 160], [770, 160], [840, 430], [640, 670], [320, 620], [160, 360]])] },
        { colorIndex: 1, contours: [diamond(480, 420, 150, 140)] },
      ]
    case 0xF001B: // 火把 Torch
      return [
        { colorIndex: 7, contours: [cw([[280, 80], [450, 440], [550, 440], [390, 80]])] },
        { colorIndex: 0, contours: [cw([[500, 790], [690, 510], [500, 380], [310, 510]])] },
        { colorIndex: 3, contours: [cw([[500, 680], [600, 500], [500, 420], [400, 500]])] },
      ]
    case 0xF001C: // 阿比盖尔 Abigail
      return [
        { colorIndex: 5, contours: [circle(500, 490, 230, 14), cw([[270, 490], [270, 110], [500, 190], [730, 110], [730, 490]])] },
        { colorIndex: 2, contours: [circle(640, 660, 75, 10)] },
      ]
    case 0xF001D: // 炼金引擎 Alchemy Engine
      return [
        { colorIndex: 5, contours: [rect(220, 110, 780, 240), rect(350, 240, 650, 640)] },
        { colorIndex: 3, contours: [circle(500, 460, 120, 12), rect(450, 640, 550, 770)] },
      ]
    case 0xF001E: // 背包 Backpack
      return [
        { colorIndex: 7, contours: [rect(220, 120, 780, 610), circle(500, 580, 220, 12)] },
        { colorIndex: 1, contours: [rect(320, 230, 680, 400)] },
      ]
    case 0xF001F: // 蜂窝 Beehive
      return [
        { colorIndex: 3, contours: [circle(500, 390, 280, 14)] },
        { colorIndex: 0, contours: [rect(230, 290, 770, 360), rect(250, 440, 750, 510)] },
        { colorIndex: 9, contours: [circle(500, 240, 75, 10)] },
      ]
    case 0xF0020: // 浆果丛 Berry Bush
      return [
        { colorIndex: 4, contours: [circle(500, 400, 300, 14), circle(320, 320, 180, 12), circle(680, 320, 180, 12)] },
        { colorIndex: 2, contours: [circle(400, 440, 62, 10), circle(600, 420, 62, 10), circle(500, 270, 62, 10)] },
      ]
    case 0xF0021: // 胡萝卜 Carrot
      return [
        { colorIndex: 4, contours: [triangle(500, 530, 350, 770, 480, 770), triangle(500, 530, 520, 770, 650, 770)] },
        { colorIndex: 11, contours: [cw([[330, 570], [670, 570], [500, 90]])] },
      ]
    case 0xF0022: // 煎蛋 Egg
      return [
        { colorIndex: 8, contours: [circle(500, 380, 300, 14), circle(330, 470, 190, 12), circle(650, 300, 175, 12)] },
        { colorIndex: 3, contours: [circle(490, 380, 125, 12)] },
      ]
    case 0xF0023: // 眼球草 Eye Plant
      return [
        { colorIndex: 4, contours: [rect(455, 90, 545, 340), circle(500, 480, 270, 14)] },
        { colorIndex: 8, contours: [circle(500, 480, 185, 12)] },
        { colorIndex: 2, contours: [circle(500, 480, 95, 10)] },
      ]
    case 0xF0024: // 火坑 Fire Pit
      return [
        { colorIndex: 9, contours: [rect(190, 110, 810, 260), circle(270, 185, 85, 10), circle(730, 185, 85, 10)] },
        { colorIndex: 0, contours: [cw([[500, 760], [700, 400], [580, 250], [420, 250], [300, 400]])] },
        { colorIndex: 3, contours: [cw([[500, 590], [600, 360], [500, 260], [400, 360]])] },
      ]
    case 0xF0025: // 牛角 Horn
      return [
        { colorIndex: 8, contours: [cw([[210, 180], [440, 240], [720, 460], [820, 720], [580, 620], [330, 420]])] },
        { colorIndex: 9, contours: [circle(260, 240, 75, 10)] },
      ]
    case 0xF0026: // 大肉 / 肉丸 Meat / Meatballs
      return [
        { colorIndex: 7, contours: [circle(500, 390, 300, 14)] },
        { colorIndex: 2, contours: [circle(420, 460, 120, 12), circle(600, 340, 115, 12), circle(430, 280, 105, 12)] },
        { colorIndex: 1, contours: [circle(500, 400, 65, 10)] },
      ]
    case 0xF0027: // 精炼/紫宝石 Refine / Purple Gem
      return [
        { colorIndex: 6, contours: [diamond(500, 390, 310, 350)] },
        { colorIndex: 5, contours: [diamond(500, 390, 160, 190)] },
      ]
    case 0xF0028: // 盐晶体 Salt
      return [
        { colorIndex: 8, contours: [cw([[250, 200], [650, 200], [750, 560], [350, 560]]), cw([[350, 560], [750, 560], [840, 670], [440, 670]])] },
        { colorIndex: 5, contours: [rect(340, 290, 560, 470)] },
      ]
    case 0xF0029: // 暗影操控器 Shadow Manipulator
      return [
        { colorIndex: 6, contours: [rect(240, 100, 760, 240), circle(500, 520, 220, 14)] },
        { colorIndex: 9, contours: [circle(500, 520, 105, 12)] },
      ]
    case 0xF002A: // 铲子 Shovel
      return [
        { colorIndex: 7, contours: [cw([[220, 120], [560, 460], [500, 520], [160, 180]])] },
        { colorIndex: 8, contours: [cw([[470, 530], [660, 340], [830, 740]])] },
      ]
    case 0xF002B: // 点赞 Thumbs Up
      return [
        { colorIndex: 3, contours: [rect(330, 160, 760, 500), rect(430, 480, 560, 760)] },
        { colorIndex: 5, contours: [rect(180, 160, 310, 490)] },
      ]
    case 0xF002C: // 陷阱 Trap
      return [
        { colorIndex: 7, contours: [cw([[200, 210], [800, 210], [690, 610], [310, 610]])] },
        { colorIndex: 9, contours: [rect(310, 320, 690, 380), rect(350, 460, 650, 520)] },
      ]
    case 0xF002D: // 奖杯 Trophy
      return [
        { colorIndex: 3, contours: [cw([[240, 710], [760, 710], [650, 350], [350, 350]]), rect(450, 190, 550, 370), rect(310, 100, 690, 190)] },
        { colorIndex: 1, contours: [diamond(500, 540, 95, 95)] },
      ]
    case 0xF002E: // 挥手 Wave
      return [
        { colorIndex: 3, contours: [circle(500, 330, 210, 12), rect(310, 430, 375, 690), rect(415, 460, 480, 760), rect(520, 460, 585, 760), rect(625, 420, 690, 690)] },
      ]
    case 0xF002F: // 虫洞 Worm Hole
      return [
        { colorIndex: 6, contours: [circle(500, 380, 310, 14)] },
        { colorIndex: 2, contours: [circle(500, 380, 210, 12)] },
        { colorIndex: 9, contours: [circle(500, 380, 105, 10)] },
      ]
    default: // 其余私有区码位给出统一精致篝火徽标占位
      return [
        { colorIndex: 0, contours: [diamond(500, 380, 260, 300)] },
        { colorIndex: 3, contours: [diamond(500, 380, 130, 150)] },
      ]
  }
}

/** 编码单个 TrueType `glyf` simple glyph */
function encodeSimpleGlyph(contours) {
  if (!contours || contours.length === 0) {
    return { bytes: Buffer.alloc(0), xMin: 0, yMin: 0, xMax: 0, yMax: 0, maxPoints: 0, maxContours: 0 }
  }
  const allPts = contours.flat()
  let xMin = Infinity, yMin = Infinity, xMax = -Infinity, yMax = -Infinity
  for (const [x, y] of allPts) {
    if (x < xMin) xMin = x
    if (y < yMin) yMin = y
    if (x > xMax) xMax = x
    if (y > yMax) yMax = y
  }
  const endPts = []
  let idx = -1
  for (const c of contours) {
    idx += c.length
    endPts.push(idx)
  }
  const nContours = contours.length
  const nPts = allPts.length
  const byteLen = 10 + nContours * 2 + 2 + nPts + nPts * 2 + nPts * 2
  const paddedLen = (byteLen + 3) & ~3
  const buf = Buffer.alloc(paddedLen)
  let off = 0
  buf.writeInt16BE(nContours, off); off += 2
  buf.writeInt16BE(xMin, off); off += 2
  buf.writeInt16BE(yMin, off); off += 2
  buf.writeInt16BE(xMax, off); off += 2
  buf.writeInt16BE(yMax, off); off += 2
  for (const endPt of endPts) {
    buf.writeUInt16BE(endPt, off); off += 2
  }
  buf.writeUInt16BE(0, off); off += 2 // instructionLength = 0
  for (let i = 0; i < nPts; i++) {
    buf.writeUInt8(0x01, off++) // ON_CURVE_POINT, 16-bit deltas
  }
  let prevX = 0
  for (const [x] of allPts) {
    buf.writeInt16BE(x - prevX, off); off += 2
    prevX = x
  }
  let prevY = 0
  for (const [, y] of allPts) {
    buf.writeInt16BE(y - prevY, off); off += 2
    prevY = y
  }
  return { bytes: buf, xMin, yMin, xMax, yMax, maxPoints: nPts, maxContours: nContours }
}

function calcTableChecksum(buf) {
  const padded = buf.length % 4 === 0 ? buf : Buffer.concat([buf, Buffer.alloc(4 - (buf.length % 4))])
  let sum = 0
  for (let i = 0; i < padded.length; i += 4) {
    sum = (sum + padded.readUInt32BE(i)) >>> 0
  }
  return sum
}

/** 构造 WOFF 1.0 二进制 Buffer */
export function buildDstEmojiPlaceholderWoff() {
  // glyph 0: .notdef
  const glyphs = []
  const baseRecords = [] // { baseGlyphId, firstLayerIndex, numLayers }
  const layerRecords = [] // { glyphId, paletteIndex }
  const cpToGlyphId = new Map()

  const notdefContours = [rect(180, 40, 820, 740), ccw(rect(240, 100, 760, 680))]
  glyphs.push(encodeSimpleGlyph(notdefContours))

  for (let cp = 0xF0000; cp <= 0xF003F; cp++) {
    const layers = normalizeIconLayers(buildIconLayers(cp))
    const baseGlyphId = glyphs.length
    // 基础字形采用所有图层的轮廓并集作为单色兜底（在不支持 COLR 的查看器里也可见）
    const fallbackContours = layers[0].contours
    glyphs.push(encodeSimpleGlyph(fallbackContours))
    cpToGlyphId.set(cp, baseGlyphId)

    const firstLayerIndex = layerRecords.length
    for (const layer of layers) {
      const layerGlyphId = glyphs.length
      glyphs.push(encodeSimpleGlyph(layer.contours))
      layerRecords.push({ glyphId: layerGlyphId, paletteIndex: layer.colorIndex })
    }
    baseRecords.push({
      baseGlyphId,
      firstLayerIndex,
      numLayers: layers.length,
    })
  }

  const numGlyphs = glyphs.length
  const maxPoints = Math.max(...glyphs.map(g => g.maxPoints))
  const maxContours = Math.max(...glyphs.map(g => g.maxContours))

  // 1. glyf & loca
  const glyfChunks = []
  const locaBuf = Buffer.alloc((numGlyphs + 1) * 4)
  let glyfOffset = 0
  for (let i = 0; i < numGlyphs; i++) {
    locaBuf.writeUInt32BE(glyfOffset, i * 4)
    glyfChunks.push(glyphs[i].bytes)
    glyfOffset += glyphs[i].bytes.length
  }
  locaBuf.writeUInt32BE(glyfOffset, numGlyphs * 4)
  const glyfBuf = Buffer.concat(glyfChunks)

  // 2. head (54 bytes, padded to 56 for 4-byte align when computing)
  const headBuf = Buffer.alloc(54)
  headBuf.writeUInt32BE(0x00010000, 0) // major/minor
  headBuf.writeUInt32BE(0x00010000, 4) // fontRevision
  headBuf.writeUInt32BE(0, 8) // checkSumAdjustment placeholder
  headBuf.writeUInt32BE(0x5F0F3CF5, 12) // magicNumber
  headBuf.writeUInt16BE(0x0003, 16) // flags: baseline at y=0, lsb at x=0
  headBuf.writeUInt16BE(UNITS_PER_EM, 18)
  headBuf.writeUInt32BE(0, 20); headBuf.writeUInt32BE(3850000000, 24) // created
  headBuf.writeUInt32BE(0, 28); headBuf.writeUInt32BE(3850000000, 32) // modified
  headBuf.writeInt16BE(0, 36) // xMin
  headBuf.writeInt16BE(DESCENDER, 38) // yMin
  headBuf.writeInt16BE(UNITS_PER_EM, 40) // xMax
  headBuf.writeInt16BE(ASCENDER, 42) // yMax
  headBuf.writeUInt16BE(0, 44) // macStyle
  headBuf.writeUInt16BE(8, 46) // lowestRecPPEM
  headBuf.writeInt16BE(2, 48) // fontDirectionHint
  headBuf.writeInt16BE(1, 50) // indexToLocFormat = 1 (long offsets)
  headBuf.writeInt16BE(0, 52) // glyphDataFormat

  // 3. hhea (36 bytes)
  const hheaBuf = Buffer.alloc(36)
  hheaBuf.writeUInt32BE(0x00010000, 0)
  hheaBuf.writeInt16BE(ASCENDER, 4)
  hheaBuf.writeInt16BE(DESCENDER, 6)
  hheaBuf.writeInt16BE(0, 8) // lineGap
  hheaBuf.writeUInt16BE(UNITS_PER_EM, 10) // advanceWidthMax
  hheaBuf.writeInt16BE(0, 12) // minLeftSideBearing
  hheaBuf.writeInt16BE(0, 14) // minRightSideBearing
  hheaBuf.writeInt16BE(UNITS_PER_EM, 16) // xMaxExtent
  hheaBuf.writeInt16BE(1, 18) // caretSlopeRise
  hheaBuf.writeUInt16BE(numGlyphs, 34) // numberOfHMetrics

  // 4. hmtx
  const hmtxBuf = Buffer.alloc(numGlyphs * 4)
  for (let i = 0; i < numGlyphs; i++) {
    hmtxBuf.writeUInt16BE(UNITS_PER_EM, i * 4)
    hmtxBuf.writeInt16BE(glyphs[i].xMin, i * 4 + 2)
  }

  // 5. maxp (32 bytes, TrueType v1.0)
  const maxpBuf = Buffer.alloc(32)
  maxpBuf.writeUInt32BE(0x00010000, 0)
  maxpBuf.writeUInt16BE(numGlyphs, 4)
  maxpBuf.writeUInt16BE(maxPoints, 6)
  maxpBuf.writeUInt16BE(maxContours, 8)
  maxpBuf.writeUInt16BE(0, 10) // maxCompositePoints
  maxpBuf.writeUInt16BE(0, 12) // maxCompositeContours
  maxpBuf.writeUInt16BE(1, 14) // maxZones
  maxpBuf.writeUInt16BE(0, 16) // maxTwilightPoints
  maxpBuf.writeUInt16BE(0, 18) // maxStorage
  maxpBuf.writeUInt16BE(0, 20) // maxFunctionDefs
  maxpBuf.writeUInt16BE(0, 22) // maxInstructionDefs
  maxpBuf.writeUInt16BE(0, 24) // maxStackElements
  maxpBuf.writeUInt16BE(0, 26) // maxSizeOfInstructions
  maxpBuf.writeUInt16BE(0, 28) // maxComponentElements
  maxpBuf.writeUInt16BE(0, 30) // maxComponentDepth

  // 6. OS/2 (96 bytes, version 4)
  const os2Buf = Buffer.alloc(96)
  os2Buf.writeUInt16BE(4, 0) // version
  os2Buf.writeInt16BE(UNITS_PER_EM, 2) // xAvgCharWidth
  os2Buf.writeUInt16BE(400, 4) // usWeightClass
  os2Buf.writeUInt16BE(5, 6) // usWidthClass
  os2Buf.writeUInt16BE(0, 8) // fsType = Installable
  os2Buf.writeInt16BE(650, 10)
  os2Buf.writeInt16BE(600, 12)
  os2Buf.writeInt16BE(0, 14)
  os2Buf.writeInt16BE(140, 16)
  os2Buf.writeInt16BE(650, 18)
  os2Buf.writeInt16BE(600, 20)
  os2Buf.writeInt16BE(0, 22)
  os2Buf.writeInt16BE(480, 24)
  os2Buf.writeInt16BE(50, 26)
  os2Buf.writeInt16BE(250, 28)
  os2Buf.writeInt16BE(5, 30) // sFamilyClass = Sans Serif
  // panose[10] at 32..41 (zeros)
  // ulUnicodeRange3 (bit 60 = 28, bit 92 = 28 in range 3? Wait: bit 57 is non-plane 0, bit 60 PUA, bit 90 Supp PUA)
  os2Buf.writeUInt32BE(1 << 25 | 1 << 28, 46) // ulUnicodeRange2: bit 57 (Non-Plane 0) & bit 60 (PUA)
  os2Buf.writeUInt32BE(1 << 26, 50) // ulUnicodeRange3: bit 90 (Supplementary Private Use Area)
  os2Buf.write('BSP ', 58, 4, 'ascii') // achVendID
  os2Buf.writeUInt16BE(0x00C0, 62) // fsSelection: USE_TYPO_METRICS | REGULAR
  os2Buf.writeUInt16BE(0xFFFF, 64) // usFirstCharIndex (non-BMP only)
  os2Buf.writeUInt16BE(0xFFFF, 66) // usLastCharIndex
  os2Buf.writeInt16BE(ASCENDER, 68) // sTypoAscender
  os2Buf.writeInt16BE(DESCENDER, 70) // sTypoDescender
  os2Buf.writeInt16BE(0, 72) // sTypoLineGap
  os2Buf.writeUInt16BE(ASCENDER, 74) // usWinAscent
  os2Buf.writeUInt16BE(-DESCENDER, 76) // usWinDescent
  os2Buf.writeUInt32BE(1, 78) // ulCodePageRange1
  os2Buf.writeInt16BE(540, 86) // sxHeight：对齐 Windows/CJK 字体混排比例，避免 font-size-adjust 撑大字框
  os2Buf.writeInt16BE(700, 88) // sCapHeight
  os2Buf.writeUInt16BE(0, 90) // usDefaultChar
  os2Buf.writeUInt16BE(0xFFFF, 92) // usBreakChar
  os2Buf.writeUInt16BE(1, 94) // usMaxContext

  // 7. name (Platform 3, Encoding 1, Lang 0x0409)
  const nameEntries = [
    [1, 'DstEmoji'],
    [2, 'Regular'],
    [3, 'BubbleSharkPanel:DstEmoji-Placeholder-1.0'],
    [4, 'DstEmoji'],
    [5, 'Version 1.0'],
    [6, 'DstEmoji-Regular'],
  ]
  const encodedStrings = nameEntries.map(([nameId, str]) => {
    const buf = Buffer.alloc(str.length * 2)
    for (let i = 0; i < str.length; i++) {
      buf.writeUInt16BE(str.charCodeAt(i), i * 2)
    }
    return { nameId, buf }
  })
  const nameHeaderSize = 6 + encodedStrings.length * 12
  const strTotalLen = encodedStrings.reduce((sum, item) => sum + item.buf.length, 0)
  const nameBuf = Buffer.alloc(nameHeaderSize + strTotalLen)
  nameBuf.writeUInt16BE(0, 0) // format
  nameBuf.writeUInt16BE(encodedStrings.length, 2)
  nameBuf.writeUInt16BE(nameHeaderSize, 4)
  let strOff = 0
  for (let i = 0; i < encodedStrings.length; i++) {
    const recOff = 6 + i * 12
    const item = encodedStrings[i]
    nameBuf.writeUInt16BE(3, recOff) // platformID = Windows
    nameBuf.writeUInt16BE(1, recOff + 2) // encodingID = Unicode BMP
    nameBuf.writeUInt16BE(0x0409, recOff + 4) // languageID = en-US
    nameBuf.writeUInt16BE(item.nameId, recOff + 6)
    nameBuf.writeUInt16BE(item.buf.length, recOff + 8)
    nameBuf.writeUInt16BE(strOff, recOff + 10)
    item.buf.copy(nameBuf, nameHeaderSize + strOff)
    strOff += item.buf.length
  }

  // 8. post (version 3.0 = 32 bytes)
  const postBuf = Buffer.alloc(32)
  postBuf.writeUInt32BE(0x00030000, 0)
  postBuf.writeInt16BE(-100, 8)
  postBuf.writeInt16BE(50, 10)
  postBuf.writeUInt32BE(1, 12) // isFixedPitch = 1

  // 9. cmap (Format 12 subtable covering U+F0000..U+F003F)
  const sortedCps = [...cpToGlyphId.keys()].sort((a, b) => a - b)
  const groups = []
  for (const cp of sortedCps) {
    const gid = cpToGlyphId.get(cp)
    const last = groups[groups.length - 1]
    if (last && cp === last.endCharCode + 1 && gid === last.startGlyphID + (last.endCharCode - last.startCharCode) + 1) {
      last.endCharCode = cp
    }
    else {
      groups.push({ startCharCode: cp, endCharCode: cp, startGlyphID: gid })
    }
  }
  const f12Len = 16 + groups.length * 12
  const f12Buf = Buffer.alloc(f12Len)
  f12Buf.writeUInt16BE(12, 0) // format
  f12Buf.writeUInt16BE(0, 2) // reserved
  f12Buf.writeUInt32BE(f12Len, 4)
  f12Buf.writeUInt32BE(0, 8) // language
  f12Buf.writeUInt32BE(groups.length, 12)
  for (let i = 0; i < groups.length; i++) {
    const gOff = 16 + i * 12
    f12Buf.writeUInt32BE(groups[i].startCharCode, gOff)
    f12Buf.writeUInt32BE(groups[i].endCharCode, gOff + 4)
    f12Buf.writeUInt32BE(groups[i].startGlyphID, gOff + 8)
  }
  const cmapRecords = [
    { platformID: 0, encodingID: 4 },
    { platformID: 3, encodingID: 10 },
  ]
  const cmapSubtableOffset = 4 + cmapRecords.length * 8
  const cmapBuf = Buffer.alloc(cmapSubtableOffset + f12Buf.length)
  cmapBuf.writeUInt16BE(0, 0) // version
  cmapBuf.writeUInt16BE(cmapRecords.length, 2)
  for (let i = 0; i < cmapRecords.length; i++) {
    const rOff = 4 + i * 8
    cmapBuf.writeUInt16BE(cmapRecords[i].platformID, rOff)
    cmapBuf.writeUInt16BE(cmapRecords[i].encodingID, rOff + 2)
    cmapBuf.writeUInt32BE(cmapSubtableOffset, rOff + 4)
  }
  f12Buf.copy(cmapBuf, cmapSubtableOffset)

  // 10. COLR (v0)
  const baseRecordsOffset = 14
  const layerRecordsOffset = baseRecordsOffset + baseRecords.length * 6
  const colrBuf = Buffer.alloc(layerRecordsOffset + layerRecords.length * 4)
  colrBuf.writeUInt16BE(0, 0) // version
  colrBuf.writeUInt16BE(baseRecords.length, 2)
  colrBuf.writeUInt32BE(baseRecordsOffset, 4)
  colrBuf.writeUInt32BE(layerRecordsOffset, 8)
  colrBuf.writeUInt16BE(layerRecords.length, 12)
  for (let i = 0; i < baseRecords.length; i++) {
    const off = baseRecordsOffset + i * 6
    colrBuf.writeUInt16BE(baseRecords[i].baseGlyphId, off)
    colrBuf.writeUInt16BE(baseRecords[i].firstLayerIndex, off + 2)
    colrBuf.writeUInt16BE(baseRecords[i].numLayers, off + 4)
  }
  for (let i = 0; i < layerRecords.length; i++) {
    const off = layerRecordsOffset + i * 4
    colrBuf.writeUInt16BE(layerRecords[i].glyphId, off)
    colrBuf.writeUInt16BE(layerRecords[i].paletteIndex, off + 2)
  }

  // 11. CPAL (v0)
  const colorRecordsOffset = 14
  const cpalBuf = Buffer.alloc(colorRecordsOffset + PALETTE.length * 4)
  cpalBuf.writeUInt16BE(0, 0) // version
  cpalBuf.writeUInt16BE(PALETTE.length, 2) // numPaletteEntries
  cpalBuf.writeUInt16BE(1, 4) // numPalettes
  cpalBuf.writeUInt16BE(PALETTE.length, 6) // numColorRecords
  cpalBuf.writeUInt32BE(colorRecordsOffset, 8)
  cpalBuf.writeUInt16BE(0, 12) // colorRecordIndices[0]
  for (let i = 0; i < PALETTE.length; i++) {
    const [b, g, r, a] = hexToBgra(PALETTE[i])
    const off = colorRecordsOffset + i * 4
    cpalBuf.writeUInt8(b, off)
    cpalBuf.writeUInt8(g, off + 1)
    cpalBuf.writeUInt8(r, off + 2)
    cpalBuf.writeUInt8(a, off + 3)
  }

  // Assemble SFNT tables sorted by tag
  const rawTables = [
    ['COLR', colrBuf],
    ['CPAL', cpalBuf],
    ['OS/2', os2Buf],
    ['cmap', cmapBuf],
    ['glyf', glyfBuf],
    ['head', headBuf],
    ['hhea', hheaBuf],
    ['hmtx', hmtxBuf],
    ['loca', locaBuf],
    ['maxp', maxpBuf],
    ['name', nameBuf],
    ['post', postBuf],
  ].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

  const numTables = rawTables.length
  const sfntHeaderSize = 12 + numTables * 16
  let sfntCursor = sfntHeaderSize
  const tableMetas = rawTables.map(([tag, data]) => {
    const origLength = data.length
    const padLen = (4 - (origLength % 4)) % 4
    const padded = padLen === 0 ? data : Buffer.concat([data, Buffer.alloc(padLen)])
    const checksum = calcTableChecksum(padded)
    const offset = sfntCursor
    sfntCursor += padded.length
    return { tag, data, padded, origLength, checksum, offset }
  })

  // Compute head.checkSumAdjustment
  const sfntDir = Buffer.alloc(sfntHeaderSize)
  sfntDir.writeUInt32BE(0x00010000, 0)
  sfntDir.writeUInt16BE(numTables, 4)
  const maxPow2 = Math.floor(Math.log2(numTables))
  const searchRange = (1 << maxPow2) * 16
  sfntDir.writeUInt16BE(searchRange, 6)
  sfntDir.writeUInt16BE(maxPow2, 8)
  sfntDir.writeUInt16BE(numTables * 16 - searchRange, 10)
  for (let i = 0; i < tableMetas.length; i++) {
    const m = tableMetas[i]
    const off = 12 + i * 16
    sfntDir.write(m.tag, off, 4, 'ascii')
    sfntDir.writeUInt32BE(m.checksum, off + 4)
    sfntDir.writeUInt32BE(m.offset, off + 8)
    sfntDir.writeUInt32BE(m.origLength, off + 12)
  }
  const fullChecksum = (calcTableChecksum(sfntDir) + tableMetas.reduce((s, m) => (s + m.checksum) >>> 0, 0)) >>> 0
  const checkSumAdjustment = (0xB1B0AFBA - fullChecksum) >>> 0
  headBuf.writeUInt32BE(checkSumAdjustment, 8)
  const headMeta = tableMetas.find(m => m.tag === 'head')
  headMeta.padded = Buffer.concat([headBuf, Buffer.alloc(2)])
  headMeta.checksum = calcTableChecksum(headMeta.padded)

  // Pack WOFF 1.0
  const woffHeaderSize = 44
  const woffDirSize = numTables * 20
  let woffCursor = woffHeaderSize + woffDirSize
  const woffEntries = []
  const woffBodyChunks = []

  for (const m of tableMetas) {
    const deflated = zlib.deflateSync(m.data, { level: 9 })
    const useCompressed = deflated.length < m.origLength
    const payload = useCompressed ? deflated : m.data
    const padLen = (4 - (payload.length % 4)) % 4
    const paddedPayload = padLen === 0 ? payload : Buffer.concat([payload, Buffer.alloc(padLen)])
    woffEntries.push({
      tag: m.tag,
      offset: woffCursor,
      compLength: payload.length,
      origLength: m.origLength,
      origChecksum: m.checksum,
    })
    woffBodyChunks.push(paddedPayload)
    woffCursor += paddedPayload.length
  }

  const woffHeader = Buffer.alloc(woffHeaderSize + woffDirSize)
  woffHeader.writeUInt32BE(0x774F4646, 0) // 'wOFF'
  woffHeader.writeUInt32BE(0x00010000, 4) // TrueType flavor
  woffHeader.writeUInt32BE(woffCursor, 8) // total WOFF length
  woffHeader.writeUInt16BE(numTables, 12)
  woffHeader.writeUInt16BE(0, 14) // reserved
  woffHeader.writeUInt32BE(sfntCursor, 16) // totalSfntSize
  woffHeader.writeUInt16BE(1, 20) // majorVersion
  woffHeader.writeUInt16BE(0, 22) // minorVersion
  // remaining 20 bytes (meta/priv) stay 0

  for (let i = 0; i < woffEntries.length; i++) {
    const e = woffEntries[i]
    const off = woffHeaderSize + i * 20
    woffHeader.write(e.tag, off, 4, 'ascii')
    woffHeader.writeUInt32BE(e.offset, off + 4)
    woffHeader.writeUInt32BE(e.compLength, off + 8)
    woffHeader.writeUInt32BE(e.origLength, off + 12)
    woffHeader.writeUInt32BE(e.origChecksum, off + 16)
  }

  return Buffer.concat([woffHeader, ...woffBodyChunks])
}

function main() {
  const outArg = process.argv[2]
  const outPath = outArg ? path.resolve(outArg) : DEFAULT_OUT_PATH
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  const woff = buildDstEmojiPlaceholderWoff()
  fs.writeFileSync(outPath, woff)
  console.log(`[dst-emoji] 已生成开源彩色矢量占位字体 (${woff.length} bytes): ${outPath}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
