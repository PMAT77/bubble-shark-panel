import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { toHexColor } from './color'
import { LANDMARK_CATALOG } from './landmark-catalog'
import { DEFAULT_TILE_PALETTE, TILE_CATALOG, isKnownTile } from './terrain-catalog'
import { buildLandmarkLegend, buildTerrainLegend, buildLegend } from './terrain-legend'
import type { MapLandmark } from './terrain-render'

/**
 * 用于测试「未收录地块」展示与排序逻辑的合成 ID。
 * 原真机未收录样本 #263 / #269 / #272 与 #260 已补录进 TILE_CATALOG。
 */
const SYNTHETIC_UNCATALOGUED_IDS = [60263, 60269, 60272]

describe('地形图例', () => {
  it('按格数降序，占比之和为 1', () => {
    const tiles = new Uint16Array([7, 7, 7, 6])
    const legend = buildTerrainLegend(tiles, DEFAULT_TILE_PALETTE)
    assert.deepEqual(legend.map(entry => entry.key), ['terrain:7', 'terrain:6'])
    assert.equal(legend[0]!.count, 3)
    assert.equal(legend[0]!.ratio, 0.75)
    assert.equal(legend[1]!.ratio, 0.25)
    assert.equal(legend.reduce((sum, entry) => sum + (entry.ratio ?? 0), 0), 1)
  })

  it('只列这张图上真实出现过的地块', () => {
    const legend = buildTerrainLegend(new Uint16Array([6, 6, 6]), DEFAULT_TILE_PALETTE)
    assert.deepEqual(legend.map(entry => entry.key), ['terrain:6'])
  })

  it('空地形得到空图例（世界还没生成时不该报错）', () => {
    assert.deepEqual(buildTerrainLegend(new Uint16Array(0), DEFAULT_TILE_PALETTE), [])
  })

  it('三个没收录的地块各自成项、各有独立颜色，且都排在最前面', () => {
    // 真机上的实际情形：这三种地块面积都很小，混在一堆海洋里
    const tiles = new Uint16Array(1000).fill(203)
    tiles[0] = 60263
    tiles[1] = 60263
    tiles[2] = 60269
    tiles[3] = 60272

    const legend = buildTerrainLegend(tiles, DEFAULT_TILE_PALETTE)
    const uncatalogued = legend.filter(entry => entry.key.startsWith('terrain:') && !entry.known)
    assert.deepEqual(
      uncatalogued.map(entry => entry.key),
      ['terrain:60263', 'terrain:60269', 'terrain:60272'],
      '三个都要出现，一个都不能漏',
    )
    // 各自独立成项 = 各自独立颜色，否则图上三块分不开
    const colors = new Set(uncatalogued.map(entry => entry.color))
    assert.equal(colors.size, 3, `三个未收录地块应当是三种颜色，实际：${[...colors].join(', ')}`)
    // 按占比排的话它们会沉到最底下（各只占 0.1%），而那恰恰是要处理的三项
    assert.deepEqual(
      legend.slice(0, 3).map(entry => entry.key),
      ['terrain:60263', 'terrain:60269', 'terrain:60272'],
    )
    // 占比仍然照实给：排序提前不代表可以虚报数字
    assert.equal(legend[0]!.ratio, 0.002)
  })

  it('游戏报回来的名字会替代"未收录地块 #N"', () => {
    const tiles = new Uint16Array([60263, 60269, 60272])
    const gameNames = new Map([[60263, 'Ice Floe'], [60269, 'Moon Crater'], [60272, 'Rocky Beach']])
    const legend = buildTerrainLegend(tiles, DEFAULT_TILE_PALETTE, gameNames)
    assert.deepEqual(
      legend.map(entry => entry.label),
      ['Ice Floe（未收录）', 'Moon Crater（未收录）', 'Rocky Beach（未收录）'],
    )
  })

  it('游戏没给名字时退回带 ID 的说法，而不是空字符串', () => {
    const legend = buildTerrainLegend(new Uint16Array([60269]), DEFAULT_TILE_PALETTE)
    assert.equal(legend[0]!.label, '未收录地块 #60269')
  })

  it('游戏只报了其中一部分名字时，其余仍然有说法', () => {
    const legend = buildTerrainLegend(
      new Uint16Array([60263, 60269, 60272]),
      DEFAULT_TILE_PALETTE,
      new Map([[60269, 'Moon Crater']]),
    )
    const labels = legend.filter(entry => !entry.known).map(entry => entry.label)
    assert.equal(labels.includes('Moon Crater（未收录）'), true)
    assert.equal(labels.includes('未收录地块 #60263'), true)
    assert.equal(labels.includes('未收录地块 #60272'), true)
  })

  it('收录过的地块不会被打上"未收录"', () => {
    const tiles = new Uint16Array([6, 7, 201, 42])
    const legend = buildTerrainLegend(tiles, DEFAULT_TILE_PALETTE)
    assert.equal(legend.every(entry => entry.known), true)
    for (const entry of legend) {
      assert.equal(entry.label.includes('未收录'), false)
    }
  })

  it('通过游戏官方名二级识别 Docks / Grey Mosaic 等地块，不再标成未收录', () => {
    const tiles = new Uint16Array([60101, 60102])
    const gameNames = new Map([[60101, 'Docks'], [60102, 'Grey Mosaic']])
    const legend = buildTerrainLegend(tiles, DEFAULT_TILE_PALETTE, gameNames)
    assert.equal(legend.every(entry => entry.known), true)
    assert.deepEqual(legend.map(entry => entry.label), ['码头地板', '灰马赛克地面'])
  })

  it('真机捕获的 28 种海难/哈姆雷特/海底世界与暴食地块全部收录并输出中文名', () => {
    const realModTiles: Array<[number, string, string]> = [
      [50, 'water_mangrove', '红树林水域'],
      [63, 'beach', '沙滩'],
      [72, 'deeprainforest', '深雨林'],
      [74, 'rainforest', '雨林'],
      [60, 'plains', '平原'],
      [40, 'jungle', '丛林'],
      [54, 'foundation', '石砖地基'],
      [68, 'gasjungle', '毒气雨林'],
      [55, 'meadow', '草甸'],
      [67, 'suburb', '苔藓郊区'],
      [64, 'magmafield', '熔岩地'],
      [41, 'Gorge Citystone', '暴食城砖'],
      [38, 'Gorge Gateway', '暴食石道'],
      [69, 'fields', '农田'],
      [52, 'antfloor', '蚁穴地面'],
      [73, 'painted', '彩绘沙地'],
      [61, 'cobbleroad', '鹅卵石路'],
      [48, 'tidalmarsh', '潮汐沼泽'],
      [70, 'ash', '灰烬地'],
      [57, 'volcano', '火山地'],
      [65, 'beardrug', '胡须地毯'],
      [71, 'checkeredlawn', '方格草坪'],
      [75, 'battleground', '远古战场'],
      [59, 'underwater_sandy', '海底沙地'],
      [49, 'underwater_rocky', '海底岩地'],
      [62, 'hamarchive', '哈姆雷特遗迹'],
      [66, 'pigruins', '猪人遗迹'],
      [53, 'batfloor', '蝙蝠洞地面'],
    ]
    const tiles = new Uint16Array(realModTiles.map(([id]) => id))
    const gameNames = new Map(realModTiles.map(([id, name]) => [id, name]))
    const legend = buildTerrainLegend(tiles, DEFAULT_TILE_PALETTE, gameNames)
    assert.equal(legend.every(entry => entry.known), true, `仍有未收录项：${legend.filter(e => !e.known).map(e => e.label).join(', ')}`)
    const byKey = new Map(legend.map(entry => [entry.key, entry.label]))
    for (const [id, , expectedLabel] of realModTiles) {
      assert.equal(byKey.get(`terrain:${id}`), expectedLabel)
    }
  })

  it('动态或覆盖 ID 优先按游戏回传名称识别，不张冠李戴', () => {
    const tiles = new Uint16Array([40, 263, 261])
    const gameNames = new Map([
      [40, 'jungle'],
      [263, 'water_mangrove'],
      [261, 'vault'],
    ])
    const legend = buildTerrainLegend(tiles, DEFAULT_TILE_PALETTE, gameNames)
    const byKey = new Map(legend.map(entry => [entry.key, entry.label]))
    assert.equal(byKey.get('terrain:40'), '丛林')
    assert.equal(byKey.get('terrain:263'), '红树林水域')
    assert.equal(byKey.get('terrain:261'), '地窖石砖')
    assert.equal(legend.every(entry => entry.known), true)
  })

  it('冷门未收录 Mod 地块按名称语义落入低饱和复古色系', () => {
    const tiles = new Uint16Array([60901, 60902])
    const gameNames = new Map([
      [60901, 'water_abyss'],
      [60902, 'mystic_unknown_tile'],
    ])
    const legend = buildTerrainLegend(tiles, DEFAULT_TILE_PALETTE, gameNames)
    const hexToRgb = (hex: string) => ({
      r: Number.parseInt(hex.slice(1, 3), 16),
      g: Number.parseInt(hex.slice(3, 5), 16),
      b: Number.parseInt(hex.slice(5, 7), 16),
    })
    const waterRgb = hexToRgb(legend.find(e => e.key === 'terrain:60901')!.color)
    assert.ok(waterRgb.b > waterRgb.r && waterRgb.b >= waterRgb.g - 6, `水域语义派生色应偏青蓝，实际：${JSON.stringify(waterRgb)}`)
    const unknownRgb = hexToRgb(legend.find(e => e.key === 'terrain:60902')!.color)
    const maxC = Math.max(unknownRgb.r, unknownRgb.g, unknownRgb.b)
    const minC = Math.min(unknownRgb.r, unknownRgb.g, unknownRgb.b)
    const lightness = (maxC + minC) / 510
    assert.ok(lightness < 0.45, `未收录兜底色应保持 DST 暗暖低亮度，实际 lightness=${lightness.toFixed(2)}`)
    assert.ok((maxC - minC) / 255 < 0.25, '未收录兜底色不应出现高饱和糖果色')
  })

  it('图例颜色与图上用的完全同源', () => {
    // 收录的用地板色，没收录的用派生色；两者都必须与 renderTerrain 取到的一致
    const tiles = new Uint16Array([6, 60263])
    const legend = buildTerrainLegend(tiles, DEFAULT_TILE_PALETTE)
    assert.equal(legend.find(entry => entry.key === 'terrain:6')!.color, toHexColor(DEFAULT_TILE_PALETTE[6]!))
    // 派生色不进色板，但两次生成必须一致
    const again = buildTerrainLegend(tiles, DEFAULT_TILE_PALETTE)
    assert.equal(again.find(entry => entry.key === 'terrain:60263')!.color, legend.find(entry => entry.key === 'terrain:60263')!.color)
  })

  it('地形项没有形状，占比之外还带 known', () => {
    const legend = buildTerrainLegend(new Uint16Array([6]), DEFAULT_TILE_PALETTE)
    assert.equal(legend[0]!.kind, 'terrain')
    assert.equal(legend[0]!.shape, null)
    assert.equal(typeof legend[0]!.known, 'boolean')
  })
})

