import path from 'node:path'
import process from 'node:process'

const DANGEROUS_WINDOWS_PATHS = [
  'Windows',
  'Program Files',
  'Program Files (x86)',
  'ProgramData',
  'Users',
]
/** Linux 系统目录黑名单：实例目录不得落入（对 POSIX 绝对路径生效） */
const DANGEROUS_POSIX_PREFIXES = [
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/boot',
  '/proc',
  '/sys',
  '/dev',
  '/run',
  '/root',
]

const ASCII_SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/

export interface InstallPathValidationOptions {
  /** 实例根目录（BSP_INSTANCES_ROOT） */
  instancesRoot?: string
  /** instances-root=必须位于实例根目录之下；缺省时仅做危险目录过滤（兼容既有实例的启动/删除） */
  policy?: 'instances-root' | 'any'
  /** 显式覆盖目标平台（默认取 process.platform，便于跨平台单测） */
  platform?: NodeJS.Platform
}

function isWindowsDrivePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value)
}

export function validateWindowsAsciiInstallPath(rawPath: string): string | undefined {
  const normalized = path.win32.normalize(rawPath)
  if (!isWindowsDrivePath(normalized)) {
    return 'Windows 安装路径必须包含盘符根目录（例如 D:\\BubbleSharkData\\instances\\demo）'
  }
  const rest = normalized.slice(3)
  const segments = rest.split(/[\\/]+/).filter(Boolean)
  if (segments.length === 0) {
    return '安装路径不能为磁盘根目录'
  }
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || segment.endsWith('.') || !ASCII_SAFE_SEGMENT.test(segment)) {
      return 'Windows 安装路径不能包含中文、空格或特殊字符，仅允许字母、数字、点、下划线和短横线（例如 D:\\BubbleSharkData\\instances\\demo）'
    }
  }
  return undefined
}

