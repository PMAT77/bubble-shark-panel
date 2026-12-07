import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  parseMountinfoFilesystemType,
  readContainerMemoryStatus,
  readEffectiveMemoryReading,
} from './container-memory'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-cgroup-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('container-memory & mountinfo detection', () => {
  it('reads cgroup v2 memory limit and usage when lower than host memory', () => {
    const v2Root = makeTempDir()
    fs.writeFileSync(path.join(v2Root, 'memory.max'), String(4 * 1024 * 1024 * 1024))
    fs.writeFileSync(path.join(v2Root, 'memory.current'), String(1024 * 1024 * 1024))

    const status = readContainerMemoryStatus({ cgroupV2Root: v2Root }, 16 * 1024 * 1024 * 1024)
    assert.equal(status.version, 'v2')
    assert.equal(status.limitBytes, 4 * 1024 * 1024 * 1024)
    assert.equal(status.usageBytes, 1024 * 1024 * 1024)

    const effective = readEffectiveMemoryReading({
      cgroup: { cgroupV2Root: v2Root },
      hostTotalMb: 16384,
      hostAvailableMb: 12000,
      swapFreeMb: 2048,
      swapTotalMb: 2048,
    })
    assert.equal(effective.cgroupLimited, true)
    assert.equal(effective.totalMb, 4096)
    assert.equal(effective.availableMb, 3072)
  })

  it('falls back to cgroup v1 and ignores kernel unlimited sentinel values', () => {
    const v2Missing = path.join(makeTempDir(), 'no-v2')
    const v1Root = makeTempDir()
    fs.writeFileSync(path.join(v1Root, 'memory.limit_in_bytes'), String(2 * 1024 * 1024 * 1024))
    fs.writeFileSync(path.join(v1Root, 'memory.usage_in_bytes'), String(512 * 1024 * 1024))

    const limited = readContainerMemoryStatus({ cgroupV2Root: v2Missing, cgroupV1MemoryRoot: v1Root }, 8 * 1024 * 1024 * 1024)
    assert.equal(limited.version, 'v1')
    assert.equal(limited.limitBytes, 2 * 1024 * 1024 * 1024)

    fs.writeFileSync(path.join(v1Root, 'memory.limit_in_bytes'), '9223372036854771712')
    const unlimited = readContainerMemoryStatus({ cgroupV2Root: v2Missing, cgroupV1MemoryRoot: v1Root }, 8 * 1024 * 1024 * 1024)
    assert.equal(unlimited.version, 'v1')
    assert.equal(unlimited.limitBytes, null)
  })

  it('detects network filesystems (nfs/cifs/smb) vs local filesystems from mountinfo', () => {
    const sampleMountinfo = [
      '23 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw',
      '45 23 0:42 / /data/nas\\040share rw,relatime - nfs4 192.168.1.2:/volume1/docker rw',
      '46 23 0:43 / /mnt/smb rw,relatime - cifs //nas/share rw',
      '47 23 8:2 / /vol1 rw,relatime - btrfs /dev/nvme0n1p1 rw',
    ].join('\n')

    const nfsMatch = parseMountinfoFilesystemType(sampleMountinfo, '/data/nas share/panel/bubblesharkpanel.sqlite')
    assert.equal(nfsMatch.fsType, 'nfs4')
    assert.equal(nfsMatch.isNetworkFs, true)

    const smbMatch = parseMountinfoFilesystemType(sampleMountinfo, '/mnt/smb/panel/db.sqlite')
    assert.equal(smbMatch.fsType, 'cifs')
    assert.equal(smbMatch.isNetworkFs, true)

    const localMatch = parseMountinfoFilesystemType(sampleMountinfo, '/vol1/1000/docker/bubbleshark/panel/db.sqlite')
    assert.equal(localMatch.fsType, 'btrfs')
    assert.equal(localMatch.isNetworkFs, false)
  })
})
