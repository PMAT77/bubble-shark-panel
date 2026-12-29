import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  BUNDLED_PLUGINS,
  clearBundledPluginDismissed,
  ensureBundledPluginsInstalled,
  verifyOfficialBundledPluginIntegrity,
} from './bundled-plugins'
import { uninstallPluginPackage } from './import-service'
import { loadPluginDirectory } from './manifest'
import { scanPlugins } from './registry'

let workDir = ''
let pluginsRoot = ''
let pluginDataRoot = ''
let pluginLogsRoot = ''
let prevPluginsRoot: string | undefined
let prevDataRoot: string | undefined
let prevLogsRoot: string | undefined

describe('随面板附带示例插件初始化', () => {
  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-bundled-plugins-'))
    pluginsRoot = path.join(workDir, 'plugins')
    pluginDataRoot = path.join(workDir, 'plugin-data')
    pluginLogsRoot = path.join(workDir, 'plugin-logs')
    prevPluginsRoot = process.env.BSP_PLUGINS_ROOT
    prevDataRoot = process.env.BSP_PLUGIN_DATA_ROOT
    prevLogsRoot = process.env.BSP_PLUGIN_LOGS_ROOT
    process.env.BSP_PLUGINS_ROOT = pluginsRoot
    process.env.BSP_PLUGIN_DATA_ROOT = pluginDataRoot
    process.env.BSP_PLUGIN_LOGS_ROOT = pluginLogsRoot
  })

  afterEach(() => {
    if (prevPluginsRoot === undefined) delete process.env.BSP_PLUGINS_ROOT
    else process.env.BSP_PLUGINS_ROOT = prevPluginsRoot
    if (prevDataRoot === undefined) delete process.env.BSP_PLUGIN_DATA_ROOT
    else process.env.BSP_PLUGIN_DATA_ROOT = prevDataRoot
    if (prevLogsRoot === undefined) delete process.env.BSP_PLUGIN_LOGS_ROOT
    else process.env.BSP_PLUGIN_LOGS_ROOT = prevLogsRoot
    fs.rmSync(workDir, { recursive: true, force: true })
  })

  it('首次启动自动复制 audit-reporter 至 pluginsRoot 且默认停用', () => {
    const res = ensureBundledPluginsInstalled({ pluginsRoot })
    assert.deepEqual(res.installed, ['example-audit-reporter', 'official-easytier', 'official-frp'])
    assert.deepEqual(res.updated, [])

    const targetDir = path.join(pluginsRoot, 'audit-reporter')
    assert.equal(fs.existsSync(path.join(targetDir, 'plugin.json')), true)
    assert.equal(fs.existsSync(path.join(targetDir, 'plugin.mjs')), true)
    assert.equal(fs.existsSync(path.join(targetDir, 'README.md')), true)

    const loaded = loadPluginDirectory(targetDir)
    assert.equal(loaded.ok, true)
    if (loaded.ok) {
      assert.equal(loaded.manifest.id, 'example-audit-reporter')
    }

    const scanned = scanPlugins({ skipLicenseCheck: true })
    const item = scanned.items.find(entry => entry.id === 'example-audit-reporter')
    assert.ok(item)
    assert.equal(item.enabled, false)
    assert.equal(item.state, 'disabled')
  })

  it('再次启动幂等跳过，不重复覆盖', () => {
    const first = ensureBundledPluginsInstalled({ pluginsRoot })
    assert.deepEqual(first.installed, ['example-audit-reporter', 'official-easytier', 'official-frp'])

    const second = ensureBundledPluginsInstalled({ pluginsRoot })
    assert.deepEqual(second.installed, [])
    assert.deepEqual(second.updated, [])
    assert.deepEqual(second.skipped, ['example-audit-reporter', 'official-easytier', 'official-frp'])
  })

  it('卸载后再次启动不再强行装回，手动清除标记后可恢复安装', async () => {
    ensureBundledPluginsInstalled({ pluginsRoot })
    const removed = await uninstallPluginPackage('example-audit-reporter')
    assert.equal(removed.ok, true)
    assert.equal(fs.existsSync(path.join(pluginsRoot, 'audit-reporter')), false)

    const afterUninstall = ensureBundledPluginsInstalled({ pluginsRoot })
    assert.deepEqual(afterUninstall.installed, [])
    assert.equal(fs.existsSync(path.join(pluginsRoot, 'audit-reporter')), false)

    clearBundledPluginDismissed('example-audit-reporter', pluginsRoot)
    const afterReimport = ensureBundledPluginsInstalled({ pluginsRoot })
    assert.deepEqual(afterReimport.installed, ['example-audit-reporter'])
    assert.equal(fs.existsSync(path.join(pluginsRoot, 'audit-reporter', 'plugin.json')), true)
  })

  it('随包版本升级时同步更新代码并保留 plugin-data 配置', () => {
    const fakeSourceRoot = path.join(workDir, 'sources')
    const fakePluginDir = path.join(fakeSourceRoot, 'audit-reporter')
    fs.mkdirSync(fakePluginDir, { recursive: true })
    fs.writeFileSync(path.join(fakePluginDir, 'plugin.json'), JSON.stringify({
      id: 'example-audit-reporter',
      name: '示例：调用记录播报',
      version: '2.0.0',
      apiVersion: 2,
      kind: 'community',
      entry: 'plugin.mjs',
      capabilities: ['instances:read'],
    }), 'utf8')
    fs.writeFileSync(path.join(fakePluginDir, 'plugin.mjs'), '// v2.0.0\n', 'utf8')
    fs.writeFileSync(path.join(fakePluginDir, 'README.md'), '# v2.0.0\n', 'utf8')

    const initial = ensureBundledPluginsInstalled({ pluginsRoot, sourceRootOverride: fakeSourceRoot })
    assert.deepEqual(initial.installed, ['example-audit-reporter'])

    const dataDir = path.join(pluginDataRoot, 'example-audit-reporter')
    fs.mkdirSync(dataDir, { recursive: true })
    const configPath = path.join(dataDir, 'config.json')
    fs.writeFileSync(configPath, '{"auditLimit":50}\n', 'utf8')

    // 模拟随新版本面板发布的 2.1.0
    fs.writeFileSync(path.join(fakePluginDir, 'plugin.json'), JSON.stringify({
      id: 'example-audit-reporter',
      name: '示例：调用记录播报',
      version: '2.1.0',
      apiVersion: 2,
      kind: 'community',
      entry: 'plugin.mjs',
      capabilities: ['instances:read'],
    }), 'utf8')
    fs.writeFileSync(path.join(fakePluginDir, 'plugin.mjs'), '// v2.1.0\n', 'utf8')

    const upgraded = ensureBundledPluginsInstalled({ pluginsRoot, sourceRootOverride: fakeSourceRoot })
    assert.deepEqual(upgraded.updated, ['example-audit-reporter'])
    assert.equal(fs.readFileSync(path.join(pluginsRoot, 'audit-reporter', 'plugin.mjs'), 'utf8'), '// v2.1.0\n')
    assert.equal(fs.readFileSync(configPath, 'utf8'), '{"auditLimit":50}\n')
  })

  it('官方受信任插件 official-easytier 版本升级（含改名）时不被旧版哈希校验阻塞，且同版本漂移时自动修复', () => {
    const fakeSourceRoot = path.join(workDir, 'official-sources')
    const fakePluginDir = path.join(fakeSourceRoot, 'official-easytier')
    fs.mkdirSync(fakePluginDir, { recursive: true })
    fs.writeFileSync(path.join(fakePluginDir, 'plugin.json'), JSON.stringify({
      id: 'official-easytier',
      name: '外网联机（EasyTier）',
      version: '1.0.0',
      apiVersion: 2,
      kind: 'community',
      entry: 'plugin.mjs',
      capabilities: ['daemon:managed-binary'],
    }), 'utf8')
    fs.writeFileSync(path.join(fakePluginDir, 'plugin.mjs'), '// v1.0.0\n', 'utf8')
    fs.writeFileSync(path.join(fakePluginDir, 'README.md'), '# v1.0.0\n', 'utf8')

    const initial = ensureBundledPluginsInstalled({ pluginsRoot, sourceRootOverride: fakeSourceRoot })
    assert.deepEqual(initial.installed, ['official-easytier'])

    const installedDir = path.join(pluginsRoot, 'official-easytier')
    assert.equal(verifyOfficialBundledPluginIntegrity(installedDir, 'official-easytier', fakeSourceRoot), true)

    // 模拟随新版本面板发布的 1.0.1（含改名）
    fs.writeFileSync(path.join(fakePluginDir, 'plugin.json'), JSON.stringify({
      id: 'official-easytier',
      name: '异地组网（EasyTier）',
      version: '1.0.1',
      apiVersion: 2,
      kind: 'community',
      entry: 'plugin.mjs',
      capabilities: ['daemon:managed-binary'],
    }), 'utf8')
    assert.equal(verifyOfficialBundledPluginIntegrity(installedDir, 'official-easytier', fakeSourceRoot), false)

    const upgraded = ensureBundledPluginsInstalled({ pluginsRoot, sourceRootOverride: fakeSourceRoot })
    assert.deepEqual(upgraded.updated, ['official-easytier'])
    const upgradedMeta = JSON.parse(fs.readFileSync(path.join(installedDir, 'plugin.json'), 'utf8')) as { name: string, version: string }
    assert.equal(upgradedMeta.version, '1.0.1')
    assert.equal(upgradedMeta.name, '异地组网（EasyTier）')
    assert.equal(verifyOfficialBundledPluginIntegrity(installedDir, 'official-easytier', fakeSourceRoot), true)

    // 模拟同版本下安装目录文件被修改/不一致
    fs.writeFileSync(path.join(installedDir, 'plugin.mjs'), '// tampered\n', 'utf8')
    assert.equal(verifyOfficialBundledPluginIntegrity(installedDir, 'official-easytier', fakeSourceRoot), false)

    const repaired = ensureBundledPluginsInstalled({ pluginsRoot, sourceRootOverride: fakeSourceRoot })
    assert.deepEqual(repaired.updated, ['official-easytier'])
    assert.equal(fs.readFileSync(path.join(installedDir, 'plugin.mjs'), 'utf8'), '// v1.0.0\n')
    assert.equal(verifyOfficialBundledPluginIntegrity(installedDir, 'official-easytier', fakeSourceRoot), true)
  })

  it('随包插件源文件存在且 Docker 构建上下文与根 Dockerfile 均已放行', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
    const dockerignoreLines = fs.readFileSync(path.join(repoRoot, '.dockerignore'), 'utf8').split(/\r?\n/)
    const mdIgnoreIdx = dockerignoreLines.findIndex(line => line.trim() === '**/*.md')
    assert.ok(mdIgnoreIdx >= 0, '.dockerignore 应当存在 **/*.md 忽略规则')
    const dockerfileContent = fs.readFileSync(path.join(repoRoot, 'Dockerfile'), 'utf8')

    for (const spec of BUNDLED_PLUGINS) {
      for (const fileName of spec.files) {
        const srcFile = path.join(repoRoot, 'examples', 'plugins', spec.dirName, fileName)
        assert.equal(fs.existsSync(srcFile), true, `缺少随包插件源文件：examples/plugins/${spec.dirName}/${fileName}`)
      }
      if (spec.files.includes('README.md')) {
        const allowedAfterMdIgnore = dockerignoreLines
          .slice(mdIgnoreIdx + 1)
          .map(line => line.trim())
          .some(line => line === '!examples/plugins/*/README.md' || line === `!examples/plugins/${spec.dirName}/README.md`)
        assert.equal(
          allowedAfterMdIgnore,
          true,
          `.dockerignore 必须在 **/*.md 之后放行 examples/plugins/${spec.dirName}/README.md`,
        )
      }
      assert.equal(
        dockerfileContent.includes(`COPY examples/plugins/${spec.dirName} ./examples/plugins/${spec.dirName}`),
        true,
        `根 Dockerfile 缺少 COPY examples/plugins/${spec.dirName}`,
      )
    }
  })
})
