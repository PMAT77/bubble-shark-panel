/**
 * 饥荒联机版（DST）官方私有区（PUA）Emoji 字典。
 *
 * 码位严格限定为已验证的 U+F0000–U+F002F（48 枚），
 * 与 `src/assets/fonts/dst-emoji.woff` 及真实 DST 游戏内表情编码一一对应。
 */

export type DstEmojiCategoryId = 'creatures' | 'items' | 'camp' | 'status'
export type DstEmojiFilterCategory = 'all' | DstEmojiCategoryId

export interface DstEmojiItem {
  codePoint: number
  char: string
  code: string
  label: string
  keywords: readonly string[]
  category: DstEmojiCategoryId
}

export interface DstEmojiCategoryTab {
  id: DstEmojiFilterCategory
  label: string
}

export const DST_EMOJI_CATEGORIES: readonly DstEmojiCategoryTab[] = [
  { id: 'all', label: '全部' },
  { id: 'creatures', label: '生物' },
  { id: 'items', label: '装备' },
  { id: 'camp', label: '营地' },
  { id: 'status', label: '状态' },
]

interface DstEmojiSeed {
  codePoint: number
  code: string
  label: string
  keywords: readonly string[]
  category: DstEmojiCategoryId
}

const DST_EMOJI_SEEDS: readonly DstEmojiSeed[] = [
  { codePoint: 0xF0000, code: 'arcane', label: '魔法骷髅', keywords: ['魔法', '暗影', 'magic', 'skull'], category: 'camp' },
  { codePoint: 0xF0001, code: 'beefalo', label: '皮弗娄牛', keywords: ['牛', '疯牛', '牦牛', 'cow'], category: 'creatures' },
  { codePoint: 0xF0002, code: 'chest', label: '木箱', keywords: ['箱子', '储物箱', 'box'], category: 'items' },
  { codePoint: 0xF0003, code: 'chester', label: '切斯特', keywords: ['小切', '宠物箱', '眼骨'], category: 'creatures' },
  { codePoint: 0xF0004, code: 'crockpot', label: '烹饪锅', keywords: ['锅', '做饭', '料理', 'pot'], category: 'items' },
  { codePoint: 0xF0005, code: 'eyeball', label: '巨鹿眼球', keywords: ['眼球', '巨鹿', '独眼巨鹿', 'deerclops'], category: 'creatures' },
  { codePoint: 0xF0006, code: 'faketeeth', label: '假牙', keywords: ['牙齿', '齿轮', '发条', 'teeth'], category: 'status' },
  { codePoint: 0xF0007, code: 'farm', label: '农田', keywords: ['农场', '种田', '种菜'], category: 'camp' },
  { codePoint: 0xF0008, code: 'fire', label: '火焰', keywords: ['火', '着火', 'flame'], category: 'camp' },
  { codePoint: 0xF0009, code: 'ghost', label: '幽灵', keywords: ['阿飘', '鬼', '死亡'], category: 'creatures' },
  { codePoint: 0xF000A, code: 'grave', label: '墓碑', keywords: ['坟墓', '墓', '挖坟'], category: 'status' },
  { codePoint: 0xF000B, code: 'hambat', label: '火腿棒', keywords: ['武器', '肉棒', 'weapon'], category: 'items' },
  { codePoint: 0xF000C, code: 'hammer', label: '锤子', keywords: ['拆家', '工具'], category: 'items' },
  { codePoint: 0xF000D, code: 'heart', label: '红心', keywords: ['爱心', '生命', '血量', '告密的心', 'hp', 'health'], category: 'status' },
  { codePoint: 0xF000E, code: 'hunger', label: '饥饿', keywords: ['饱食度', '肚子', '饿'], category: 'status' },
  { codePoint: 0xF000F, code: 'lightbulb', label: '荧光果', keywords: ['灯泡', '照明', '果', 'bulb'], category: 'items' },
  { codePoint: 0xF0010, code: 'pig', label: '猪人', keywords: ['猪', '猪哥', '猪王', 'pigman'], category: 'creatures' },
  { codePoint: 0xF0011, code: 'poop', label: '便便', keywords: ['粪便', '肥料', '粑粑', 'manure'], category: 'status' },
  { codePoint: 0xF0012, code: 'redgem', label: '红宝石', keywords: ['宝石', 'gem'], category: 'items' },
  { codePoint: 0xF0013, code: 'sanity', label: '理智', keywords: ['脑残', '脑残值', '精神', 'san', 'brain'], category: 'status' },
  { codePoint: 0xF0014, code: 'sciencemachine', label: '科学机器', keywords: ['一本', '科技', 'science'], category: 'camp' },
  { codePoint: 0xF0015, code: 'skull', label: '骷髅', keywords: ['头骨', '骨头', '死亡', 'death'], category: 'status' },
  { codePoint: 0xF0016, code: 'tophat', label: '高礼帽', keywords: ['礼帽', '帽子', 'hat'], category: 'items' },
  { codePoint: 0xF0017, code: 'web', label: '蜘蛛网', keywords: ['蛛网', '蜘蛛', '蜘蛛丝', 'silk', 'spider'], category: 'creatures' },
  { codePoint: 0xF0018, code: 'battle', label: '长矛', keywords: ['战斗', '武器', 'spear', 'fight'], category: 'items' },
  { codePoint: 0xF0019, code: 'flex', label: '肌肉', keywords: ['大力士', '力量', '强壮', 'strong'], category: 'status' },
  { codePoint: 0xF001A, code: 'gold', label: '金块', keywords: ['黄金', '金子', 'nugget'], category: 'items' },
  { codePoint: 0xF001B, code: 'torch', label: '火把', keywords: ['火炬', '照明'], category: 'items' },
  { codePoint: 0xF001C, code: 'abigail', label: '阿比盖尔', keywords: ['鬼妹', '温蒂', 'wendy'], category: 'creatures' },
  { codePoint: 0xF001D, code: 'alchemy', label: '炼金引擎', keywords: ['二本', '科技'], category: 'camp' },
  { codePoint: 0xF001E, code: 'backpack', label: '背包', keywords: ['包', '草包', 'bag'], category: 'items' },
  { codePoint: 0xF001F, code: 'beehive', label: '蜂窝', keywords: ['蜂巢', '蜜蜂', '蜂蜜', 'bee'], category: 'creatures' },
  { codePoint: 0xF0020, code: 'berry', label: '浆果丛', keywords: ['浆果', '果子', 'bush'], category: 'camp' },
  { codePoint: 0xF0021, code: 'carrot', label: '胡萝卜', keywords: ['萝卜', '菜'], category: 'camp' },
  { codePoint: 0xF0022, code: 'egg', label: '煎蛋', keywords: ['鸡蛋', '蛋'], category: 'camp' },
  { codePoint: 0xF0023, code: 'eyeplant', label: '眼球草', keywords: ['食人花', '花', 'lureplant'], category: 'creatures' },
  { codePoint: 0xF0024, code: 'firepit', label: '石头火坑', keywords: ['火坑', '营火', '篝火'], category: 'camp' },
  { codePoint: 0xF0025, code: 'horn', label: '牛角', keywords: ['号角', '牛帽'], category: 'items' },
  { codePoint: 0xF0026, code: 'meat', label: '大肉', keywords: ['肉丸', '烤肉', '肉', 'meatballs'], category: 'camp' },
  { codePoint: 0xF0027, code: 'refine', label: '精炼', keywords: ['紫宝石', '木板', '石砖'], category: 'camp' },
  { codePoint: 0xF0028, code: 'salt', label: '盐', keywords: ['盐晶', '咸鱼', '调味'], category: 'camp' },
  { codePoint: 0xF0029, code: 'shadow', label: '暗影操控器', keywords: ['三本', '魔法二本', '暗影'], category: 'camp' },
  { codePoint: 0xF002A, code: 'shovel', label: '铲子', keywords: ['铁铲', '工具'], category: 'items' },
  { codePoint: 0xF002B, code: 'thumbsup', label: '点赞', keywords: ['赞', '好评', '大拇指', 'like', 'good'], category: 'status' },
  { codePoint: 0xF002C, code: 'trap', label: '陷阱', keywords: ['草陷阱', '抓兔子'], category: 'camp' },
  { codePoint: 0xF002D, code: 'trophy', label: '奖杯', keywords: ['冠军', '第一', '胜利', 'win'], category: 'status' },
  { codePoint: 0xF002E, code: 'wave', label: '挥手', keywords: ['打招呼', '你好', '欢迎', '嗨', 'hi', 'hello'], category: 'status' },
  { codePoint: 0xF002F, code: 'wormhole', label: '虫洞', keywords: ['传送', '跳虫洞'], category: 'creatures' },
]

