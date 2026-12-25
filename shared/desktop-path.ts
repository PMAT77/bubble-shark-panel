const ASCII_SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/

const DANGEROUS_WINDOWS_TOP_DIRS = new Set([
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'users',
  'system volume information',
  '$recycle.bin',
])

/**
 * 规范化 Windows 目录路径：统一分隔符、盘符大写、去除非盘符根目录的尾部反斜杠。
 * 纯前端与桌面主进程共用，不依赖 Node 内置模块。
 */
export function normalizeWindowsDirectoryPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) {
    return ''
  }
  const unified = trimmed.replace(/\//g, '\\')
  const driveMatch = /^([A-Za-z]):(.*)$/.exec(unified)
  if (!driveMatch) {
    return unified.replace(/\\+$/, '')
  }
  const drive = driveMatch[1]!.toUpperCase()
  const rest = driveMatch[2]!
  if (!rest.startsWith('\\')) {
    return `${drive}:${rest}`
  }
  const segments = rest.split('\\').filter(Boolean)
  if (segments.length === 0) {
    return `${drive}:\\`
  }
  return `${drive}:\\${segments.join('\\')}`
}

/** 提取 Windows 绝对路径的大写盘符（例如 `D:\\...` -> `D`）。 */
export function extractWindowsDriveLetter(rawPath: string): string | null {
  const match = /^([A-Za-z]):[\\/]/.exec(rawPath.trim())
  return match ? match[1]!.toUpperCase() : null
}

/** 校验 Windows 桌面端纯英文无空格目录路径，返回错误文案，合法返回 undefined。 */
export function validateDesktopAsciiDirectoryPath(rawPath: string): string | undefined {
  const trimmed = rawPath.trim()
  if (!trimmed) {
    return '目录路径不能为空'
  }
  if (/[\0`$;&|]/.test(trimmed)) {
    return '目录路径包含非法字符'
  }
  if (!/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return '请选择带盘符的 Windows 本地目录（例如 D:\\BubbleSharkData）'
  }
  const rawSegments = trimmed.slice(2).split(/[\\/]+/).filter(Boolean)
  if (rawSegments.length === 0) {
    return '不能直接将磁盘根目录设为数据目录，请建在子文件夹内（例如 D:\\BubbleSharkData）'
  }
  for (const segment of rawSegments) {
    if (segment === '.' || segment === '..') {
      return '路径不能包含中文、空格或特殊字符，请仅使用英文字母、数字、点、下划线或短横线'
    }
  }
  const normalized = normalizeWindowsDirectoryPath(trimmed)
  const segments = normalized.slice(3).split('\\').filter(Boolean)
  if (segments.length === 0) {
    return '不能直接使用磁盘根目录'
  }
  const firstLower = segments[0]!.toLowerCase()
  if (DANGEROUS_WINDOWS_TOP_DIRS.has(firstLower)) {
    return `请勿将游戏目录放在系统或用户目录 (${segments[0]}) 下，建议新建 D:\\BubbleSharkData 等纯英文目录`
  }
  for (const segment of segments) {
    if (segment.endsWith('.') || !ASCII_SAFE_SEGMENT.test(segment)) {
      return '路径不能包含中文、空格或特殊字符，请仅使用英文字母、数字、点、下划线或短横线'
    }
  }
  return undefined
}

/** 比较两个 Windows 目录路径是否等价（忽略大小写与尾部斜杠）。 */
export function isSameWindowsPath(a: string, b: string): boolean {
  const normA = normalizeWindowsDirectoryPath(a)
  const normB = normalizeWindowsDirectoryPath(b)
  if (!normA || !normB) {
    return false
  }
  return normA.toLowerCase() === normB.toLowerCase()
}

/** 判断两个 Windows 目录路径是否相同或存在父子嵌套关系。 */
export function isSameOrNestedWindowsPath(a: string, b: string): boolean {
  const normA = normalizeWindowsDirectoryPath(a).toLowerCase()
  const normB = normalizeWindowsDirectoryPath(b).toLowerCase()
  if (!normA || !normB) {
    return false
  }
  if (normA === normB) {
    return true
  }
  const prefixA = normA.endsWith('\\') ? normA : `${normA}\\`
  const prefixB = normB.endsWith('\\') ? normB : `${normB}\\`
  return normA.startsWith(prefixB) || normB.startsWith(prefixA)
}

/** 校验非便携模式下数据目录或世界目录是否误放入软件安装目录内，防止更新或重装时清空存档。 */
export function validateDesktopDataPathAgainstInstallDir(
  targetPath: string,
  appInstallDir: string | null | undefined,
  options: { isPortable?: boolean } = {},
): string | undefined {
  if (options.isPortable || !appInstallDir?.trim()) {
    return undefined
  }
  if (isSameOrNestedWindowsPath(targetPath, appInstallDir)) {
    return '不能将面板数据或世界目录放在软件安装目录内（更新或重装软件时会清空安装目录导致存档丢失），请选择独立目录（如 D:\\BubbleSharkData）'
  }
  return undefined
}

/** 拼接 Windows 路径并规范化分隔符。 */
export function joinWindowsPath(base: string, ...segments: string[]): string {
  const cleanSegments = segments
    .flatMap(item => item.replace(/\//g, '\\').split('\\'))
    .filter(Boolean)
  const normalizedBase = normalizeWindowsDirectoryPath(base)
  if (!normalizedBase) {
    return cleanSegments.join('\\')
  }
  if (cleanSegments.length === 0) {
    return normalizedBase
  }
  const baseWithSep = normalizedBase.endsWith('\\') ? normalizedBase : `${normalizedBase}\\`
  return normalizeWindowsDirectoryPath(`${baseWithSep}${cleanSegments.join('\\')}`)
}
