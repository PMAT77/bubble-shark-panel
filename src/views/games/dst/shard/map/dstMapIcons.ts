/**
 * DST 墨线手绘风小地图矢量图标集（透明底、粗深棕黑描边、复古高对比填色）。
 *
 * 采用结构化 SVG 图元描述（不使用 v-html），可直接内嵌到地图主 SVG `<g>` 中
 * 或由独立 `<svg>` 图标组件渲染，确保任意缩放清晰锐利且零 XSS 风险。
 */

export type SvgPrimitive =
  | { tag: 'path', d: string, fill?: string, stroke?: string, strokeWidth?: number }
  | { tag: 'circle', cx: number, cy: number, r: number, fill?: string, stroke?: string, strokeWidth?: number }
  | { tag: 'ellipse', cx: number, cy: number, rx: number, ry: number, fill?: string, stroke?: string, strokeWidth?: number, transform?: string }
  | { tag: 'polygon', points: string, fill?: string, stroke?: string, strokeWidth?: number }
  | { tag: 'rect', x: number, y: number, width: number, height: number, rx?: number, fill?: string, stroke?: string, strokeWidth?: number }

export interface DstMapIconDefinition {
  /** 图标主色调（高亮环、筛选点缀使用） */
  accent: string
  /** viewBox="-14 -14 28 28" 内的手绘矢量图元 */
  elements: readonly SvgPrimitive[]
}

const INK = '#18120c'

