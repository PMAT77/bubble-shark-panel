import fs from 'node:fs'
import path from 'node:path'
import { randomInt } from 'node:crypto'
import type { WorldDefinition } from '../../../../../shared/contracts/world'
import type { ClusterWorldInspection } from './world-catalog'
import { resolveWorldDirectory } from './world-registry'
import { readSaveSessionId } from './world-maintenance'

// DST emits the local shard settings during startup. A busy server can accumulate a very large log afterwards.
const LOG_HEAD_BYTES = 4 * 1024 * 1024
const CACHE_FILES = new Set(['boot_modindex', 'modindex', 'profile'])
const CACHE_DIRECTORIES = new Set(['mod_config_data', 'world_presets'])

function hasWorldSave(save: string): boolean {
  const stat = fs.lstatSync(save, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isDirectory()) throw new Error('世界存档路径不是普通目录')
  return fs.readdirSync(save, { withFileTypes: true }).some(entry =>
    !(entry.isFile() && CACHE_FILES.has(entry.name)) && !(entry.isDirectory() && CACHE_DIRECTORIES.has(entry.name)))
}

function startupLogs(directory: string): string[] {
  const logs = [path.join(directory, 'server_log.txt')]
  const backup = path.join(directory, 'backup')
  const archive = path.join(backup, 'server_log')
  if (fs.lstatSync(backup, { throwIfNoEntry: false })?.isDirectory() && fs.lstatSync(archive, { throwIfNoEntry: false })?.isDirectory()) {
    const rotated = fs.readdirSync(archive).filter(name => /^server_log_\d{4}(?:-\d{2}){5}\.txt$/.test(name)).sort().reverse()
    logs.push(...rotated.slice(0, 5).map(name => path.join(archive, name)))
  }
  return logs
}

function readLoggedIds(file: string, session: string, shardName: string): string[] {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile()) return []
  const fd = fs.openSync(file, 'r')
  let lines: string[]
  try {
    const buffer = Buffer.alloc(Math.min(stat.size, LOG_HEAD_BYTES))
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0)
    lines = buffer.toString('utf8', 0, length).split('\n')
    if (length < stat.size) lines.pop()
  }
  finally { fs.closeSync(fd) }

  // Match only the game's own boot record and a world snapshot from the same run.
  // Player migrations, peer IDs and echoed console commands also occur in these files.
  const records = lines.map(line => /^\[\d+:\d{2}:\d{2}\]:[ \t]*(.*)$/.exec(line.trimEnd())?.[1] ?? '')
  const sessions = new Set<string>()
  const ids = new Set<string>()
  for (const [index, record] of records.entries()) {
    const save = /^(?:Loading|Serializing) world: session\/([a-f\d]{16})\/\d{10}$/i.exec(record)
    if (save) sessions.add(save[1]!.toUpperCase())
    if (record !== 'About to start a shard with these settings:') continue
    if (records[index + 1] !== 'ShardName: ' + shardName || records[index + 3] !== 'ShardRole: SECONDARY') return []
    const match = /^ShardID: ([1-9]\d{0,9})$/.exec(records[index + 2] ?? '')
    if (!match || Number(match[1]) > 0xffffffff) return []
    ids.add(match[1]!)
  }
  return sessions.size === 1 && sessions.has(session.toUpperCase()) ? [...ids] : []
}

function recoverSavedId(directory: string, shardName: string, save: string): string {
  const session = readSaveSessionId(save)
  const ids = new Set<string>()
  if (session) {
    for (const log of startupLogs(directory)) {
      for (const id of readLoggedIds(log, session, shardName)) ids.add(id)
    }
  }
  if (ids.size === 1) return [...ids][0]!
  const name = path.basename(directory)
  const reason = ids.size > 1 ? '同一存档的启动日志记录了不同的分片 ID' : '启动日志无法确认当前存档原有的分片 ID'
  throw new Error(`${name}：${reason}。请从该存档的原备份核对并恢复 ${name}/server.ini 中 [SHARD] 的 id 后重试。`)
}

/** Plan before backup and apply under the caller's content transaction. Never assign a fresh ID to an existing save. */
export function planWorldShardIds(install: string, worlds: WorldDefinition[], inspections: ClusterWorldInspection[], newDirectory?: string): Map<string, string> {
  const reserved = new Set(['1'])
  for (const { settings } of inspections) {
    if (settings.shardId) reserved.add(settings.shardId.replace(/^0+(?=\d+$)/, ''))
  }
  const ids = new Map<string, string>()
  const fresh: string[] = []
  for (const world of worlds) {
    if (world.role !== 'secondary') continue
    const actual = inspections.find(item => item.directory === world.directory)
    if (actual?.settings.shardId || (!actual && world.directory !== newDirectory)) continue
    if (actual && (!actual.configured || actual.settings.isMaster !== false)) {
      throw new Error(`${world.directory}：无法从 server.ini 确认从世界配置`)
    }
    const directory = resolveWorldDirectory(install, world)
    const save = path.join(directory, 'save')
    if (actual && hasWorldSave(save)) {
      const id = recoverSavedId(directory, actual.settings.shardName ?? world.directory, save)
      if (reserved.has(id)) throw new Error(`${world.directory}：原游戏分片 ID ${id} 与其他世界重复，请核对原存档配置。`)
      ids.set(world.directory, id)
      reserved.add(id)
    }
    else fresh.push(world.directory)
  }
  for (const directory of fresh) {
    let id: string
    do { id = String(randomInt(2, 2147483647)) } while (reserved.has(id))
    ids.set(directory, id)
    reserved.add(id)
  }
  return ids
}
