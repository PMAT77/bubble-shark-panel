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
