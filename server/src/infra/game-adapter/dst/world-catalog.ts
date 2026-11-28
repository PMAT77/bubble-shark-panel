import fs from 'node:fs'
import path from 'node:path'
import { readServerIni } from './server-ini'
import { CAVES_PRESETS, MASTER_PRESETS, parseWorldgenOverride } from './worldgen-override'

export interface ClusterWorldInspection {
  directory: string
  configured: boolean
  settings: ReturnType<typeof readServerIni>
  kind: 'surface' | 'caves' | null
  worldgenPreset: string | null
  hasWorldgenOverrides: boolean
  warnings: string[]
}

function readWorldFile(directory: string, name: string, warnings: string[]): string | null {
  const file = path.join(directory, name)
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile()) {
      warnings.push(`${name} 不是普通文件，未读取`)
      return null
    }
    if (stat.size > 1024 * 1024) {
      warnings.push(`${name} 超过 1 MiB，未读取`)
      return null
    }
    return fs.readFileSync(file, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warnings.push(`无法读取 ${name}`)
    return null
  }
}

/**
 * 只读清点真实世界。无配置的传统目录仍保留，额外目录须有 server.ini。
 * 地图类型来自预设，角色来自 INI，目录名不决定两者；不跟随世界目录或配置文件链接。
 * 此处发现世界不等于接管或启动世界。
 */
export function inspectClusterWorlds(clusterPath: string): ClusterWorldInspection[] {
  let entries: fs.Dirent[]
  try { entries = fs.readdirSync(clusterPath, { withFileTypes: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const legacy = ['Master', 'Caves']
  const directories = entries.filter(entry => entry.isDirectory() && !entry.isSymbolicLink()
    && (legacy.includes(entry.name) || fs.existsSync(path.join(clusterPath, entry.name, 'server.ini'))))
    .map(entry => entry.name)
    .sort((a, b) => {
      const rank = (name: string) => legacy.includes(name) ? legacy.indexOf(name) : legacy.length
      return rank(a) - rank(b) || a.localeCompare(b, 'en')
    })
  return directories.map((directory) => {
    const root = path.join(clusterPath, directory)
    const warnings: string[] = []
    const content = readWorldFile(root, 'server.ini', warnings)
    const settings = readServerIni(content ?? '')
    const worldgen = readWorldFile(root, 'worldgenoverride.lua', warnings)
      ?? readWorldFile(root, 'leveldataoverride.lua', warnings)
    const worldgenConfig = worldgen === null ? null : parseWorldgenOverride(worldgen)
    const worldgenPreset = worldgenConfig?.preset ?? null
    const kind = worldgenPreset !== null && (MASTER_PRESETS as string[]).includes(worldgenPreset) ? 'surface'
      : worldgenPreset !== null && (CAVES_PRESETS as string[]).includes(worldgenPreset) ? 'caves' : null
    if (content === null) warnings.push('未读到 server.ini，无法确认世界身份和端口')
    if (kind === null) warnings.push('无法确认地图类型，需核对世界预设')
    return { directory, configured: content !== null, settings, kind, worldgenPreset,
      hasWorldgenOverrides: Object.keys(worldgenConfig?.overrides ?? {}).length > 0, warnings }
  })
}
