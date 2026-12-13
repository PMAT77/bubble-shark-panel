/**
 * 面板生成的占位名：导入存档时只有 workshop ID，订阅时还没拿到创意工坊元数据。
 * 这些都不是真实 Mod 名，拿到 modinfo.lua 名称或工坊标题后应当替换。
 */
const PLACEHOLDER_MOD_NAME_PATTERN = /^(?:workshop-\d+|workshop\s+mod\s+\d+|工坊\s*\d+)$/i

/** 判断是否为面板生成的占位名（workshop-<id> / Workshop Mod <id> / 工坊 <id>） */
export function isPlaceholderModName(name: string): boolean {
  return PLACEHOLDER_MOD_NAME_PATTERN.test(name.trim())
}
