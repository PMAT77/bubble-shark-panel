import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { after, it } from 'node:test'
import type Docker from 'dockerode'
import tar from 'tar-stream'
import { collectDockerSteamcmdDiagnostics, NativeSteamcmdLogDiagnostics, steamcmdLogDirectory } from './steamcmd-log-diagnostics'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-steamcmd-diagnostics-'))
after(() => fs.rmSync(root, { recursive: true, force: true }))

it('identifies SteamCMD log locations and reads only native appended content', () => {
  const directory = path.join(root, 'logs')
  fs.mkdirSync(directory)
  const file = path.join(directory, 'content_log.txt')
  const bootstrap = path.join(directory, 'bootstrap_log.txt')
  fs.writeFileSync(bootstrap, 'OLD BOOTSTRAP ERROR\n')
  fs.writeFileSync(file, 'OLD ERROR: Not enough disk space\n')
  const diagnostics = new NativeSteamcmdLogDiagnostics(path.join(root, 'steamcmd.sh'))
  assert.equal(steamcmdLogDirectory(`Logging directory: '${directory}'`), directory)
  diagnostics.observe(`Logging directory: '${directory}'`)
  fs.appendFileSync(file, 'CURRENT: HTTP error 503\n')
  fs.appendFileSync(bootstrap, 'CURRENT BOOTSTRAP: Downloading update (1 of 24695 KB)...\n')
  const lines: string[] = []
  diagnostics.collect(line => lines.push(line))
  assert.match(lines.join('\n'), /CURRENT/)
  assert.doesNotMatch(lines.join('\n'), /OLD ERROR/)
  assert.match(lines.join('\n'), /CURRENT BOOTSTRAP/)
  assert.doesNotMatch(lines.join('\n'), /OLD BOOTSTRAP/)
  assert.match(lines.join('\n'), /stderr.txt 未采集/)
  fs.writeFileSync(file, 'TRUNCATED\n')
  lines.length = 0
  diagnostics.collect(line => lines.push(line))
  assert.match(lines.join('\n'), /TRUNCATED/)
  fs.renameSync(file, `${file}.old`)
  fs.writeFileSync(file, 'ROTATED\n')
  lines.length = 0
  diagnostics.collect(line => lines.push(line))
  assert.match(lines.join('\n'), /ROTATED/)
})

it('streams only allowed Docker files, bounds their tails, and tolerates missing files', async () => {
  const lines: string[] = []
  const container = {
    async getArchive(options: { path: string }) {
      if (options.path.endsWith('stderr.txt')) throw new Error('file not found')
      const pack = tar.pack()
      pack.entry({ name: 'unexpected-secret.txt' }, 'DO NOT READ')
      pack.entry({ name: 'content_log.txt' }, `${'x'.repeat(70 * 1024)}\n${Array.from({ length: 100 }, (_, i) => `current ${i}`).join('\n')}`)
      pack.finalize()
      return pack
    },
  } as unknown as Docker.Container
  await collectDockerSteamcmdDiagnostics(container, '/home/node/Steam/logs', line => lines.push(line))
  assert.doesNotMatch(lines.join('\n'), /DO NOT READ|current 0\n/)
  assert.match(lines.join('\n'), /current 99/)
  assert.equal(lines.filter(line => line.startsWith('current ')).length, 80)
  assert.match(lines.join('\n'), /connection_log\.txt/)
  assert.match(lines.join('\n'), /appinfo_log\.txt/)
  assert.match(lines.join('\n'), /stderr.txt 未采集/)
})

it('collects changed bootstrap logs from the known Native directory before a log location is printed', () => {
  const directory = path.join(root, 'fallback')
  fs.mkdirSync(path.join(directory, 'logs'), { recursive: true })
  const file = path.join(directory, 'logs', 'bootstrap_log.txt')
  fs.writeFileSync(file, 'OLD BOOTSTRAP\n')
  const diagnostics = new NativeSteamcmdLogDiagnostics(path.join(directory, 'steamcmd.sh'))
  fs.appendFileSync(file, 'CURRENT BOOTSTRAP: Downloading update\n')
  const lines: string[] = []
  diagnostics.collect(line => lines.push(line))
  assert.match(lines.join('\n'), /CURRENT BOOTSTRAP/)
  assert.doesNotMatch(lines.join('\n'), /OLD BOOTSTRAP/)
})

it('enforces the total archive cap and does not extract links', async () => {
  const lines: string[] = []
  const container = {
    async getArchive(options: { path: string }) {
      if (options.path.endsWith('stderr.txt')) return Readable.from([Buffer.alloc(8 * 1024 * 1024 + 1)])
      const pack = tar.pack()
      pack.entry({ name: 'content_log.txt', type: 'symlink', linkname: '/etc/shadow' })
      pack.finalize()
      return pack
    },
  } as unknown as Docker.Container
  await collectDockerSteamcmdDiagnostics(container, '/logs', line => lines.push(line))
  assert.match(lines.join('\n'), /普通文件/)
  assert.match(lines.join('\n'), /8 MiB/)
})

it('bounds a stalled Docker archive request and destroys a late response', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let finish!: (stream: Readable) => void
  const late = new Readable({ read() {} })
  const lines: string[] = []
  const container = { getArchive: () => new Promise<Readable>(resolve => { finish = resolve }) } as unknown as Docker.Container
  const collection = collectDockerSteamcmdDiagnostics(container, '/logs', line => lines.push(line))
  t.mock.timers.tick(4_999)
  await Promise.resolve()
  assert.deepEqual(lines, [])
  t.mock.timers.tick(1)
  await collection
  assert.match(lines.join('\n'), /5 秒采集上限/)
  finish(late)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(late.destroyed, true)
})

it('recognizes Windows backslash stderr paths and tracks appended logs under a custom homeDir', () => {
  const stderrDir = path.join(root, 'stderr-logs')
  assert.equal(
    steamcmdLogDirectory(`Redirecting stderr to '${path.join(stderrDir, 'stderr.txt')}'`),
    stderrDir,
  )
  assert.equal(
    steamcmdLogDirectory("Redirecting stderr to 'D:\\steamcmd\\logs\\stderr.txt'"),
    process.platform === 'win32' ? 'D:\\steamcmd\\logs' : undefined,
  )
  const customHome = path.join(root, 'custom-steamcmd-home')
  const logs = path.join(customHome, 'Steam', 'logs')
  fs.mkdirSync(logs, { recursive: true })
  const contentLog = path.join(logs, 'content_log.txt')
  fs.writeFileSync(contentLog, 'OLD CUSTOM HOME ERROR\n')
  const diagnostics = new NativeSteamcmdLogDiagnostics(path.join(root, 'runtime', 'steamcmd.exe'), customHome)
  fs.appendFileSync(contentLog, 'CURRENT CUSTOM HOME ERROR\n')
  const lines: string[] = []
  diagnostics.collect(line => lines.push(line))
  const text = lines.join('\n')
  assert.match(text, /CURRENT CUSTOM HOME ERROR/)
  assert.doesNotMatch(text, /OLD CUSTOM HOME ERROR/)
})
