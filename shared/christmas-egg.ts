export const CHRISTMAS_COOLDOWN_MS = 30 * 60 * 1000
export const CHRISTMAS_TRAY_RETURN_THRESHOLD_MS = 30 * 60 * 1000
export const CHRISTMAS_MAX_AUTO_TRIGGERS = 4
export const CHRISTMAS_END_HOUR_DEC_26 = 20
export const CHRISTMAS_STORAGE_KEY_PREFIX = 'bsp_christmas_egg'
export const CHRISTMAS_SESSION_KEY_PREFIX = 'bsp_christmas_egg_session'
export const CHRISTMAS_PREVIEW_QUERY_KEY = 'christmas_preview'

export interface StorageLike {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
}

export interface ChristmasWindowInfo {
  active: boolean
  seasonKey: string | null
  preview: boolean
}

export interface ChristmasAutoTriggerRecord {
  count: number
  lastTriggeredAt: number
}

export type ChristmasAutoTriggerReason = 'mount' | 'resume'

export type ChristmasAutoTriggerSkipReason
  = | 'already_shown_in_session'
    | 'hidden_too_short'
    | 'cooldown'
    | 'max_reached'

export interface EvaluateChristmasAutoTriggerParams {
  nowMs: number
  seasonKey: string
  reason: ChristmasAutoTriggerReason
  hiddenDurationMs?: number
  sessionStorage: StorageLike | null
  localStorage: StorageLike | null
}

export interface EvaluateChristmasAutoTriggerResult {
  shouldTrigger: boolean
  skipReason?: ChristmasAutoTriggerSkipReason
  nextCount: number
}

export interface ChristmasBlessing {
  id: string
  title: string
  message: string
  isGolden: boolean
}

export const CHRISTMAS_REGULAR_BLESSINGS: readonly ChristmasBlessing[] = [
  {
    id: 'klaus-sack',
    title: '🎁 拆开克劳斯包裹',
    message: '冬季盛宴快乐！愿你的世界今晚不掉线、不回档、红蓝宝石管够。',
    isGolden: false,
  },
  {
    id: 'thermal-stone',
    title: '🔥 暖石已捂热',
    message: '泡泡鲨递来一块满耐久暖石：愿开服一路暖烘烘，洞穴不刷蠕虫潮。',
    isGolden: false,
  },
  {
    id: 'gingerbread',
    title: '🍪 洞穴姜饼曲奇',
    message: '🎄 圣诞快乐！愿你的 Mod 清单全部绿灯，联机队友个个不偷吃肉干。',
    isGolden: false,
  },
  {
    id: 'deerclops-leave',
    title: '🦌 巨鹿请假通知',
    message: '巨鹿今晚回老家过圣诞了，放心去基地挂机装饰你的冬季盛宴树吧！',
    isGolden: false,
  },
  {
    id: 'feast-tree',
    title: '🌲 树顶星已点亮',
    message: '愿你托管的每一座饥荒世界都像冬季盛宴树一样，整晚星光常亮、零崩溃。',
    isGolden: false,
  },
  {
    id: 'floral-portal',
    title: '✨ 绚丽之门彩灯',
    message: '好朋友已备好火鸡大餐，今晚别忘了叫上队友一起回基地拆礼物！',
    isGolden: false,
  },
  {
    id: 'shark-bubble',
    title: '🦈 泡泡鲨圣诞贺电',
    message: 'Bubbles! 祝你圣诞快乐，存档自动备份稳稳的，回档按钮永远用不上。',
    isGolden: false,
  },
  {
    id: 'winter-feast-tea',
    title: '☕ 热可可与烤栗子',
    message: '屏幕外下不下雪不知道，但泡泡鲨里一定给你留了一份冬夜暖意。',
    isGolden: false,
  },
  {
    id: 'pig-king-gift',
    title: '👑 猪王发红包',
    message: '猪王破天荒放了一把圣诞礼花：愿你出门捡彩蛋，下地遇远古祭坛。',
    isGolden: false,
  },
  {
    id: 'zero-lag',
    title: '🚀 绿延迟祝福',
    message: '圣诞老人已用驯鹿帮你加速路由，愿所有队友全程绿灯不瞬移。',
    isGolden: false,
  },
]

