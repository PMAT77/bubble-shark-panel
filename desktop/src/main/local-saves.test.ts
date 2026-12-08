import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { countModsInOverrides, parseClusterIniName, scanLocalKleiSaves } from './local-saves'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('local-saves scanner', () => {
  it('parses cluster_name and mod counts', () => {
    expect(parseClusterIniName('[NETWORK]\ncluster_name = 鲨鱼的森林世界\n')).toBe('鲨鱼的森林世界')
    expect(countModsInOverrides('["workshop-123"]={enabled=true}, ["workshop-456"]={}, ["workshop-123"]={}')).toBe(2)
  })

  it('discovers nested AccountId/Cluster_* saves across multiple roots', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-klei-saves-'))
    tempDirs.push(root)

    const clusterDir = path.join(root, '123456789', 'Cluster_1')
    fs.mkdirSync(path.join(clusterDir, 'Master', 'save'), { recursive: true })
    fs.mkdirSync(path.join(clusterDir, 'Caves'), { recursive: true })
    fs.writeFileSync(path.join(clusterDir, 'cluster.ini'), '[NETWORK]\ncluster_name = CampfireWorld\n')
    fs.writeFileSync(path.join(clusterDir, 'cluster_token.txt'), 'pds-g^KU_demo^abc')
    fs.writeFileSync(path.join(clusterDir, 'Master', 'modoverrides.lua'), 'return { ["workshop-1185229307"] = { enabled = true } }')
    fs.writeFileSync(path.join(clusterDir, 'Master', 'save', 'session.dat'), 'hello-dst')

    const found = await scanLocalKleiSaves([root])
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({
      clusterDirName: 'Cluster_1',
      clusterName: 'CampfireWorld',
      hasMaster: true,
      hasCaves: true,
      hasTokenFile: true,
      modCount: 1,
    })
    expect(found[0]!.sizeBytes).toBeGreaterThan(0)
  })
})