export const DST_EMOJIS: readonly DstEmojiItem[] = DST_EMOJI_SEEDS.map(seed => ({
  ...seed,
  char: String.fromCodePoint(seed.codePoint),
}))

export const DST_EMOJI_BY_CODE_POINT: ReadonlyMap<number, DstEmojiItem> = new Map(
  DST_EMOJIS.map(item => [item.codePoint, item]),
)

export const DST_EMOJI_RECENT_STORAGE_KEY = 'bsp:dst-emoji-recent'
export const DST_EMOJI_RECENT_LIMIT = 8

/** 按关键词与分组过滤饥荒表情（支持中文名称、别名、短代码及十六进制码位） */
export function filterDstEmojis(
  query: string,
  category: DstEmojiFilterCategory = 'all',
): DstEmojiItem[] {
  const normalizedQuery = query.trim().toLowerCase().replace(/^:+|:+$/g, '')
  return DST_EMOJIS.filter((item) => {
    if (category !== 'all' && item.category !== category) {
      return false
    }
    if (!normalizedQuery) {
      return true
    }
    if (item.label.toLowerCase().includes(normalizedQuery)) {
      return true
    }
    if (item.code.includes(normalizedQuery)) {
      return true
    }
    const hex = item.codePoint.toString(16).toLowerCase()
    if (hex.includes(normalizedQuery) || `u+${hex}`.includes(normalizedQuery)) {
      return true
    }
    return item.keywords.some(keyword => keyword.toLowerCase().includes(normalizedQuery))
  })
}

function getDefaultStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  if (typeof globalThis === 'undefined' || !('localStorage' in globalThis)) {
    return null
  }
  try {
    return globalThis.localStorage
  }
  catch {
    return null
  }
}

function sanitizeRecentCodePoints(rawList: unknown): number[] {
  if (!Array.isArray(rawList)) {
    return []
  }
  const seen = new Set<number>()
  const result: number[] = []
  for (const entry of rawList) {
    if (typeof entry !== 'number' || !Number.isInteger(entry)) {
      continue
    }
    if (!DST_EMOJI_BY_CODE_POINT.has(entry) || seen.has(entry)) {
      continue
    }
    seen.add(entry)
    result.push(entry)
    if (result.length >= DST_EMOJI_RECENT_LIMIT) {
      break
    }
  }
  return result
}

/** 读取最近使用的饥荒 Emoji 码位列表（异常时返回空数组） */
export function loadRecentDstEmojiCodePoints(
  storage: Pick<Storage, 'getItem'> | null = getDefaultStorage(),
): number[] {
  if (!storage) {
    return []
  }
  try {
    const raw = storage.getItem(DST_EMOJI_RECENT_STORAGE_KEY)
    if (!raw) {
      return []
    }
    return sanitizeRecentCodePoints(JSON.parse(raw))
  }
  catch {
    return []
  }
}

/** 记录一次点击并置顶，最多保留 8 枚 */
export function recordRecentDstEmojiCodePoint(
  codePoint: number,
  current?: readonly number[],
  storage: Pick<Storage, 'getItem' | 'setItem'> | null = getDefaultStorage(),
): number[] {
  const base = current !== undefined
    ? sanitizeRecentCodePoints([...current])
    : loadRecentDstEmojiCodePoints(storage)

  if (!DST_EMOJI_BY_CODE_POINT.has(codePoint)) {
    return base
  }

  const next = [codePoint, ...base.filter(cp => cp !== codePoint)].slice(0, DST_EMOJI_RECENT_LIMIT)
  if (storage) {
    try {
      storage.setItem(DST_EMOJI_RECENT_STORAGE_KEY, JSON.stringify(next))
    }
    catch {
      // 隐私模式或存储配额受限时静默忽略持久化，保留内存列表即可
    }
  }
  return next
}