export const CHRISTMAS_GOLDEN_BLESSINGS: readonly ChristmasBlessing[] = [
  {
    id: 'golden-krampus-sack',
    title: '🌟 隐藏金奖 · 坎普斯背包',
    message: '欧气爆棚！你抽中了 10% 隐藏金签：祝你今年 0 炸档、百发百出稀有限定！',
    isGolden: true,
  },
  {
    id: 'golden-crown',
    title: '🌟 隐藏金奖 · 远古皇冠',
    message: '泡泡鲨悄悄给你套上金光护盾：愿你的服务器稳如泰山，快乐常驻一整年。',
    isGolden: true,
  },
  {
    id: 'golden-star',
    title: '🌟 隐藏金奖 · 极光树顶星',
    message: '🎄 罕见金签掉落！试试在空白处敲 xmas 或经典 ↑↑↓↓←→←→BA 召唤大礼雨~',
    isGolden: true,
  },
]

export const CHRISTMAS_CONSOLE_TREE_LINES: readonly string[] = [
  '        ★',
  '       /o\\',
  '      /*  \\',
  '     /  o *\\',
  '    /*  🎄  \\',
  '   /  *  o  *\\',
  '  /o   *   o  \\',
  ' /_____________\\',
  '       |||',
]

export const CHRISTMAS_CONSOLE_GREETING = '🎄 Merry Christmas from BubbleSharkPanel! 愿你的世界 0 崩溃、常伴好朋友。'

const CHRISTMAS_GREETING_WHITELIST = new Set([
  '圣诞快乐',
  '圣诞节快乐',
  '平安夜快乐',
  '祝你圣诞快乐',
  '祝圣诞快乐',
  '泡泡鲨圣诞快乐',
  '圣诞老人',
  '圣诞彩蛋',
  '圣诞祝福',
  '冬季盛宴快乐',
  'merry christmas',
  'happy christmas',
  'merry xmas',
  'happy xmas',
  'xmas',
  'christmas',
])

const CHRISTMAS_DIAGNOSTIC_EXCLUSION_RE = /(报错|崩溃|故障|怎么|排查|修复|为什么|无法|打不开|mod|模组|日志|重启|问题|失败|异常|error|crash|bug|fix|log|help)/i

function safeGetItem(storage: StorageLike | null, key: string): string | null {
  if (!storage) return null
  try {
    return storage.getItem(key)
  }
  catch {
    return null
  }
}

function safeSetItem(storage: StorageLike | null, key: string, value: string): void {
  if (!storage) return
  try {
    storage.setItem(key, value)
  }
  catch {
    // 忽略隐身模式 / 存储配额异常，确保主流程不受影响
  }
}

function getStorageKey(seasonKey: string): string {
  return `${CHRISTMAS_STORAGE_KEY_PREFIX}:${seasonKey}`
}

function getSessionKey(seasonKey: string): string {
  return `${CHRISTMAS_SESSION_KEY_PREFIX}:${seasonKey}`
}

function readTriggerRecord(storage: StorageLike | null, seasonKey: string): ChristmasAutoTriggerRecord {
  const raw = safeGetItem(storage, getStorageKey(seasonKey))
  if (!raw) {
    return { count: 0, lastTriggeredAt: 0 }
  }
  try {
    const parsed = JSON.parse(raw) as Partial<ChristmasAutoTriggerRecord> | null
    const count = typeof parsed?.count === 'number' && Number.isFinite(parsed.count) && parsed.count >= 0
      ? Math.floor(parsed.count)
      : 0
    const lastTriggeredAt = typeof parsed?.lastTriggeredAt === 'number' && Number.isFinite(parsed.lastTriggeredAt) && parsed.lastTriggeredAt >= 0
      ? parsed.lastTriggeredAt
      : 0
    return { count, lastTriggeredAt }
  }
  catch {
    return { count: 0, lastTriggeredAt: 0 }
  }
}

function writeTriggerRecord(storage: StorageLike | null, seasonKey: string, record: ChristmasAutoTriggerRecord): void {
  safeSetItem(storage, getStorageKey(seasonKey), JSON.stringify(record))
}

export function isChristmasPreviewSearch(search: string | undefined | null): boolean {
  if (!search) return false
  const normalized = search.startsWith('?') ? search.slice(1) : search
  try {
    const params = new URLSearchParams(normalized)
    const raw = params.get(CHRISTMAS_PREVIEW_QUERY_KEY)?.trim().toLowerCase()
    return raw === '1' || raw === 'true'
  }
  catch {
    return false
  }
}

