import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { app } from 'electron'
import type { LocalKleiSaveCandidate } from '@shared/contracts/desktop-ipc'

const execFileAsync = promisify(execFile)

export function parseClusterIniName(content: string): string | null {
  const match = /^\s*cluster_name\s*=\s*(.+?)\s*$/m.exec(content)
  if (!match) return null
  const val = match[1]?.trim()
  return val || null
}

export function countModsInOverrides(content: string): number {
  const ids = new Set<string>()
  const regex = /workshop-(\d+)/g
  let m: RegExpExecArray | null
  while ((m = regex.exec(content)) !== null) {
    if (m[1]) ids.add(m[1])
  }
  return ids.size
}

function measureDirStats(dirPath: string, depth = 0): { sizeBytes: number, latestMtimeMs: number } {
  if (depth > 5) {
    return { sizeBytes: 0, latestMtimeMs: 0 }
  }
  let sizeBytes = 0
  let latestMtimeMs = 0
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(dirPath, entry.name)
      try {
        if (entry.isDirectory()) {
          const child = measureDirStats(full, depth + 1)
          sizeBytes += child.sizeBytes
          if (child.latestMtimeMs > latestMtimeMs) latestMtimeMs = child.latestMtimeMs
        }
        else if (entry.isFile()) {
          const st = fs.statSync(full)
          sizeBytes += st.size
          if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs
        }
      }
      catch {
        // ignore unreadable entries
      }
    }
  }
  catch {
    // ignore unreadable directory
  }
  return { sizeBytes, latestMtimeMs }
}

async function queryWindowsDocumentsPathFromRegistry(): Promise<string | null> {
  if (process.platform !== 'win32') return null
  try {
    const { stdout } = await execFileAsync('reg.exe', [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders',
      '/v',
      'Personal',
    ], { timeout: 3_000 })
    const match = /Personal\s+REG_(?:EXPAND_)?SZ\s+(.+)/i.exec(stdout)
    if (!match?.[1]) return null
    const raw = match[1].trim().replace(/%([^%]+)%/g, (_, key: string) => process.env[key] ?? `%${key}%`)
    return path.resolve(raw)
  }
  catch {
    return null
  }
}

export async function collectKleiSearchRoots(explicitRoots?: string[]): Promise<Array<{ dir: string, label: string }>> {
  if (explicitRoots && explicitRoots.length > 0) {
    return explicitRoots.map((dir, index) => ({ dir: path.resolve(dir), label: index === 0 ? '本机存档' : `本机目录 ${index + 1}` }))
  }

  const seen = new Set<string>()
  const candidates: Array<{ dir: string, label: string }> = []
  const add = (docRoot: string | null | undefined, label: string) => {
    const trimmed = docRoot?.trim()
    if (!trimmed) return
    const target = path.resolve(trimmed, 'Klei', 'DoNotStarveTogether')
    const key = process.platform === 'win32' ? target.toLowerCase() : target
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ dir: target, label })
  }

  try {
    add(app.getPath('documents'), '文档目录')
  }
  catch {
    // ignore outside Electron app lifecycle
  }
  const regDocs = await queryWindowsDocumentsPathFromRegistry()
  add(regDocs, '系统文档目录')
  add(path.join(os.homedir(), 'Documents'), '用户文档')
  if (process.env.OneDrive) {
    add(path.join(process.env.OneDrive, 'Documents'), 'OneDrive 文档')
  }
  if (process.env.OneDriveConsumer) {
    add(path.join(process.env.OneDriveConsumer, 'Documents'), 'OneDrive 个人文档')
  }

  return candidates
}

function scanClusterDir(clusterPath: string, sourceLabel: string): LocalKleiSaveCandidate | null {
  const clusterIniPath = path.join(clusterPath, 'cluster.ini')
  if (!fs.existsSync(clusterIniPath)) {
    return null
  }

  let clusterName: string | null = null
  try {
    clusterName = parseClusterIniName(fs.readFileSync(clusterIniPath, 'utf8'))
  }
  catch {
    clusterName = null
  }

  const masterDir = path.join(clusterPath, 'Master')
  const cavesDir = path.join(clusterPath, 'Caves')
  const hasMaster = fs.existsSync(masterDir) && fs.statSync(masterDir).isDirectory()
  const hasCaves = fs.existsSync(cavesDir) && fs.statSync(cavesDir).isDirectory()
  const hasTokenFile = fs.existsSync(path.join(clusterPath, 'cluster_token.txt'))

  let modCount = 0
  for (const modFile of [path.join(masterDir, 'modoverrides.lua'), path.join(cavesDir, 'modoverrides.lua')]) {
    try {
      if (fs.existsSync(modFile)) {
        modCount = Math.max(modCount, countModsInOverrides(fs.readFileSync(modFile, 'utf8')))
      }
    }
    catch {
      // ignore
    }
  }

  const stats = measureDirStats(clusterPath)
  return {
    id: crypto.createHash('sha1').update(clusterPath.toLowerCase()).digest('hex').slice(0, 16),
    clusterDirName: path.basename(clusterPath),
    clusterPath,
    clusterName,
    sourceLabel,
    hasMaster,
    hasCaves,
    hasTokenFile,
    modCount,
    sizeBytes: stats.sizeBytes,
    updatedAt: stats.latestMtimeMs > 0 ? new Date(stats.latestMtimeMs).toISOString() : null,
  }
}

export async function scanLocalKleiSaves(explicitRoots?: string[]): Promise<LocalKleiSaveCandidate[]> {
  const roots = await collectKleiSearchRoots(explicitRoots)
  const results: LocalKleiSaveCandidate[] = []
  const seenPaths = new Set<string>()

  const inspectParentDir = (dir: string, sourceLabel: string, depth: number) => {
    if (!fs.existsSync(dir)) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    }
    catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const fullPath = path.join(dir, entry.name)
      const normKey = process.platform === 'win32' ? fullPath.toLowerCase() : fullPath
      if (entry.name.startsWith('Cluster_')) {
        if (seenPaths.has(normKey)) continue
        const candidate = scanClusterDir(fullPath, sourceLabel)
        if (candidate) {
          seenPaths.add(normKey)
          results.push(candidate)
        }
        continue
      }
      // Klei 客户端常用 `<AccountId>/Cluster_*` 两级布局
      if (depth < 2 && (/^\d+$/.test(entry.name) || entry.name === 'client_save' || entry.name === 'DoNotStarveTogether')) {
        inspectParentDir(fullPath, sourceLabel, depth + 1)
      }
    }
  }

  for (const root of roots) {
    inspectParentDir(root.dir, root.label, 0)
  }

  return results.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
}
