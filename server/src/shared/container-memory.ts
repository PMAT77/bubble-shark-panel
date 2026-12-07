import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { kbToMb, readProcMeminfoKb } from './proc-meminfo'

const DEFAULT_CGROUP_V2_ROOT = '/sys/fs/cgroup'
const DEFAULT_CGROUP_V1_MEMORY_ROOT = '/sys/fs/cgroup/memory'
const DEFAULT_MOUNTINFO_PATH = '/proc/self/mountinfo'

/** 过滤 cgroup v1 中未配置限制时的内核哨兵大值（约 >= 1 PiB） */
const CGROUP_UNLIMITED_THRESHOLD_BYTES = 1024 * 1024 * 1024 * 1024 * 1024

const NETWORK_FS_TYPES = new Set([
  'nfs',
  'nfs4',
  'cifs',
  'smb3',
  'smbfs',
  'sshfs',
  'fuse.sshfs',
  'glusterfs',
  'fuse.glusterfs',
  'ceph',
  'fuse.ceph',
  '9p',
])

export interface CgroupPathsOverride {
  cgroupV2Root?: string
  cgroupV1MemoryRoot?: string
}

export interface ContainerMemoryStatus {
  limitBytes: number | null
  usageBytes: number | null
  version: 'v2' | 'v1' | 'none'
}

export interface EffectiveMemoryReading {
  totalMb: number | null
  availableMb: number | null
  swapFreeMb: number | null
  swapTotalMb: number | null
  cgroupLimited: boolean
}

export interface PathFilesystemInfo {
  fsType: string | null
  mountPoint: string | null
  isNetworkFs: boolean
}

function readTrimmedFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8').trim()
  }
  catch {
    return null
  }
}

function parsePositiveIntegerBytes(raw: string | null): number | null {
  if (!raw || raw === 'max' || raw === 'infinity' || !/^\d+$/.test(raw)) {
    return null
  }
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0 || value >= CGROUP_UNLIMITED_THRESHOLD_BYTES) {
    return null
  }
  return value
}

/**
 * 读取容器内存上限与当前用量（优先 cgroup v2，回退 cgroup v1；宿主机无容器限额时返回 null）。
 */
export function readContainerMemoryStatus(
  paths: CgroupPathsOverride = {},
  hostTotalBytes: number = os.totalmem(),
): ContainerMemoryStatus {
  const v2Root = paths.cgroupV2Root ?? DEFAULT_CGROUP_V2_ROOT
  const v2MaxRaw = readTrimmedFile(path.join(v2Root, 'memory.max'))
  if (v2MaxRaw !== null) {
    const v2Limit = parsePositiveIntegerBytes(v2MaxRaw)
    const v2Usage = parsePositiveIntegerBytes(readTrimmedFile(path.join(v2Root, 'memory.current')))
    const limited = v2Limit !== null && (!Number.isFinite(hostTotalBytes) || hostTotalBytes <= 0 || v2Limit < hostTotalBytes)
    return {
      limitBytes: limited ? v2Limit : null,
      usageBytes: v2Usage,
      version: 'v2',
    }
  }

  const v1Root = paths.cgroupV1MemoryRoot ?? DEFAULT_CGROUP_V1_MEMORY_ROOT
  const v1MaxRaw = readTrimmedFile(path.join(v1Root, 'memory.limit_in_bytes'))
  if (v1MaxRaw !== null) {
    const v1Limit = parsePositiveIntegerBytes(v1MaxRaw)
    const v1Usage = parsePositiveIntegerBytes(readTrimmedFile(path.join(v1Root, 'memory.usage_in_bytes')))
    const limited = v1Limit !== null && (!Number.isFinite(hostTotalBytes) || hostTotalBytes <= 0 || v1Limit < hostTotalBytes)
    return {
      limitBytes: limited ? v1Limit : null,
      usageBytes: v1Usage,
      version: 'v1',
    }
  }

  return {
    limitBytes: null,
    usageBytes: null,
    version: 'none',
  }
}

/**
 * 读取进程可见的有效内存（宿主 `/proc/meminfo` 与容器 cgroup 上限取较小值）。
 * 老内核缺少 `/proc/pressure/memory` 时不会主动访问或报错。
 */
