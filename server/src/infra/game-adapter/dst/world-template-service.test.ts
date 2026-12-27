import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { WORLD_CONFIG_KEYS } from '../../../../../shared/constants/world-config-keys'
import { OFFICIAL_WORLD_PRESETS } from '../../../../../shared/constants/world-presets'
import { closeDatabase, initDatabase } from '../../../shared/db'
import { isValidOverrideKey, isValidOverrideValue } from './lua-overrides'
import { isValidWorldgenPreset } from './worldgen-override'
import {
  createWorldTemplate,
  deleteWorldTemplate,
  findWorldTemplateById,
  importWorldTemplates,
  listWorldTemplates,
  parseWorldTemplateLua,
  updateWorldTemplate,
} from './world-template-service'

describe('world-template-service', () => {
  let tmpDir: string

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-world-template-test-'))
    await initDatabase(
      path.join(tmpDir, 'panel.sqlite'),
      path.resolve(process.cwd(), 'server/drizzle'),
      { seedDevelopmentUsers: false },
    )
  })

  after(() => {
    closeDatabase()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('keeps every official preset aligned with WORLD_CONFIG_KEYS and override value format', () => {
    for (const preset of OFFICIAL_WORLD_PRESETS) {
      const shard = preset.worldKind === 'surface' ? 'master' : 'caves'
      assert.equal(isValidWorldgenPreset(shard, preset.worldgenPreset), true, `${preset.id} preset invalid`)

      const allowedRules = new Set<string>(WORLD_CONFIG_KEYS[preset.worldKind].rules)
      const allowedWorldgen = new Set<string>(WORLD_CONFIG_KEYS[preset.worldKind].worldgen)

      for (const [key, value] of Object.entries(preset.ruleOverrides)) {
        assert.equal(allowedRules.has(key), true, `${preset.id} rule key ${key} not allowed`)
        assert.equal(isValidOverrideKey(key), true)
        assert.equal(isValidOverrideValue(value), true)
      }

      for (const [key, value] of Object.entries(preset.worldgenOverrides)) {
        assert.equal(allowedWorldgen.has(key), true, `${preset.id} worldgen key ${key} not allowed`)
        assert.equal(isValidOverrideKey(key), true)
        assert.equal(isValidOverrideValue(value), true)
      }
    }
  })

  it('supports CRUD, duplicate name prevention, and official preset protection', async () => {
    const initial = await listWorldTemplates('surface')
    assert.ok(initial.official.length >= 7)
    assert.equal(initial.custom.length, 0)

    const created = await createWorldTemplate({
      name: '周末养老地上',
      description: '少量狗、长秋短夏',
      worldKind: 'surface',
      worldgenPreset: 'SURVIVAL_DEFAULT_PLUS',
      ruleOverrides: { autumn: 'longseason', summer: 'shortseason', hounds: 'rare' },
      worldgenOverrides: { start_location: 'plus', world_size: 'huge' },
    }, 'admin')

    assert.equal(created.source, 'custom')
    assert.equal(created.ruleCount, 3)
    assert.equal(created.worldgenCount, 2)
    assert.equal((await findWorldTemplateById(created.id))?.name, '周末养老地上')

    await assert.rejects(
      () => createWorldTemplate({
        name: '  周末养老地上 ',
        description: '',
        worldKind: 'surface',
        worldgenPreset: 'SURVIVAL_TOGETHER',
        ruleOverrides: {},
        worldgenOverrides: {},
      }, 'admin'),
      /已存在名为/,
    )

    const updated = await updateWorldTemplate(created.id, {
      name: '周末养老地上 v2',
      description: '更新说明',
      worldKind: 'surface',
      worldgenPreset: 'SURVIVAL_TOGETHER',
      ruleOverrides: { autumn: 'verylongseason' },
      worldgenOverrides: {},
    })
    assert.equal(updated.name, '周末养老地上 v2')
    assert.equal(updated.ruleCount, 1)
    assert.equal(updated.worldgenCount, 0)

    await assert.rejects(
      () => updateWorldTemplate('official:surface:relaxed', {
        name: '改官方',
        description: '',
        worldKind: 'surface',
        worldgenPreset: 'SURVIVAL_TOGETHER',
        ruleOverrides: {},
        worldgenOverrides: {},
      }),
      /官方内置预设不支持修改/,
    )

    await assert.rejects(
      () => deleteWorldTemplate('official:surface:relaxed'),
      /官方内置预设不支持删除/,
    )

    await deleteWorldTemplate(created.id)
    assert.equal(await findWorldTemplateById(created.id), undefined)
  })

  it('parses worldgenoverride.lua and leveldataoverride.lua safely without executing Lua', () => {
    const surfaceLua = `
      -- 注释内容
      return {
        override_enabled = true,
        preset = "RELAXED",
        overrides = {
          autumn = "longseason",
          world_size = "huge",
          custom_mod_option = "enabled",
        },
      }
    `
    const parsedSurface = parseWorldTemplateLua({ content: surfaceLua })
    assert.equal(parsedSurface.detectedWorldKind, 'surface')
    assert.equal(parsedSurface.resolvedWorldKind, 'surface')
    assert.equal(parsedSurface.worldgenPreset, 'SURVIVAL_TOGETHER')
    assert.equal(parsedSurface.ruleOverrides.autumn, 'longseason')
    assert.equal(parsedSurface.ruleOverrides.portalresurection, 'always')
    assert.equal(parsedSurface.worldgenOverrides.world_size, 'huge')
    assert.deepEqual(parsedSurface.ignoredKeys, ['custom_mod_option'])

    const caveLua = `
      return {
        location = "cave",
        id = "DST_CAVE_PLUS",
        overrides = {
          earthquakes = "rare",
          cavelight = "fast",
          task_set = "default",
          start_location = "plus",
        },
      }
    `
    const parsedCave = parseWorldTemplateLua({ content: caveLua })
    assert.equal(parsedCave.detectedWorldKind, 'caves')
    assert.equal(parsedCave.worldgenPreset, 'DST_CAVE_PLUS')
    assert.deepEqual(parsedCave.ruleOverrides, { earthquakes: 'rare' })
    assert.deepEqual(parsedCave.worldgenOverrides, { cavelight: 'fast' })
    assert.ok(parsedCave.warnings.some(item => item.includes('task_set')))

    assert.throws(
      () => parseWorldTemplateLua({ content: 'os.execute("whoami"); return {}' }),
      /必须返回配置表|不支持/,
    )
    assert.throws(
      () => parseWorldTemplateLua({ content: 'return { overrides = { a = os.getenv("PATH") } }' }),
      /不支持|unsupported identifier/i,
    )
  })

  it('imports templates with rename, overwrite, and skip conflict strategies', async () => {
    const baseItem = {
      name: '导入测试模板',
      description: '初代',
      worldKind: 'caves' as const,
      worldgenPreset: 'DST_CAVE' as const,
      ruleOverrides: { earthquakes: 'rare' },
      worldgenOverrides: { world_size: 'medium' },
    }
    const first = await importWorldTemplates({ conflictStrategy: 'rename', templates: [baseItem] }, 'admin')
    assert.equal(first.imported.length, 1)

    const skipped = await importWorldTemplates({ conflictStrategy: 'skip', templates: [baseItem] }, 'admin')
    assert.equal(skipped.skipped.length, 1)

    const renamed = await importWorldTemplates({ conflictStrategy: 'rename', templates: [baseItem] }, 'admin')
    assert.equal(renamed.imported.length, 1)
    assert.equal(renamed.imported[0]?.name, '导入测试模板 (2)')

    const overwritten = await importWorldTemplates({
      conflictStrategy: 'overwrite',
      templates: [{ ...baseItem, description: '覆盖后的版本' }],
    }, 'admin')
    assert.equal(overwritten.overwritten.length, 1)
    assert.equal(overwritten.overwritten[0]?.description, '覆盖后的版本')
  })
})