export function getChristmasWindowInfo(
  now: Date = new Date(),
  options?: { forcePreview?: boolean },
): ChristmasWindowInfo {
  const year = now.getFullYear()
  const month = now.getMonth() + 1
  const day = now.getDate()
  const hour = now.getHours()

  const isInNaturalWindow = month === 12 && (day === 25 || (day === 26 && hour < CHRISTMAS_END_HOUR_DEC_26))
  if (isInNaturalWindow) {
    return {
      active: true,
      seasonKey: String(year),
      preview: false,
    }
  }
  if (options?.forcePreview) {
    return {
      active: true,
      seasonKey: `${year}-preview`,
      preview: true,
    }
  }
  return {
    active: false,
    seasonKey: null,
    preview: false,
  }
}

export function evaluateChristmasAutoTrigger(
  params: EvaluateChristmasAutoTriggerParams,
): EvaluateChristmasAutoTriggerResult {
  const { nowMs, seasonKey, reason, hiddenDurationMs = 0, sessionStorage, localStorage } = params
  const sessionKey = getSessionKey(seasonKey)
  const record = readTriggerRecord(localStorage, seasonKey)

  if (reason === 'mount') {
    if (safeGetItem(sessionStorage, sessionKey) === '1') {
      return {
        shouldTrigger: false,
        skipReason: 'already_shown_in_session',
        nextCount: record.count,
      }
    }
    safeSetItem(sessionStorage, sessionKey, '1')
    if (record.count >= CHRISTMAS_MAX_AUTO_TRIGGERS) {
      return {
        shouldTrigger: false,
        skipReason: 'max_reached',
        nextCount: record.count,
      }
    }
    if (record.lastTriggeredAt > 0 && nowMs - record.lastTriggeredAt < CHRISTMAS_COOLDOWN_MS) {
      return {
        shouldTrigger: false,
        skipReason: 'cooldown',
        nextCount: record.count,
      }
    }
    const nextCount = record.count + 1
    writeTriggerRecord(localStorage, seasonKey, { count: nextCount, lastTriggeredAt: nowMs })
    return {
      shouldTrigger: true,
      nextCount,
    }
  }

  if (hiddenDurationMs < CHRISTMAS_TRAY_RETURN_THRESHOLD_MS) {
    return {
      shouldTrigger: false,
      skipReason: 'hidden_too_short',
      nextCount: record.count,
    }
  }
  if (record.count >= CHRISTMAS_MAX_AUTO_TRIGGERS) {
    return {
      shouldTrigger: false,
      skipReason: 'max_reached',
      nextCount: record.count,
    }
  }
  if (record.lastTriggeredAt > 0 && nowMs - record.lastTriggeredAt < CHRISTMAS_COOLDOWN_MS) {
    return {
      shouldTrigger: false,
      skipReason: 'cooldown',
      nextCount: record.count,
    }
  }
  const nextCount = record.count + 1
  safeSetItem(sessionStorage, sessionKey, '1')
  writeTriggerRecord(localStorage, seasonKey, { count: nextCount, lastTriggeredAt: nowMs })
  return {
    shouldTrigger: true,
    nextCount,
  }
}

export function pickChristmasBlessing(options?: {
  lastId?: string | null
  randomFn?: () => number
}): ChristmasBlessing {
  const randomFn = options?.randomFn ?? Math.random
  const lastId = options?.lastId ?? null
  const isGolden = randomFn() < 0.1
  const pool = isGolden ? CHRISTMAS_GOLDEN_BLESSINGS : CHRISTMAS_REGULAR_BLESSINGS
  const candidates = pool.filter(item => item.id !== lastId)
  const effectivePool = candidates.length > 0 ? candidates : pool
  const index = Math.min(
    effectivePool.length - 1,
    Math.max(0, Math.floor(randomFn() * effectivePool.length)),
  )
  return effectivePool[index]!
}

export function isChristmasGreetingPrompt(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 32) {
    return false
  }
  if (CHRISTMAS_DIAGNOSTIC_EXCLUSION_RE.test(trimmed)) {
    return false
  }
  const normalized = trimmed
    .toLowerCase()
    .replaceAll(/[！!？?。.,，~～·、\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim()
  if (!normalized) {
    return false
  }
  return CHRISTMAS_GREETING_WHITELIST.has(normalized)
}

export function buildChristmasAiReply(options?: {
  lastId?: string | null
  randomFn?: () => number
}): { markdown: string, blessing: ChristmasBlessing } {
  const blessing = pickChristmasBlessing(options)
  const markdown = [
    `### ${blessing.title}`,
    '',
    blessing.message,
    '',
    '> 🤫 **小彩蛋**：在页面空白处敲 `xmas` 或经典的 `↑↑↓↓←→←→BA`，可以随时再召唤一场圣诞掉落雨哦！（本条回复由本地生成，**0 Token 消耗**）',
  ].join('\n')
  return { markdown, blessing }
}
