import type { LobbyPlatform, LobbyRoomSummaryDto, LobbySortBy } from '@/api/modules/lobby'

export const LOBBY_PLATFORM_OPTIONS: Array<{ label: string, value: LobbyPlatform }> = [
  { label: 'Steam', value: 'Steam' },
  { label: 'WeGame', value: 'Rail' },
  { label: 'Switch', value: 'Switch' },
]

export const LOBBY_MODE_OPTIONS = [
  { label: '全部模式', value: 'all' },
  { label: '生存', value: 'survival' },
  { label: '无尽', value: 'endless' },
  { label: '荒野', value: 'wilderness' },
  { label: '轻松', value: 'relaxed' },
  { label: '合作', value: 'cooperative' },
  { label: '社交', value: 'social' },
  { label: '疯狂', value: 'madness' },
  { label: '竞争', value: 'competitive' },
]

export const LOBBY_SEASON_OPTIONS = [
  { label: '全部季节', value: 'all' },
  { label: '秋', value: 'autumn' },
  { label: '冬', value: 'winter' },
  { label: '春', value: 'spring' },
  { label: '夏', value: 'summer' },
]

export const LOBBY_SORT_OPTIONS: Array<{ label: string, value: LobbySortBy }> = [
  { label: '人数高到低', value: 'players_desc' },
  { label: '人数低到高', value: 'players_asc' },
  { label: '天数高到低', value: 'day_desc' },
  { label: '名称 A→Z', value: 'name_asc' },
]

const REGION_SHORT_LABELS: Record<string, string> = {
  'ap-east-1': '香港',
  'ap-southeast-1': '新加坡',
  'ap-northeast-1': '东京',
  'us-east-1': '美东',
  'us-west-1': '美西',
  'eu-central-1': '法兰克福',
  'eu-west-1': '爱尔兰',
  'sa-east-1': '圣保罗',
}

const GAME_MODE_LABELS: Record<string, string> = {
  survival: '生存',
  endless: '无尽',
  wilderness: '荒野',
  relaxed: '轻松',
  easy: '轻松',
  darkandwildernes: '暗无天日',
  lightsout: '暗无天日',
  cooperative: '合作',
  social: '社交',
  madness: '疯狂',
  competitive: '竞争',
  oceanfishing: '海钓',
  lavaarena: '熔炉',
  quagmire: '暴食',
}

const SEASON_LABELS: Record<string, string> = {
  autumn: '秋',
  winter: '冬',
  spring: '春',
  summer: '夏',
}

const CHARACTER_LABELS_ZH: Record<string, string> = {
  wilson: '威尔逊',
  willow: '薇洛',
  wolfgang: '沃尔夫冈',
  wendy: '温蒂',
  wx78: 'WX-78',
  wickerbottom: '薇克巴顿',
  woodie: '伍迪',
  wes: '韦斯',
  waxwell: '麦斯威尔',
  wathgrithr: '薇格弗德',
  webber: '韦伯',
  winona: '薇诺娜',
  warly: '沃利',
  wortox: '沃拓克斯',
  wormwood: '沃姆伍德',
  wurt: '沃特',
  walter: '沃尔特',
  wanda: '旺达',
  wonkey: '芜猴',
}

/** 已被单独列或徽标呈现、无需在标签区重复展示的纯英文机器标签 */
const REDUNDANT_TAG_SET = new Set([
  'survival',
  'endless',
  'wilderness',
  'relaxed',
  'easy',
  'cooperative',
  'social',
  'madness',
  'competitive',
  'pvp',
  'mods',
  'dedicated',
  'password',
])

const KNOWN_TAG_TRANSLATIONS: Record<string, string> = {
  'simplified chinese': '简体中文',
  '简体中文 (simplified chinese)': '简体中文',
  'traditional chinese': '繁体中文',
  '繁體中文 (traditional chinese)': '繁体中文',
  'english': '英语',
  'japanese': '日语',
  'korean': '韩语',
  'russian': '俄语',
  'caves': '含洞穴',
  'cave': '含洞穴',
  'official': '官方',
  'klei': '官方',
  'beginners': '新手友好',
  'friendly': '友好',
  'longterm': '长期',
  'casual': '休闲',
  'hardcore': '硬核',
}

/**
 * 清洗并中文化 Klei 大厅房间原始 tags：
 * - 过滤游戏内部机器码（如 WS:AA 世界设置压缩码、KLEI_ 内部前缀）；
 * - 过滤与「模式 / Mod / PvP / 专用服」列或徽标重复的英文标签；
 * - 将语言和常见官方标签规范化为简洁中文，保留房主自定义标签并去重。
 */
export function normalizeLobbyDisplayTags(
  rawTags: readonly string[],
  room?: Pick<LobbyRoomSummaryDto, 'mode' | 'intent'>,
): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  const modeKey = room?.mode?.trim().toLowerCase() ?? ''
  const intentKey = room?.intent?.trim().toLowerCase() ?? ''

  for (const raw of rawTags) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    // 跳过 DST 服务端自动生成的世界设置简码（WS:...）等机器标签
    if (/^ws:[a-z0-9_-]+$/i.test(trimmed) || /^klei_[a-z0-9_-]+$/i.test(trimmed)) {
      continue
    }
    const lower = trimmed.toLowerCase()
    if (REDUNDANT_TAG_SET.has(lower) || lower === modeKey || lower === intentKey) {
      continue
    }
    // 去掉 "中文名 (english)" 里的冗余英文括号
    let display = KNOWN_TAG_TRANSLATIONS[lower] ?? trimmed
    if (display === trimmed && /^[\u4e00-\u9fa5]+\s*\([a-z\s-]+\)$/i.test(trimmed)) {
      display = trimmed.replace(/\s*\([a-z\s-]+\)$/i, '').trim()
    }
    const dedupKey = display.toLowerCase()
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    result.push(display)
  }
  return result
}

export function formatLobbyRegionShort(regionId: string): string {
  return REGION_SHORT_LABELS[regionId] ?? regionId
}

export function formatLobbyMode(mode: string, intent?: string): string {
  const m = mode.trim().toLowerCase()
  if (m && GAME_MODE_LABELS[m]) return GAME_MODE_LABELS[m]
  const i = (intent ?? '').trim().toLowerCase()
  if (i && GAME_MODE_LABELS[i]) return GAME_MODE_LABELS[i]
  return mode || intent || '未知'
}

export function formatLobbySeason(season: string): string {
  const s = season.trim().toLowerCase()
  return SEASON_LABELS[s] ?? (season || '未知')
}

export function formatDstCharacterName(prefab: string): string {
  const key = prefab.trim().toLowerCase()
  if (!key) return '选人中'
  return CHARACTER_LABELS_ZH[key] ?? prefab
}

export function formatLobbyCacheTime(iso: string | null | undefined): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('zh-CN', { hour12: false })
}