describe('地标图例', () => {
  const mark = (key: string, x = 0, z = 0): MapLandmark => ({ key, x, z })

  it('按分类键分组计数（同一种地标可能有好几处）', () => {
    const legend = buildLandmarkLegend([mark('cave_entrance'), mark('cave_entrance'), mark('pigking')])
    assert.equal(legend.length, 2)
    const cave = legend.find(entry => entry.key === 'landmark:cave_entrance')!
    assert.equal(cave.label, '洞穴入口')
    assert.equal(cave.count, 2)
    assert.equal(cave.ratio, null, '地标没有"占比"这回事')
  })

  it('每类地标各有自己的颜色，不再按"分类"共用一种', () => {
    // 真机反馈：洞穴入口与复活石同属"通道"，用同一种青色时用户分不出来
    const legend = buildLandmarkLegend([mark('cave_entrance'), mark('resurrectionstone'), mark('atrium_gate')])
    const colors = new Set(legend.map(entry => entry.color))
    assert.equal(colors.size, 3, `同类地标也要颜色分得开，实际：${[...colors].join(', ')}`)
  })

  it('形状按分类给：通道圆点、建筑方块、巢穴菱形', () => {
    const legend = buildLandmarkLegend([mark('cave_entrance'), mark('pigking'), mark('dragonfly')])
    const shapeOf = (key: string) => legend.find(entry => entry.key === `landmark:${key}`)!.shape
    assert.equal(shapeOf('cave_entrance'), 'circle')
    assert.equal(shapeOf('pigking'), 'square')
    assert.equal(shapeOf('dragonfly'), 'diamond')
  })

  it('目录里查不到的 key 也有名字与颜色，不会出现空色块', () => {
    const legend = buildLandmarkLegend([mark('some_new_thing')])
    assert.equal(legend[0]!.label, 'some_new_thing')
    assert.match(legend[0]!.color, /^#[0-9a-f]{6}$/)
    assert.equal(legend[0]!.known, true, '地标不存在"未收录"的说法，脚本的名单就是白名单')
  })

  it('没有地标时这一栏整个不出现', () => {
    assert.deepEqual(buildLandmarkLegend([]), [])
  })

  it('目录里每个地标都有独立颜色（19 类两两不撞）', () => {
    const colors = LANDMARK_CATALOG.map(spec => `${spec.color.r},${spec.color.g},${spec.color.b}`)
    assert.equal(new Set(colors).size, colors.length, '有两个地标用了同一个颜色')
  })
})

describe('合并图例', () => {
  it('地形在前、地标在后，且两者都带上', () => {
    const legend = buildLegend({
      tiles: new Uint16Array([6, 7]),
      palette: DEFAULT_TILE_PALETTE,
      landmarks: [{ key: 'pigking', x: 0, z: 0 }],
    })
    assert.deepEqual(legend.map(entry => entry.kind), ['terrain', 'terrain', 'landmark'])
  })

  it('目录与色板对得上：收录的地块一定查得到', () => {
    for (const spec of TILE_CATALOG) {
      assert.equal(isKnownTile(spec.id), true)
      assert.ok(DEFAULT_TILE_PALETTE[spec.id], `地块 ${spec.id} 有目录项却没有颜色`)
    }
  })

  it('真机捕获的 260/263/269/272 已补录进目录并带中文名，合成 ID 保持未收录', () => {
    const legend = buildTerrainLegend(new Uint16Array([260, 263, 269, 272]), DEFAULT_TILE_PALETTE)
    assert.equal(legend.every(entry => entry.known), true)
    const labels = new Map(legend.map(entry => [entry.key, entry.label]))
    assert.equal(labels.get('terrain:260'), '喷气地板')
    assert.equal(labels.get('terrain:263'), '码头地板')
    assert.equal(labels.get('terrain:269'), '灰马赛克地面')
    assert.equal(labels.get('terrain:272'), '地毯地面')

    for (const id of SYNTHETIC_UNCATALOGUED_IDS) {
      assert.equal(isKnownTile(id), false)
    }
  })
})
