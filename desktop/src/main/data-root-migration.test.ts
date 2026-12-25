import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanupEmptyOriginDataRoot,
  copyDataRootContents,
  DESKTOP_DATA_ROOT_MIGRATION_FILE,
  inspectExistingDataRoot,
  isOriginDataRootEmptyForCleanup,
  validateDataRootChangeTarget,
} from './data-root-migration'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-mig-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('desktop data-root migration', () => {
  it('validates invalid, identical, nested, and non-empty target directories', () => {
    const root = makeTempDir()
    const current = path.join(root, 'current')
    const emptyTarget = path.join(root, 'empty-target')
    const nonEmptyTarget = path.join(root, 'non-empty')
    fs.mkdirSync(current, { recursive: true })
    fs.mkdirSync(emptyTarget, { recursive: true })
    fs.mkdirSync(nonEmptyTarget, { recursive: true })
    fs.writeFileSync(path.join(nonEmptyTarget, 'keep.txt'), 'data')

    // 默认路径策略会拦系统目录与盘符根
    expect(validateDataRootChangeTarget('D:\\BubbleSharkData', 'D:\\').ok).toBe(false)
    expect(validateDataRootChangeTarget('D:\\BubbleSharkData', 'C:\\Users\\demo\\dst').ok).toBe(false)
    expect(validateDataRootChangeTarget('D:\\BubbleSharkData', 'D:\\BubbleSharkData\\').ok).toBe(false)
    expect(validateDataRootChangeTarget('D:\\BubbleSharkData', 'D:\\BubbleSharkData\\sub').ok).toBe(false)
    expect(validateDataRootChangeTarget('D:\\BubbleSharkData\\sub', 'D:\\BubbleSharkData').ok).toBe(false)

    // 真实目录空/非空检查
    const allowTemp = { validatePath: () => undefined }
    expect(validateDataRootChangeTarget(current, current, allowTemp).ok).toBe(false)
    expect(validateDataRootChangeTarget(current, path.join(current, 'nested'), allowTemp).ok).toBe(false)
    const nonEmptyRes = validateDataRootChangeTarget(current, nonEmptyTarget, allowTemp)
    expect(nonEmptyRes.ok).toBe(false)
    if (!nonEmptyRes.ok) {
      expect(nonEmptyRes.error).toContain('非空')
    }

    const okRes = validateDataRootChangeTarget(current, emptyTarget, allowTemp)
    expect(okRes).toEqual({ ok: true, normalizedTarget: emptyTarget })
  })

  it('copies panel/backups/logs/runtime/steamcmd, writes migration marker, skips instances, and only cleans empty origin', () => {
    const root = makeTempDir()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')

    fs.mkdirSync(path.join(source, 'panel'), { recursive: true })
    fs.mkdirSync(path.join(source, 'backups', 'inst-1'), { recursive: true })
    fs.mkdirSync(path.join(source, 'logs'), { recursive: true })
    fs.mkdirSync(path.join(source, 'steamcmd'), { recursive: true })
    fs.mkdirSync(path.join(source, 'instances', 'world-1'), { recursive: true })
    fs.writeFileSync(path.join(source, 'panel', 'bubblesharkpanel.sqlite'), 'sqlite-bytes')
    fs.writeFileSync(path.join(source, 'logs', 'panel.log'), 'log-line')
    fs.writeFileSync(path.join(source, 'steamcmd', 'steamcmd.exe'), 'exe')
    fs.writeFileSync(path.join(source, 'backups', 'inst-1', 'save.tar.gz'), 'tar')
    fs.writeFileSync(path.join(source, 'instances', 'world-1', 'cluster.ini'), 'ini')

    copyDataRootContents(source, target)

    expect(fs.readFileSync(path.join(target, 'panel', 'bubblesharkpanel.sqlite'), 'utf8')).toBe('sqlite-bytes')
    expect(fs.readFileSync(path.join(target, 'backups', 'inst-1', 'save.tar.gz'), 'utf8')).toBe('tar')
    expect(fs.existsSync(path.join(target, 'instances'))).toBe(false)

    const marker = JSON.parse(
      fs.readFileSync(path.join(target, 'panel', DESKTOP_DATA_ROOT_MIGRATION_FILE), 'utf8'),
    ) as { previousDataRoot: string, previousBackupsRoot: string }
    expect(marker.previousDataRoot).toBe(source)
    expect(marker.previousBackupsRoot).toBe(path.join(source, 'backups'))

    // 因为原目录含实例和备份，不清理旧目录
    expect(isOriginDataRootEmptyForCleanup(source)).toBe(false)
    expect(cleanupEmptyOriginDataRoot(source)).toBe(false)
    expect(fs.existsSync(path.join(source, 'instances', 'world-1', 'cluster.ini'))).toBe(true)

    // 仅空壳目录（0 实例、无备份文件、无插件及插件数据）允许清理
    const emptyOrigin = path.join(root, 'empty-origin')
    fs.mkdirSync(path.join(emptyOrigin, 'panel'), { recursive: true })
    fs.mkdirSync(path.join(emptyOrigin, 'instances'), { recursive: true })
    fs.mkdirSync(path.join(emptyOrigin, 'backups'), { recursive: true })
    fs.writeFileSync(path.join(emptyOrigin, 'panel', 'bubblesharkpanel.sqlite'), 'empty-db')
    expect(isOriginDataRootEmptyForCleanup(emptyOrigin)).toBe(true)
    expect(cleanupEmptyOriginDataRoot(emptyOrigin)).toBe(true)
    expect(fs.existsSync(emptyOrigin)).toBe(false)

    // 含插件文件或插件数据的原目录不允许清理
    const pluginOrigin = path.join(root, 'plugin-origin')
    fs.mkdirSync(path.join(pluginOrigin, 'panel', 'plugins', 'demo'), { recursive: true })
    fs.writeFileSync(path.join(pluginOrigin, 'panel', 'plugins', 'demo', 'plugin.json'), '{}')
    expect(isOriginDataRootEmptyForCleanup(pluginOrigin)).toBe(false)
    expect(cleanupEmptyOriginDataRoot(pluginOrigin)).toBe(false)
    expect(fs.existsSync(path.join(pluginOrigin, 'panel', 'plugins', 'demo', 'plugin.json'))).toBe(true)
  })

  it('inspects valid SQLite headers and validates attach mode against existing/empty/invalid roots', () => {
    const root = makeTempDir()
    const current = path.join(root, 'current')
    const validExisting = path.join(root, 'existing')
    const badDbDir = path.join(root, 'bad-db')
    const emptyDir = path.join(root, 'empty')

    fs.mkdirSync(current, { recursive: true })
    fs.mkdirSync(path.join(validExisting, 'panel'), { recursive: true })
    fs.mkdirSync(path.join(validExisting, 'instances', 'world-a'), { recursive: true })
    fs.mkdirSync(path.join(validExisting, 'instances', '.hidden'), { recursive: true })
    fs.mkdirSync(path.join(validExisting, 'backups', 'world-a'), { recursive: true })
    const validDb = Buffer.alloc(128)
    Buffer.from('SQLite format 3\0', 'ascii').copy(validDb)
    fs.writeFileSync(path.join(validExisting, 'panel', 'bubblesharkpanel.sqlite'), validDb)
    fs.writeFileSync(path.join(validExisting, 'backups', 'world-a', 'save.zip'), 'zip')

    fs.mkdirSync(path.join(badDbDir, 'panel'), { recursive: true })
    fs.writeFileSync(path.join(badDbDir, 'panel', 'bubblesharkpanel.sqlite'), 'not-a-sqlite-file')
    fs.mkdirSync(emptyDir, { recursive: true })

    const allowTemp = { validatePath: () => undefined }
    const inspected = inspectExistingDataRoot(validExisting, allowTemp)
    expect(inspected.ok).toBe(true)
    expect(inspected.hasDatabase).toBe(true)
    expect(inspected.instanceCount).toBe(1)
    expect(inspected.instanceNames).toEqual(['world-a'])
    expect(inspected.backupCount).toBe(1)
    expect(inspected.updatedAt).toBeTruthy()

    expect(inspectExistingDataRoot(badDbDir, allowTemp).hasDatabase).toBe(false)
    expect(inspectExistingDataRoot(emptyDir, allowTemp)).toMatchObject({ ok: true, isEmpty: true, hasDatabase: false })

    expect(validateDataRootChangeTarget(current, validExisting, { ...allowTemp, mode: 'attach' })).toEqual({
      ok: true,
      normalizedTarget: validExisting,
    })
    expect(validateDataRootChangeTarget(current, emptyDir, { ...allowTemp, mode: 'attach' }).ok).toBe(false)
    expect(validateDataRootChangeTarget(current, badDbDir, { ...allowTemp, mode: 'attach' }).ok).toBe(false)

    // migrate 模式碰到有效旧库应提示改用关联模式
    const migrateRes = validateDataRootChangeTarget(current, validExisting, { ...allowTemp, mode: 'migrate' })
    expect(migrateRes.ok).toBe(false)
    if (!migrateRes.ok) {
      expect(migrateRes.error).toContain('关联已有数据目录')
    }

    // 非便携版拦截软件安装目录嵌套
    expect(validateDataRootChangeTarget(
      'D:\\BubbleSharkData',
      'C:\\Programs\\BubbleSharkPanel\\data',
      { appInstallDir: 'C:\\Programs\\BubbleSharkPanel', isPortable: false },
    ).ok).toBe(false)
  })
})