export function validateInstallPath(rawPath: string, options: InstallPathValidationOptions = {}): string | undefined {
  const platform = options.platform ?? process.platform
  if (!rawPath) {
    return '安装路径不能为空'
  }
  const isWinInput = platform === 'win32' && isWindowsDrivePath(rawPath)
  const pathOps = isWinInput ? path.win32 : path
  if (!pathOps.isAbsolute(rawPath) && !(platform === 'win32' && /^[A-Za-z]:/.test(rawPath))) {
    return '安装路径必须为绝对路径'
  }
  if (/[\0`$;&|]/.test(rawPath)) {
    return '安装路径包含危险字符'
  }
  const normalized = pathOps.normalize(rawPath)
  const segments = normalized.split(/[\\/]/).filter(Boolean)
  if (segments.includes('..')) {
    return '安装路径不能包含上级目录跳转'
  }
  const resolved = pathOps.resolve(normalized)
  const root = pathOps.parse(resolved).root
  if (resolved === root) {
    return '安装路径不能为磁盘根目录'
  }
  if (platform === 'win32' && (isWindowsDrivePath(resolved) || !rawPath.startsWith('/'))) {
    const blocked = DANGEROUS_WINDOWS_PATHS.map((item) => {
      return path.win32.resolve(root, item).toLowerCase()
    })
    const resolvedLower = resolved.toLowerCase()
    if (blocked.some(item => resolvedLower === item || resolvedLower.startsWith(`${item}\\`))) {
      return '安装路径命中过滤规则，请使用业务目录'
    }
    const asciiError = validateWindowsAsciiInstallPath(resolved)
    if (asciiError) {
      return asciiError
    }
  }
  // Linux 系统目录黑名单：防止实例目录（以及删除时的 rmSync -rf）触达 /etc、/usr 等。
  if (resolved.startsWith('/')) {
    const resolvedLower = resolved.toLowerCase()
    if (DANGEROUS_POSIX_PREFIXES.some(item => resolvedLower === item || resolvedLower.startsWith(`${item}/`))) {
      return '安装路径命中系统目录过滤规则，请使用实例数据目录'
    }
  }
  // 创建实例时强制收敛到实例根目录，杜绝"实例管理员≈宿主 root"的挂载提权路径。
  if (options.policy === 'instances-root' && options.instancesRoot) {
    const instancesRoot = pathOps.resolve(options.instancesRoot)
    const relative = pathOps.relative(instancesRoot, resolved)
    if (relative === '' || relative.startsWith('..') || pathOps.isAbsolute(relative)) {
      return '安装路径必须位于实例数据目录（BSP_INSTANCES_ROOT）之下；如确需自定义目录，请设置 BSP_INSTALL_PATH_POLICY=any 并自行承担隔离风险'
    }
  }
}

export type InstallPathConflictRelation = 'same' | 'ancestor' | 'descendant'

function isPosixAbsolutePath(rawPath: string): boolean {
  return rawPath.startsWith('/')
}

/**
 * 规范化用于冲突比对的安装路径：
 * - Windows 盘符路径（或 win32 平台下的非 POSIX 路径）统一为反斜杠、去除非根目录尾斜杠并转小写；
 * - POSIX 路径使用 posix 规范化并保留大小写敏感。
 */
export function normalizeComparableInstallPath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = rawPath.trim()
  if (isWindowsDrivePath(trimmed) || (platform === 'win32' && !isPosixAbsolutePath(trimmed))) {
    const resolved = path.win32.resolve(path.win32.normalize(trimmed))
    const root = path.win32.parse(resolved).root
    const trimmedSep = resolved.length > root.length ? resolved.replace(/[\\/]+$/, '') : resolved
    return trimmedSep.toLowerCase()
  }
  const resolved = path.posix.resolve(path.posix.normalize(trimmed))
  const trimmedSep = resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved
  return trimmedSep
}

/**
 * 判断 targetPath 与 existingPath 的空间关系：
 * - `same`: 同一目录；
 * - `ancestor`: targetPath 是 existingPath 的父目录（删除 targetPath 会连带删除 existingPath）；
 * - `descendant`: targetPath 位于 existingPath 内部。
 */
export function classifyInstallPathConflict(
  targetPath: string,
  existingPath: string,
  platform: NodeJS.Platform = process.platform,
): InstallPathConflictRelation | null {
  const targetIsWin = isWindowsDrivePath(targetPath.trim()) || (platform === 'win32' && !isPosixAbsolutePath(targetPath.trim()))
  const existingIsWin = isWindowsDrivePath(existingPath.trim()) || (platform === 'win32' && !isPosixAbsolutePath(existingPath.trim()))
  if (targetIsWin !== existingIsWin) {
    return null
  }
  const sep = targetIsWin ? '\\' : '/'
  const normTarget = normalizeComparableInstallPath(targetPath, platform)
  const normExisting = normalizeComparableInstallPath(existingPath, platform)
  if (normTarget === normExisting) {
    return 'same'
  }
  const targetPrefix = normTarget.endsWith(sep) ? normTarget : `${normTarget}${sep}`
  const existingPrefix = normExisting.endsWith(sep) ? normExisting : `${normExisting}${sep}`
  if (normTarget.startsWith(existingPrefix)) {
    return 'descendant'
  }
  if (normExisting.startsWith(targetPrefix)) {
    return 'ancestor'
  }
  return null
}

/** 在同节点实例列表中查找与目标安装目录重叠（相同或父子嵌套）的首个实例 */
export function findConflictingInstallPathInstance<T extends { id: string, name: string, installPath?: string | null }>(
  targetPath: string,
  instances: readonly T[],
  options: { excludeInstanceId?: string, platform?: NodeJS.Platform } = {},
): { instance: T, relation: InstallPathConflictRelation } | undefined {
  for (const instance of instances) {
    if (options.excludeInstanceId && instance.id === options.excludeInstanceId) {
      continue
    }
    const existingPath = instance.installPath?.trim()
    if (!existingPath) {
      continue
    }
    const relation = classifyInstallPathConflict(targetPath, existingPath, options.platform)
    if (relation) {
      return { instance, relation }
    }
  }
  return undefined
}

/** 删除实例前检查待删目录是否仍被其他实例共享或包裹其他实例，避免连带删盘 */
export function hasProtectedInstallPathReference<T extends { id: string, installPath?: string | null }>(
  targetPath: string,
  instances: readonly T[],
  options: { excludeInstanceId: string, platform?: NodeJS.Platform },
): boolean {
  for (const instance of instances) {
    if (instance.id === options.excludeInstanceId) {
      continue
    }
    const existingPath = instance.installPath?.trim()
    if (!existingPath) {
      continue
    }
    const relation = classifyInstallPathConflict(targetPath, existingPath, options.platform)
    if (relation === 'same' || relation === 'ancestor') {
      return true
    }
  }
  return false
}