const ICONS: Record<string, DstMapIconDefinition> = {
  // —— 世界入口与洞穴 ——
  cave_entrance_open: {
    accent: '#38bdf8',
    elements: [
      { tag: 'ellipse', cx: 0, cy: 4, rx: 11, ry: 7.2, fill: '#7c7468', stroke: INK, strokeWidth: 2 },
      { tag: 'ellipse', cx: 0, cy: 4, rx: 7.2, ry: 4.5, fill: '#151210', stroke: INK, strokeWidth: 1.5 },
      { tag: 'path', d: 'M-9,1 C-8,-5 -3,-8 2,-7 C7,-6 10,-2 9,2', fill: '#9a9082', stroke: INK, strokeWidth: 1.8 },
      { tag: 'path', d: 'M-3,3 L-3,-3.5 M3,3 L3,-3.5 M-3,0 L3,0 M-3,-2.5 L3,-2.5', fill: 'none', stroke: '#dfa957', strokeWidth: 1.6 },
    ],
  },
  cave_entrance: {
    accent: '#94a3b8',
    elements: [
      { tag: 'path', d: 'M-10,6 L-8,-3 L-2,-8.5 L6,-6.5 L10,2 L8,7 Z', fill: '#8b8479', stroke: INK, strokeWidth: 2 },
      { tag: 'path', d: 'M-6,5 L-3,-2 L3,-3.5 L6,4 Z', fill: '#a9a194', stroke: INK, strokeWidth: 1.3 },
      { tag: 'path', d: 'M-2,-2 L1,3 M2,-5 L0,0', fill: 'none', stroke: '#443f39', strokeWidth: 1.4 },
    ],
  },
  cave_exit: {
    accent: '#f59e0b',
    elements: [
      { tag: 'ellipse', cx: 0, cy: 6.5, rx: 9.2, ry: 4.2, fill: '#3f362d', stroke: INK, strokeWidth: 1.9 },
      { tag: 'path', d: 'M-4,6.5 L-4,-8.5 M4,6.5 L4,-8.5 M-4,-5.5 L4,-5.5 M-4,-1.5 L4,-1.5 M-4,2.5 L4,2.5', fill: 'none', stroke: '#e8bc70', strokeWidth: 2.2 },
      { tag: 'polygon', points: '0,-12.5 -4,-8.2 4,-8.2', fill: '#fef08a', stroke: INK, strokeWidth: 1.4 },
    ],
  },

  // —— 传送通道 ——
  multiplayer_portal: {
    accent: '#f472b6',
    elements: [
      { tag: 'path', d: 'M-9.5,8.5 L-8.5,-4 C-7.5,-10.5 7.5,-10.5 8.5,-4 L9.5,8.5 L5,8.5 L4,-3 C3,-6.5 -3,-6.5 -4,-3 L-5,8.5 Z', fill: '#a69b8e', stroke: INK, strokeWidth: 1.9 },
      { tag: 'ellipse', cx: 0, cy: 1.2, rx: 3.8, ry: 5.5, fill: '#c084fc', stroke: INK, strokeWidth: 1.3 },
      { tag: 'circle', cx: 0, cy: 0, r: 1.8, fill: '#fef08a', stroke: 'none' },
    ],
  },
  wormhole: {
    accent: '#34d399',
    elements: [
      { tag: 'ellipse', cx: 0, cy: 1, rx: 10.2, ry: 7.4, fill: '#945b51', stroke: INK, strokeWidth: 1.9 },
      { tag: 'ellipse', cx: 0, cy: 1, rx: 6.4, ry: 4.5, fill: '#391920', stroke: INK, strokeWidth: 1.4 },
      { tag: 'path', d: 'M-6,-2.2 L-4,1 L-2,-2.2 M2,-2.2 L4,1 L6,-2.2 M-5.2,4.2 L-3,1.5 L-0.8,4.2 M0.8,4.2 L3,1.5 L5.2,4.2', fill: '#f6eedb', stroke: INK, strokeWidth: 1 },
    ],
  },
  resurrectionstone: {
    accent: '#e879f9',
    elements: [
      { tag: 'polygon', points: '-10,3 -4.5,-4 4.5,-4 10,3 5,8.5 -5,8.5', fill: '#625e59', stroke: INK, strokeWidth: 1.8 },
      { tag: 'rect', x: -7.5, y: -8.5, width: 3.2, height: 9.5, rx: 1, fill: '#8e7b6b', stroke: INK, strokeWidth: 1.5 },
      { tag: 'rect', x: 4.3, y: -8.5, width: 3.2, height: 9.5, rx: 1, fill: '#8e7b6b', stroke: INK, strokeWidth: 1.5 },
      { tag: 'circle', cx: 0, cy: 2, r: 2.3, fill: '#f3d5ff', stroke: 'none' },
    ],
  },
  atrium_gate: {
    accent: '#818cf8',
    elements: [
      { tag: 'polygon', points: '-9.5,8 -8,-7 0,-11 8,-7 9.5,8 5,8 4,-4 0,-6.5 -4,-4 -5,8', fill: '#6b6778', stroke: INK, strokeWidth: 1.8 },
      { tag: 'ellipse', cx: 0, cy: 2, rx: 3.6, ry: 4.8, fill: '#6366f1', stroke: INK, strokeWidth: 1.2 },
      { tag: 'circle', cx: 0, cy: 1.5, r: 1.5, fill: '#e0e7ff', stroke: 'none' },
    ],
  },

  // —— 首领 Boss ——
  dragonfly: {
    accent: '#ef4444',
    elements: [
      { tag: 'ellipse', cx: -6.5, cy: -3.2, rx: 5.2, ry: 3, transform: 'rotate(-25 -6.5 -3.2)', fill: '#fca5a5', stroke: INK, strokeWidth: 1.5 },
      { tag: 'ellipse', cx: 6.5, cy: -3.2, rx: 5.2, ry: 3, transform: 'rotate(25 6.5 -3.2)', fill: '#fca5a5', stroke: INK, strokeWidth: 1.5 },
      { tag: 'circle', cx: 0, cy: 1.2, r: 6.8, fill: '#dc2626', stroke: INK, strokeWidth: 1.9 },
      { tag: 'circle', cx: -2.5, cy: -0.4, r: 1.8, fill: '#fef08a', stroke: INK, strokeWidth: 1 },
      { tag: 'circle', cx: 2.5, cy: -0.4, r: 1.8, fill: '#fef08a', stroke: INK, strokeWidth: 1 },
    ],
  },
  beequeenhive: {
    accent: '#fb923c',
    elements: [
      { tag: 'path', d: 'M-8.2,7.2 C-10,1 -6,-8 0,-9 C6,-8 10,1 8.2,7.2 Z', fill: '#f59e0b', stroke: INK, strokeWidth: 1.8 },
      { tag: 'polygon', points: '-4.2,-8 -2.2,-12.2 0,-9 2.2,-12.2 4.2,-8', fill: '#fef08a', stroke: INK, strokeWidth: 1.3 },
      { tag: 'circle', cx: 0, cy: 1.2, r: 2.8, fill: '#3b1d0c', stroke: 'none' },
    ],
  },
  antlion: {
    accent: '#f97316',
    elements: [
      { tag: 'ellipse', cx: 0, cy: 4.2, rx: 9.6, ry: 5, fill: '#d97706', stroke: INK, strokeWidth: 1.8 },
      { tag: 'polygon', points: '-6,2 -9.5,-6.5 -2,-2 0,-7.5 2,-2 9.5,-6.5 6,2', fill: '#ea580c', stroke: INK, strokeWidth: 1.7 },
      { tag: 'circle', cx: -2.5, cy: 2.2, r: 1.2, fill: '#fef9c3', stroke: 'none' },
      { tag: 'circle', cx: 2.5, cy: 2.2, r: 1.2, fill: '#fef9c3', stroke: 'none' },
    ],
  },
  klaus_sack: {
    accent: '#e53935',
    elements: [
      { tag: 'path', d: 'M-7.5,7.5 C-9,2 -6.5,-4 -3,-6 L3,-6 C6.5,-4 9,2 7.5,7.5 Z', fill: '#b91c1c', stroke: INK, strokeWidth: 1.8 },
      { tag: 'path', d: 'M-4,-6 L-6,-10 L0,-8 L6,-10 L4,-6 Z', fill: '#dc2626', stroke: INK, strokeWidth: 1.5 },
      { tag: 'path', d: 'M-4.5,-5 L4.5,-5', fill: 'none', stroke: '#fbbf24', strokeWidth: 2 },
      { tag: 'circle', cx: 0, cy: 1.5, r: 2.2, fill: '#fde68a', stroke: INK, strokeWidth: 1.1 },
    ],
  },
  crabking: {
    accent: '#26a69a',
    elements: [
      { tag: 'ellipse', cx: 0, cy: 3, rx: 8.8, ry: 5.8, fill: '#0d9488', stroke: INK, strokeWidth: 1.8 },
      { tag: 'path', d: 'M-8,0 C-11,-4 -9,-9 -5,-7 C-6,-4 -5,-2 -4,-1', fill: '#14b8a6', stroke: INK, strokeWidth: 1.6 },
      { tag: 'path', d: 'M8,0 C11,-4 9,-9 5,-7 C6,-4 5,-2 4,-1', fill: '#14b8a6', stroke: INK, strokeWidth: 1.6 },
      { tag: 'polygon', points: '-3.5,-2 -2,-7 0,-3.5 2,-7 3.5,-2', fill: '#facc15', stroke: INK, strokeWidth: 1.2 },
    ],
  },
  minotaur: {
    accent: '#ab47bc',
    elements: [
      { tag: 'path', d: 'M-7.5,6.5 L-8.5,-2 L0,-6.5 L8.5,-2 L7.5,6.5 Z', fill: '#7c527a', stroke: INK, strokeWidth: 1.8 },
      { tag: 'path', d: 'M-7,-2 C-11,-5 -11,-9 -6,-10 M7,-2 C11,-5 11,-9 6,-10', fill: 'none', stroke: '#f3ead8', strokeWidth: 2.3 },
      { tag: 'circle', cx: -2.6, cy: 0.5, r: 1.4, fill: '#facc15', stroke: 'none' },
      { tag: 'circle', cx: 2.6, cy: 0.5, r: 1.4, fill: '#facc15', stroke: 'none' },
    ],
  },
  toadstool_cap: {
    accent: '#7cb342',
    elements: [
      { tag: 'rect', x: -3.2, y: 1, width: 6.4, height: 6.5, rx: 1.5, fill: '#d6ccb4', stroke: INK, strokeWidth: 1.6 },
      { tag: 'path', d: 'M-10,2 C-10,-7 -4,-10 0,-10 C4,-10 10,-7 10,2 Z', fill: '#65a30d', stroke: INK, strokeWidth: 1.8 },
      { tag: 'circle', cx: -4, cy: -3.5, r: 1.7, fill: '#ecfccb', stroke: 'none' },
      { tag: 'circle', cx: 3.5, cy: -4.5, r: 1.9, fill: '#ecfccb', stroke: 'none' },
    ],
  },

  // —— 关键据点 ——
  pigking: {
    accent: '#facc15',
    elements: [
      { tag: 'ellipse', cx: 0, cy: 2.2, rx: 10, ry: 7.8, fill: '#f0b4a2', stroke: INK, strokeWidth: 1.8 },
      { tag: 'polygon', points: '-6,-5 -5,-11.5 -1,-7.2 2,-11.5 6,-5', fill: '#f5c542', stroke: INK, strokeWidth: 1.6 },
      { tag: 'ellipse', cx: 0, cy: 3.2, rx: 4.2, ry: 2.8, fill: '#e08f7b', stroke: INK, strokeWidth: 1.3 },
      { tag: 'circle', cx: -1.4, cy: 3.2, r: 0.9, fill: INK, stroke: 'none' },
      { tag: 'circle', cx: 1.4, cy: 3.2, r: 0.9, fill: INK, stroke: 'none' },
      { tag: 'circle', cx: -4.2, cy: -1, r: 1.1, fill: INK, stroke: 'none' },
      { tag: 'circle', cx: 4.2, cy: -1, r: 1.1, fill: INK, stroke: 'none' },
    ],
  },
  oasislake: {
    accent: '#22d3ee',
    elements: [
      { tag: 'ellipse', cx: 0, cy: 3.2, rx: 10.4, ry: 5.8, fill: '#38bdf8', stroke: INK, strokeWidth: 1.7 },
      { tag: 'ellipse', cx: -1, cy: 3.2, rx: 5.8, ry: 2.8, fill: '#bae6fd', stroke: 'none' },
      { tag: 'path', d: 'M5,1 C5,-4 7,-7 9,-9.2', fill: 'none', stroke: '#855a34', strokeWidth: 2.2 },
      { tag: 'path', d: 'M9,-9.2 C5,-11.2 2,-9 4.2,-6.2 M9,-9.2 C12,-11.2 13.8,-8 10.8,-6', fill: '#4ade80', stroke: INK, strokeWidth: 1.2 },
    ],
  },
  moonbase: {
    accent: '#cbd5e1',
    elements: [
      { tag: 'polygon', points: '-9.2,6.5 -6,-5 0,-9.5 6,-5 9.2,6.5', fill: '#cbd5e1', stroke: INK, strokeWidth: 1.8 },
      { tag: 'path', d: 'M-2,-4.2 A4,4 0 1,0 3.2,2.2 A3.2,3.2 0 1,1 -2,-4.2 Z', fill: '#38bdf8', stroke: INK, strokeWidth: 1.1 },
    ],
  },
  glommerstatue: {
    accent: '#f472b6',
    elements: [
      { tag: 'polygon', points: '-7,7.5 -5.5,-5 0,-9.5 5.5,-5 7,7.5', fill: '#9ca3af', stroke: INK, strokeWidth: 1.8 },
      { tag: 'circle', cx: 0, cy: -1, r: 3.8, fill: '#f9a8d4', stroke: INK, strokeWidth: 1.3 },
      { tag: 'circle', cx: -1.3, cy: -1.2, r: 0.9, fill: INK, stroke: 'none' },
      { tag: 'circle', cx: 1.3, cy: -1.2, r: 0.9, fill: INK, stroke: 'none' },
    ],
  },
  walrus_camp: {
    accent: '#7dd3fc',
    elements: [
      { tag: 'path', d: 'M-10,6.5 C-10,-5 -5,-9.2 0,-9.2 C5,-9.2 10,-5 10,6.5 Z', fill: '#dcebf7', stroke: INK, strokeWidth: 1.8 },
      { tag: 'path', d: 'M-3.2,6.5 L-3.2,0.2 C-3.2,-2.4 3.2,-2.4 3.2,0.2 L3.2,6.5 Z', fill: '#1e293b', stroke: INK, strokeWidth: 1.4 },
      { tag: 'path', d: 'M-8,0 L8,0', fill: 'none', stroke: '#93b4ce', strokeWidth: 1.2 },
    ],
  },
  hermithouse: {
    accent: '#a1887f',
    elements: [
      { tag: 'polygon', points: '-9.5,0 0,-8.8 9.5,0', fill: '#0284c7', stroke: INK, strokeWidth: 1.8 },
      { tag: 'rect', x: -7, y: 0, width: 14, height: 7.5, fill: '#d6c1a3', stroke: INK, strokeWidth: 1.7 },
      { tag: 'rect', x: -2.2, y: 2.2, width: 4.4, height: 5.3, fill: '#452b18', stroke: 'none' },
    ],
  },
  monkeyqueen: {
    accent: '#ffb300',
    elements: [
      { tag: 'circle', cx: 0, cy: 1.5, r: 7.5, fill: '#92400e', stroke: INK, strokeWidth: 1.8 },
      { tag: 'ellipse', cx: 0, cy: 3.2, rx: 4.8, ry: 3.5, fill: '#e5b887', stroke: INK, strokeWidth: 1.2 },
      { tag: 'polygon', points: '-5.5,-5 -4,-11 0,-7.5 4,-11 5.5,-5', fill: '#fbbf24', stroke: INK, strokeWidth: 1.4 },
    ],
  },
  ancient_altar: {
    accent: '#d4af37',
    elements: [
      { tag: 'polygon', points: '-9,7.5 -6,-3 0,-9.5 6,-3 9,7.5', fill: '#ca8a04', stroke: INK, strokeWidth: 1.8 },
      { tag: 'polygon', points: '0,-6.5 3.6,0 0,4.5 -3.6,0', fill: '#fef08a', stroke: INK, strokeWidth: 1.3 },
    ],
  },
  octopusking: {
    accent: '#f4511e',
    elements: [
      { tag: 'circle', cx: 0, cy: 0, r: 7.2, fill: '#ea580c', stroke: INK, strokeWidth: 1.8 },
      { tag: 'polygon', points: '-4.5,-6 -3.2,-11 0,-7.8 3.2,-11 4.5,-6', fill: '#facc15', stroke: INK, strokeWidth: 1.3 },
      { tag: 'path', d: 'M-7,5 Q-4,9 -1,6 Q2,9 5,6 Q7,9 9,5', fill: 'none', stroke: '#ea580c', strokeWidth: 2 },
    ],
  },

  // —— 密集资源（默认收起） ——
  pighouse: {
    accent: '#fb923c',
    elements: [
      { tag: 'polygon', points: '-7.8,0 0,-7.5 7.8,0', fill: '#b45309', stroke: INK, strokeWidth: 1.7 },
      { tag: 'rect', x: -5.8, y: 0, width: 11.6, height: 7, fill: '#d6b485', stroke: INK, strokeWidth: 1.6 },
      { tag: 'rect', x: -1.8, y: 2.2, width: 3.6, height: 4.8, fill: '#3a2312', stroke: 'none' },
    ],
  },
  mermhouse: {
    accent: '#4db6ac',
    elements: [
      { tag: 'polygon', points: '-8,1 -1,-7.8 8,0', fill: '#0f766e', stroke: INK, strokeWidth: 1.7 },
      { tag: 'polygon', points: '-6,1 6,0 5,7.2 -5.5,7.2', fill: '#6b8e78', stroke: INK, strokeWidth: 1.6 },
      { tag: 'rect', x: -1.8, y: 2.4, width: 3.6, height: 4.8, fill: '#1f2937', stroke: 'none' },
    ],
  },
  tallbirdnest: {
    accent: '#fde047',
    elements: [
      { tag: 'ellipse', cx: 0, cy: 3.5, rx: 8.2, ry: 4.6, fill: '#92673d', stroke: INK, strokeWidth: 1.6 },
      { tag: 'ellipse', cx: 0, cy: 0, rx: 3.8, ry: 5, fill: '#38bdf8', stroke: INK, strokeWidth: 1.5 },
      { tag: 'circle', cx: -1, cy: -1.2, r: 1.1, fill: '#e0f2fe', stroke: 'none' },
    ],
  },
  spiderden: {
    accent: '#c4b5fd',
    elements: [
      { tag: 'path', d: 'M-7.5,6.5 C-8.5,1 -4.2,-7.2 0,-8.4 C4.2,-7.2 8.5,1 7.5,6.5 Z', fill: '#ece8e1', stroke: INK, strokeWidth: 1.7 },
      { tag: 'path', d: 'M-5.2,2 L5.2,0 M-4.2,-2.2 L4.2,-3.2', fill: 'none', stroke: '#8f887d', strokeWidth: 1.1 },
    ],
  },
  rabbithole: {
    accent: '#bcaaa4',
    elements: [
      { tag: 'ellipse', cx: 0, cy: 2.5, rx: 8.2, ry: 4.8, fill: '#a1887f', stroke: INK, strokeWidth: 1.6 },
      { tag: 'ellipse', cx: 0, cy: 2.8, rx: 4.8, ry: 2.6, fill: '#1f1916', stroke: 'none' },
    ],
  },
  beehive: {
    accent: '#eab308',
    elements: [
      { tag: 'ellipse', cx: 0, cy: 1, rx: 6.8, ry: 7.6, fill: '#eab308', stroke: INK, strokeWidth: 1.7 },
      { tag: 'circle', cx: 2, cy: 0, r: 1.9, fill: INK, stroke: 'none' },
    ],
  },
  tentacle: {
    accent: '#db2777',
    elements: [
      { tag: 'path', d: 'M-3.5,7.5 C-4.5,1 2.2,-2 0,-8.5 C3.4,-5 5.2,1 3.2,7.5 Z', fill: '#a855f7', stroke: INK, strokeWidth: 1.7 },
      { tag: 'circle', cx: -0.5, cy: 2, r: 1.2, fill: '#f472b6', stroke: 'none' },
      { tag: 'circle', cx: 1.2, cy: -2.2, r: 1.1, fill: '#f472b6', stroke: 'none' },
    ],
  },
}

const FALLBACK_ICON: DstMapIconDefinition = {
  accent: '#f59e0b',
  elements: [
    { tag: 'circle', cx: 0, cy: 0, r: 6.5, fill: '#f59e0b', stroke: INK, strokeWidth: 1.8 },
    { tag: 'circle', cx: 0, cy: 0, r: 2.2, fill: '#fef3c7', stroke: 'none' },
  ],
}

/**
 * 解析地标图标定义：优先匹配具体 prefab（例如 `cave_entrance_open` 区分已开/关闭洞口），
 * 未命中再按地标 key 匹配，最后兜底。
 */
export function resolveDstMapIcon(key: string, prefab?: string): DstMapIconDefinition {
  if (prefab && ICONS[prefab]) {
    return ICONS[prefab]
  }
  const normalizedKey = key.startsWith('landmark:') ? key.slice('landmark:'.length) : key
  return ICONS[normalizedKey] ?? FALLBACK_ICON
}