export function readEffectiveMemoryReading(options: {
  cgroup?: CgroupPathsOverride
  hostTotalMb?: number | null
  hostAvailableMb?: number | null
  swapFreeMb?: number | null
  swapTotalMb?: number | null
} = {}): EffectiveMemoryReading {
  const hostTotalMb = options.hostTotalMb !== undefined ? options.hostTotalMb : kbToMb(readProcMeminfoKb('MemTotal'))
  const hostAvailableMb = options.hostAvailableMb !== undefined ? options.hostAvailableMb : kbToMb(readProcMeminfoKb('MemAvailable'))
  const swapFreeMb = options.swapFreeMb !== undefined ? options.swapFreeMb : kbToMb(readProcMeminfoKb('SwapFree'))
  const swapTotalMb = options.swapTotalMb !== undefined ? options.swapTotalMb : kbToMb(readProcMeminfoKb('SwapTotal'))

  const hostTotalBytes = hostTotalMb !== null ? hostTotalMb * 1024 * 1024 : os.totalmem()
  const cgroup = readContainerMemoryStatus(options.cgroup, hostTotalBytes)
  if (cgroup.limitBytes === null) {
    return {
      totalMb: hostTotalMb ?? Math.round(os.totalmem() / (1024 * 1024)),
      availableMb: hostAvailableMb,
      swapFreeMb,
      swapTotalMb,
      cgroupLimited: false,
    }
  }

  const cgroupLimitMb = Math.round(cgroup.limitBytes / (1024 * 1024))
  const effectiveTotalMb = hostTotalMb !== null ? Math.min(hostTotalMb, cgroupLimitMb) : cgroupLimitMb
  const cgroupFreeMb = cgroup.usageBytes !== null
    ? Math.max(0, Math.round((cgroup.limitBytes - cgroup.usageBytes) / (1024 * 1024)))
    : null
  const effectiveAvailableMb = hostAvailableMb !== null && cgroupFreeMb !== null
    ? Math.min(hostAvailableMb, cgroupFreeMb)
    : cgroupFreeMb ?? hostAvailableMb

  return {
    totalMb: effectiveTotalMb,
    availableMb: effectiveAvailableMb,
    swapFreeMb,
    swapTotalMb,
    cgroupLimited: true,
  }
}

function unescapeMountinfoPath(raw: string): string {
  return raw
    .replace(/\\040/g, ' ')
    .replace(/\\011/g, '\t')
    .replace(/\\012/g, '\n')
    .replace(/\\134/g, '\\')
}

/**
 * 解析 `/proc/self/mountinfo` 识别目标路径所在挂载点与文件系统类型，
 * 用于在 NAS 环境下提示用户避免把 SQLite 数据库挂载在 NFS/SMB 网络共享上。
 */
export function parseMountinfoFilesystemType(
  mountinfoContent: string,
  targetPath: string,
): PathFilesystemInfo {
  const normalizedTarget = path.posix.resolve(targetPath)
  let bestMountPoint: string | null = null
  let bestFsType: string | null = null

  for (const line of mountinfoContent.split(/\r?\n/)) {
    if (!line.trim()) {
      continue
    }
    const separatorIdx = line.indexOf(' - ')
    if (separatorIdx < 0) {
      continue
    }
    const leftFields = line.slice(0, separatorIdx).split(' ')
    const rightFields = line.slice(separatorIdx + 3).split(' ')
    if (leftFields.length < 5 || rightFields.length < 1) {
      continue
    }
    const mountPoint = path.posix.resolve(unescapeMountinfoPath(leftFields[4]!))
    const fsType = rightFields[0]?.trim() || null
    if (!fsType) {
      continue
    }
    const matches = mountPoint === '/'
      ? normalizedTarget.startsWith('/')
      : normalizedTarget === mountPoint || normalizedTarget.startsWith(`${mountPoint}/`)
    if (!matches) {
      continue
    }
    if (!bestMountPoint || mountPoint.length > bestMountPoint.length) {
      bestMountPoint = mountPoint
      bestFsType = fsType
    }
  }

  return {
    fsType: bestFsType,
    mountPoint: bestMountPoint,
    isNetworkFs: bestFsType ? NETWORK_FS_TYPES.has(bestFsType.toLowerCase()) : false,
  }
}

export function detectPathFilesystemType(
  targetPath: string,
  mountinfoPath: string = DEFAULT_MOUNTINFO_PATH,
): PathFilesystemInfo {
  const content = readTrimmedFile(mountinfoPath)
  if (!content) {
    return { fsType: null, mountPoint: null, isNetworkFs: false }
  }
  return parseMountinfoFilesystemType(content, targetPath)
}
