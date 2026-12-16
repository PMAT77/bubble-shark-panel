import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildDefaultDataRoot,
  DesktopConfigStore,
  detectLocalDrivesViaStatfs,
  isPortableRuntime,
  pickRecommendedDrive,
  readDesktopNetworkConfig,
  resolveDesktopAppRoot,
  validateAsciiDirectoryPath,
  validateRemoteWorkspaceUrl,
} from './config-store'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-desktop-cfg-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('desktop config-store', () => {
  it('validates pure ASCII directory paths and rejects Chinese, spaces, and system directories', () => {
    expect(validateAsciiDirectoryPath('D:\\BubbleSharkData')).toBeUndefined()
    expect(validateAsciiDirectoryPath('E:\\Games\\DST_Server-1')).toBeUndefined()
    expect(validateAsciiDirectoryPath('C:\\Users\\张三\\Desktop\\dst')).toMatch(/系统或用户目录/)
    expect(validateAsciiDirectoryPath('D:\\饥荒数据')).toMatch(/中文、空格/)
    expect(validateAsciiDirectoryPath('D:\\My Games\\DST')).toMatch(/中文、空格/)
    expect(validateAsciiDirectoryPath('D:\\')).toMatch(/磁盘根目录/)
  })

  it('prefers largest non-system drive for default data root', () => {
    const drives = [
      { letter: 'C', rootPath: 'C:\\', freeGb: 200, totalGb: 500, isSystemDrive: true },
      { letter: 'D', rootPath: 'D:\\', freeGb: 80, totalGb: 256, isSystemDrive: false },
      { letter: 'E', rootPath: 'E:\\', freeGb: 450, totalGb: 1000, isSystemDrive: false },
    ]
    expect(pickRecommendedDrive(drives)?.letter).toBe('E')
    const suggested = buildDefaultDataRoot(drives, 'C:\\Users\\Demo\\AppData\\Roaming\\BubbleSharkPanel', false)
    expect(suggested.path).toBe('E:\\BubbleSharkData')
    expect(suggested.freeGb).toBe(450)
  })

  it('detects portable marker and writes config inside portable-data', () => {
    const dir = makeTempDir()
    const exePath = path.join(dir, 'BubbleSharkPanel.exe')
    expect(isPortableRuntime(exePath, {})).toBe(false)
    fs.writeFileSync(path.join(dir, '.portable'), '1\n')
    expect(isPortableRuntime(exePath, {})).toBe(true)
    expect(resolveDesktopAppRoot({ execPath: exePath, env: {} })).toBe(path.join(dir, 'portable-data'))
  })

  it('persists remote workspaces, trusted certs, and reads desktop-network.json', () => {
    const appRoot = makeTempDir()
    const dataRoot = makeTempDir()
    const store = new DesktopConfigStore({ appRoot, isPortable: false })
    store.update({ dataRoot })

    const bad = store.addRemoteWorkspace('NAS', 'ftp://192.168.1.2')
    expect(bad.ok).toBe(false)

    const good = store.addRemoteWorkspace('家里NAS', 'https://nas.local:8443/')
    expect(good.ok).toBe(true)
    if (good.ok) {
      expect(good.workspace.url).toBe('https://nas.local:8443')
      store.trustCertificate(good.workspace.id, {
        host: 'nas.local',
        fingerprint: 'sha256/ABCD',
        trustedAt: '2026-01-01T00:00:00.000Z',
      })
    }

    const reloaded = new DesktopConfigStore({ appRoot, isPortable: false })
    expect(reloaded.get().remoteWorkspaces).toHaveLength(1)
    expect(Object.keys(reloaded.get().trustedCerts)).toHaveLength(1)

    expect(readDesktopNetworkConfig(dataRoot)).toEqual({
      lanAccessEnabled: false,
      port: 0,
      host: '127.0.0.1',
    })

    fs.mkdirSync(path.join(dataRoot, 'panel'), { recursive: true })
    fs.writeFileSync(
      path.join(dataRoot, 'panel', 'desktop-network.json'),
      JSON.stringify({ lanAccessEnabled: true, port: 9600 }),
    )
    expect(readDesktopNetworkConfig(dataRoot)).toEqual({
      lanAccessEnabled: true,
      port: 9600,
      host: '0.0.0.0',
    })
  })

  it('validates remote workspace URLs strictly', () => {
    expect(validateRemoteWorkspaceUrl('http://10.0.0.5:8888/')).toEqual({
      ok: true,
      normalizedUrl: 'http://10.0.0.5:8888',
    })
    expect(validateRemoteWorkspaceUrl('javascript:alert(1)').ok).toBe(false)
  })

  it('persists defaultWorldRoot and lastActiveInstanceId without altering dataRoot', () => {
    const appRoot = makeTempDir()
    const legacyConfig = {
      version: 1,
      dataRoot: 'D:\\BubbleSharkData',
      followSystemProxy: true,
      minimizeToTray: true,
      autoLaunch: false,
      activeWorkspaceId: 'local',
      remoteWorkspaces: [],
      trustedCerts: {},
    }
    fs.writeFileSync(path.join(appRoot, 'desktop-config.json'), JSON.stringify(legacyConfig), 'utf8')

    const store = new DesktopConfigStore({ appRoot, isPortable: false })
    expect(store.getPreferences()).toEqual({
      dataRoot: 'D:\\BubbleSharkData',
      defaultWorldRoot: path.join('D:\\BubbleSharkData', 'instances'),
      lastActiveInstanceId: null,
      minimizeToTray: true,
      followSystemProxy: true,
    })

    const updated = store.updatePreferences({
      defaultWorldRoot: 'E:\\DSTWorlds',
      lastActiveInstanceId: 'inst-2',
      minimizeToTray: false,
      followSystemProxy: false,
    })
    expect(updated).toEqual({
      dataRoot: 'D:\\BubbleSharkData',
      defaultWorldRoot: 'E:\\DSTWorlds',
      lastActiveInstanceId: 'inst-2',
      minimizeToTray: false,
      followSystemProxy: false,
    })

    const reloaded = new DesktopConfigStore({ appRoot, isPortable: false })
    expect(reloaded.getPreferences()).toEqual(updated)

    expect(() => store.updatePreferences({ defaultWorldRoot: 'D:\\中文世界' })).toThrow(/中文、空格/)
    expect(() => store.updatePreferences({ defaultWorldRoot: 'E:\\' })).toThrow(/磁盘根目录/)
  })

  it('normalizes trailing slashes and coordinates setDataRoot with defaultWorldRoot', () => {
    const appRoot = makeTempDir()
    const store = new DesktopConfigStore({ appRoot, isPortable: false })

    // 默认跟随 dataRoot 时，setDataRoot 自动联动 defaultWorldRoot
    const first = store.setDataRoot('D:\\BubbleSharkData\\')
    expect(first.dataRoot).toBe('D:\\BubbleSharkData')
    expect(first.defaultWorldRoot).toBe('D:\\BubbleSharkData\\instances')
    expect(store.isDefaultWorldRootFollowingDataRoot()).toBe(true)

    const followed = store.setDataRoot('E:\\GameHub/')
    expect(followed.dataRoot).toBe('E:\\GameHub')
    expect(followed.defaultWorldRoot).toBe('E:\\GameHub\\instances')

    // 显式设置独立默认世界目录后，默认保留独立世界目录；也可显式强制同步
    store.updatePreferences({ defaultWorldRoot: 'F:\\MyWorlds\\' })
    expect(store.isDefaultWorldRootFollowingDataRoot()).toBe(false)

    const preserved = store.setDataRoot('G:\\PanelData')
    expect(preserved.dataRoot).toBe('G:\\PanelData')
    expect(preserved.defaultWorldRoot).toBe('F:\\MyWorlds')

    const forced = store.setDataRoot('H:\\PanelData', { syncDefaultWorldRoot: true })
    expect(forced.dataRoot).toBe('H:\\PanelData')
    expect(forced.defaultWorldRoot).toBe('H:\\PanelData\\instances')
    expect(store.isDefaultWorldRootFollowingDataRoot()).toBe(true)
  })

  it('detects drives via statfs fallback when PowerShell is unavailable', () => {
    const list = detectLocalDrivesViaStatfs('D', ((target: string) => {
      if (target === 'C:\\') {
        return { bavail: 100, blocks: 250, bsize: 1024 ** 3 } as ReturnType<typeof fs.statfsSync>
      }
      if (target === 'D:\\') {
        return { bavail: 400, blocks: 500, bsize: 1024 ** 3 } as ReturnType<typeof fs.statfsSync>
      }
      throw new Error('ENOENT')
    }) as typeof fs.statfsSync)

    expect(list).toEqual([
      { letter: 'C', rootPath: 'C:\\', freeGb: 100, totalGb: 250, isSystemDrive: false },
      { letter: 'D', rootPath: 'D:\\', freeGb: 400, totalGb: 500, isSystemDrive: true },
    ])
  })
})
