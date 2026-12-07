import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { createTarGzWithTarStream, extractArchive, resolveWindowsSystemTarPath } from './archive'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-archive-win-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Windows tar resolution and pure-Node tar-stream fallback', () => {
  it('resolves System32\\tar.exe from SystemRoot before PATH MSYS tar', () => {
    const picked = resolveWindowsSystemTarPath(
      { SystemRoot: 'C:\\Windows' },
      target => target.toLowerCase() === 'c:\\windows\\system32\\tar.exe',
    )
    assert.equal(picked, 'C:\\Windows\\System32\\tar.exe')

    const missing = resolveWindowsSystemTarPath({ SystemRoot: 'C:\\Windows' }, () => false)
    assert.equal(missing, null)
  })

  it('packs directories and files with tar-stream + gzip and extracts cleanly via extractArchive', async () => {
    const root = makeTempDir()
    const clusterDir = path.join(root, 'klei-storage', 'DoNotStarveTogether', 'Cluster_1', 'Master')
    fs.mkdirSync(clusterDir, { recursive: true })
    fs.writeFileSync(path.join(clusterDir, 'server.ini'), '[SHARD]\nis_master = true\n')
    fs.writeFileSync(path.join(root, 'klei-storage', 'meta.json'), '{"version":1}')

    const archivePath = path.join(root, 'fallback.tar.gz')
    await createTarGzWithTarStream(root, ['klei-storage'], archivePath)
    assert.ok(fs.existsSync(archivePath))
    assert.ok(fs.statSync(archivePath).size > 0)

    const outDir = path.join(root, 'restored')
    await extractArchive(archivePath, outDir)
    assert.equal(
      fs.readFileSync(path.join(outDir, 'klei-storage', 'DoNotStarveTogether', 'Cluster_1', 'Master', 'server.ini'), 'utf8'),
      '[SHARD]\nis_master = true\n',
    )
    assert.equal(fs.readFileSync(path.join(outDir, 'klei-storage', 'meta.json'), 'utf8'), '{"version":1}')
  })
})
