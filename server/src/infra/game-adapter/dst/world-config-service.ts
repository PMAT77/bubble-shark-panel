import fs from 'node:fs'
import path from 'node:path'
import type { DbGameInstance } from '../../../shared/db'
import type { WorldConfig, WorldConfigIssue, WorldConfigList, WorldConfigSave } from '../../../../../shared/contracts/world-config'
import { worldConfigSaveSchema } from '../../../../../shared/contracts/world-config'
import type { WorldDefinition } from '../../../../../shared/contracts/world'
import { worldSeedPattern } from '../../../../../shared/contracts/shard'
import { WORLD_CONFIG_KEYS } from '../../../../../shared/constants/world-config-keys'
import { getContainerRuntime } from '../../container'
import { buildShardContainerName } from '../../container/naming'
import { beginContentTransaction, rollbackContentSnapshot } from '../../../shared/instance-content/state'
import { updateGameInstanceRuntime } from '../../../shared/db'
import { ownsInstanceContentOperation, markContentRecoveryFailed } from '../../../shared/instance-content/operation'
import { readInstanceWorldRegistry, resolveInstanceWorld, resolveWorldDirectory } from './world-registry'
import { resolveClusterPaths } from './cluster-service'
import { readServerIni, buildServerIni } from './server-ini'
import { readObservedWorldSeed, readWorldSeeds, writeWorldSeed } from './panel-config-meta'
import { buildWorldgenOverride, isValidWorldgenPreset, stripSurfaceOnlyCaveOverrides } from './worldgen-override'
import { buildOverridesBlock, isValidOverrideKey, isValidOverrideValue } from './lua-overrides'
import { isLuaTable, KLEI_PLAINTEXT_HEADER, parseLuaValue, skipWhitespaceAndComments, type LuaValue } from './lua-literal'
import { backupFile, writeFileAtomic } from './atomic-write'
import { inspectClusterWorlds } from './world-catalog'
import { parseClusterIni } from './cluster-ini'
import { validateDstNetworkGamePort } from './constants'
import { hasGeneratedWorld } from './shard-layout'

function readConfig(file: string): string | null {
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('世界配置必须是 1 MiB 以内的普通文件')
    return fs.readFileSync(file, 'utf8')
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
}

export function assertWorldPanelMetadata(installPath: string): void {
  const content = readConfig(path.join(resolveClusterPaths(installPath).clusterRoot, '.bsp-panel-config.json'))
  if (content === null) return
  try { const value: unknown = JSON.parse(content); if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error() }
  catch { throw new Error('世界种子元数据无效，请保留文件并核对配置') }
}

/** 只编辑返回字面量表的配置；复用 Lua 解析器定位真实字段，不把注释或嵌套字段当目标。 */
function literalConfig(content: string | null): Map<string, { value: LuaValue, start: number, end: number }> {
  const fields = new Map<string, { value: LuaValue, start: number, end: number }>()
  if (content === null) return fields
  try {
    const offset = content.startsWith(KLEI_PLAINTEXT_HEADER) ? KLEI_PLAINTEXT_HEADER.length : 0
    let cursor = skipWhitespaceAndComments(content, offset)
    if (!/^return\b/.test(content.slice(cursor))) throw new Error()
    cursor = skipWhitespaceAndComments(content, cursor + 6)
    if (content[cursor++] !== '{') throw new Error()
    for (;;) {
      cursor = skipWhitespaceAndComments(content, cursor)
      if (content[cursor] === '}') break
      const key = /^[A-Za-z_][A-Za-z0-9_]*/.exec(content.slice(cursor))?.[0]
      if (!key || fields.has(key)) throw new Error()
      cursor = skipWhitespaceAndComments(content, cursor + key.length)
      if (content[cursor++] !== '=') throw new Error()
      const start = skipWhitespaceAndComments(content, cursor)
      const parsed = parseLuaValue(content, start)
      fields.set(key, { value: parsed.value, start, end: parsed.next })
      cursor = skipWhitespaceAndComments(content, parsed.next)
      if (content[cursor] === ',' || content[cursor] === ';') cursor += 1
      else if (content[cursor] !== '}') throw new Error()
    }
    cursor = skipWhitespaceAndComments(content, cursor + 1)
    if (content[cursor] === ';') cursor = skipWhitespaceAndComments(content, cursor + 1)
    if (cursor !== content.length) throw new Error()
    return fields
  }
  catch { throw new Error('世界配置含自定义 Lua，无法安全修改，请先核对配置') }
}

interface InspectedWorldConfigFile {
  overrides: Record<string, string>
  preset: string | null
  issues: WorldConfigIssue[]
}

const MAX_WORLD_CONFIG_ISSUES = 16

function configIssueKey(key: string | number): string | null {
  if (typeof key !== 'string') return null
  const display = key.replace(/[\u0000-\u001f\u007f]/g, ' ')
  return display.length <= 128 ? display : `${display.slice(0, 127)}…`
}

function appendConfigIssue(issues: WorldConfigIssue[], issue: WorldConfigIssue): void {
  if (issues.length < MAX_WORLD_CONFIG_ISSUES) {
    issues.push(issue)
  }
  else if (issues.length === MAX_WORLD_CONFIG_ISSUES) {
    issues.push({ file: issue.file, key: null, reason: '还有其他不支持的配置项，已省略其余详情' })
  }
}

function inspectWorldConfigFile(content: string | null, file: WorldConfigIssue['file']): InspectedWorldConfigFile {
  const issues: WorldConfigIssue[] = []
  let fields: Map<string, { value: LuaValue, start: number, end: number }>
  try {
    fields = literalConfig(content)
  }
  catch {
    return { overrides: {}, preset: null, issues: [{ file, key: null, reason: '文件含面板无法安全解析的 Lua' }] }
  }

  const overrideValue = fields.get('overrides')?.value
  const overrides: Record<string, string> = {}
  if (overrideValue !== undefined) {
    if (!isLuaTable(overrideValue)) {
      appendConfigIssue(issues, { file, key: null, reason: 'overrides 不是配置表' })
    }
    else {
      for (const [key, option] of overrideValue.entries) {
        const diagnosticKey = configIssueKey(key)
        if (typeof key !== 'string' || !isValidOverrideKey(key)) {
          appendConfigIssue(issues, { file, key: diagnosticKey, reason: typeof key === 'string'
            ? '键名需以小写字母开头，只含小写字母、数字、下划线，且不超过 64 个字符'
            : '键名不是字符串' })
          continue
        }
        if (key === 'worldseed' && typeof option === 'number') {
          const seed = String(option)
          if (Number.isSafeInteger(option) && worldSeedPattern.test(seed)) {
            overrides[key] = seed
            continue
          }
          appendConfigIssue(issues, { file, key: diagnosticKey, reason: '数字型世界种子必须是 1–15 位非负整数' })
          continue
        }
        if (typeof option !== 'string') {
          appendConfigIssue(issues, { file, key: diagnosticKey, reason: '值不是字符串' })
          continue
        }
        if (option !== '' && !isValidOverrideValue(option)) {
          appendConfigIssue(issues, { file, key: diagnosticKey,
            reason: '值含面板当前不支持的字符或超过 64 个字符' })
          continue
        }
        overrides[key] = option
      }
    }
  }

  const preset = fields.get('preset') ?? fields.get('worldgen_preset') ?? fields.get('settings_preset')
  return { overrides, preset: typeof preset?.value === 'string' ? preset.value : null, issues }
}

function assertWorldConfigFilesEditable(issues: WorldConfigIssue[]): void {
  if (!issues.length) return
  const details = issues.slice(0, 4).map(issue => `${issue.file}${issue.key !== null ? `（${issue.key || '空键名'}）` : ''}：${issue.reason}`).join('；')
  const remainder = issues.length > 4 ? `；另有 ${issues.length - 4} 项` : ''
  throw new Error(`此世界包含面板无法安全修改的配置，已阻止保存：${details}${remainder}`)
}

/** 预设与主从角色独立；读取不迁移文件，不创建缺失世界。 */
export async function readWorldConfigurations(instance: DbGameInstance & { installPath: string }): Promise<WorldConfigList> {
  const registry = readInstanceWorldRegistry(instance.id, instance.installPath)
  if (instance.lastStartupReport?.worlds && registry.source !== 'manifest') throw new Error('世界清单缺失，无法确认完整世界集合')
  assertWorldPanelMetadata(instance.installPath)
  const runtime = getContainerRuntime()
  const worlds = await Promise.all(registry.worlds.map(async (world): Promise<WorldConfig> => {
    const root = resolveWorldDirectory(instance.installPath, world)
    const ini = readConfig(path.join(root, 'server.ini'))
    const fields = readServerIni(ini ?? '')
    const leveldataConfig = inspectWorldConfigFile(readConfig(path.join(root, 'leveldataoverride.lua')), 'leveldataoverride.lua')
    const worldgenConfig = inspectWorldConfigFile(readConfig(path.join(root, 'worldgenoverride.lua')), 'worldgenoverride.lua')
    const observed = readObservedWorldSeed(instance.installPath, world.id)
    let containerStatus: WorldConfig['containerStatus'] = 'not_created'
    try {
      const ref = await runtime.findByName(buildShardContainerName(instance.id, world.id))
      if (ref) {
        const inspected = await runtime.inspect(ref)
        containerStatus = inspected.probeFailed || inspected.restarting ? 'unknown' : inspected.running ? 'running' : 'stopped'
      }
    }
    catch { containerStatus = 'unknown' }
    const kind = world.kind === 'surface' ? 'master' : 'caves'
    const configurationIssues = [...leveldataConfig.issues, ...worldgenConfig.issues]
    return { id: world.id, directory: world.directory, displayName: world.displayName, role: world.role, kind: world.kind,
      enabled: world.enabled, resources: world.resources, configured: ini !== null, containerStatus,
      serverPort: fields.serverPort, steamAuthPort: fields.steamAuthPort, steamMasterPort: fields.steamMasterPort,
      worldgenPreset: worldgenConfig.preset && isValidWorldgenPreset(kind, worldgenConfig.preset) ? worldgenConfig.preset : null,
      overrides: { ...leveldataConfig.overrides, ...worldgenConfig.overrides },
      configurationEditable: configurationIssues.length === 0, configurationIssues,
      worldSeed: readWorldSeeds(instance.installPath)[world.id] ?? null,
      currentWorldSeed: observed && !observed.stale ? observed.seed : null, worldGenerated: hasGeneratedWorld(root) }
  }))
  return { instanceId: instance.id, instanceName: instance.name, instanceStatus: instance.status, managed: registry.source === 'manifest', worlds }
}

function updateWorldgen(
  content: string | null,
  preset: WorldConfigSave['worldgenPreset'],
  input: Record<string, string>,
  worldKind: WorldDefinition['kind'],
): string {
  // 洞穴的 task_set/start_location 由 DST 按世界位置解析，误写的地上取值会让洞穴跑地上任务集
  const overrides = stripSurfaceOnlyCaveOverrides(preset, input, worldKind)
  if (content === null) return buildWorldgenOverride(preset, overrides)
  const fields = literalConfig(content)
  if (fields.size === 1 && fields.has('preset')) {
    const header = content.startsWith(KLEI_PLAINTEXT_HEADER) ? KLEI_PLAINTEXT_HEADER : ''
    return header + buildWorldgenOverride(preset, overrides)
  }
  const presetField = fields.get('preset') ?? fields.get('worldgen_preset')
  const overridesField = fields.get('overrides')
  if (!presetField || !overridesField) throw new Error('世界生成配置无法安全修改，请先核对配置')
  const block = buildOverridesBlock(overrides)
  const edits = [{ ...presetField, replacement: JSON.stringify(preset) },
    { ...overridesField, replacement: block.slice(block.indexOf('{'), block.lastIndexOf('}') + 1) }]
  for (const edit of edits.sort((a, b) => b.start - a.start)) content = content.slice(0, edit.start) + edit.replacement + content.slice(edit.end)
  return content
}

/** 内容锁内校验后一次提交目标 INI、生成配置与种子元数据；失败回滚，保留世界身份。 */
export async function saveWorldConfiguration(instance: DbGameInstance & { installPath: string }, input: WorldConfigSave): Promise<void> {
  if (!ownsInstanceContentOperation(instance.id)) throw new Error('保存世界配置需要实例内容锁')
  const payload = worldConfigSaveSchema.parse(input)
  if (payload.instanceId !== instance.id) throw new Error('世界配置不属于当前实例')
  const registry = readInstanceWorldRegistry(instance.id, instance.installPath)
  if (registry.source !== 'manifest') throw new Error('传统实例请使用原世界配置入口')
  const world: WorldDefinition = resolveInstanceWorld(instance.id, instance.installPath, payload.worldId)
  const root = resolveWorldDirectory(instance.installPath, world)
  const iniPath = path.join(root, 'server.ini'); const worldgenPath = path.join(root, 'worldgenoverride.lua')
  const leveldataConfig = inspectWorldConfigFile(readConfig(path.join(root, 'leveldataoverride.lua')), 'leveldataoverride.lua')
  const originalWorldgen = readConfig(worldgenPath)
  const worldgenConfig = inspectWorldConfigFile(originalWorldgen, 'worldgenoverride.lua')
  assertWorldConfigFilesEditable([...leveldataConfig.issues, ...worldgenConfig.issues])
  const originalIni = readConfig(iniPath)
  if (originalIni === null) throw new Error('世界配置缺失，不能自动创建或覆盖世界')
  const fields = readServerIni(originalIni)
  if (fields.isMaster !== (world.role === 'master')) throw new Error('世界实际角色与清单不一致')
  if (!isValidWorldgenPreset(world.kind === 'surface' ? 'master' : 'caves', payload.worldgenPreset)) throw new Error('世界生成预设与地图类型不匹配')
  for (const [tab, overrides] of [['rules', payload.worldRuleOverrides], ['worldgen', payload.worldgenOverrides]] as const) {
    const allowed = new Set<string>(WORLD_CONFIG_KEYS[world.kind][tab])
    if (Object.keys(overrides ?? {}).some(key => !allowed.has(key))) throw new Error('规则项不属于所选世界或配置分组')
  }
  if (hasGeneratedWorld(root) && (worldgenConfig.preset !== payload.worldgenPreset || Object.keys(payload.worldgenOverrides ?? {}).length)) throw new Error('世界已生成，不能修改预设或地图生成参数')
  if (payload.serverPort !== undefined) {
    if (!['stopped', 'error'].includes(instance.status)) throw new Error('修改端口前请停止整个实例')
    const inspections = inspectClusterWorlds(resolveClusterPaths(instance.installPath).clusterRoot)
    const cluster = parseClusterIni(readConfig(resolveClusterPaths(instance.installPath).clusterIniPath) ?? '').fields
    validateDstNetworkGamePort(cluster.networkMode, payload.serverPort)
    const used = new Set<number>(cluster.shardEnabled ? [cluster.masterPort] : [])
    for (const other of inspections.filter(other => other.directory !== world.directory)) {
      for (const value of [other.settings.serverPort, other.settings.steamAuthPort, other.settings.steamMasterPort]) if (value != null) used.add(value)
    }
    for (const value of [payload.serverPort, payload.steamAuthPort!, payload.steamMasterPort!]) {
      if (used.has(value)) throw new Error('世界端口重复或与分片互联端口冲突')
      used.add(value)
    }
  }
  const ini = buildServerIni({ isMaster: fields.isMaster!, shardName: fields.shardName ?? world.directory,
    serverPort: payload.serverPort ?? fields.serverPort!, steamAuthPort: payload.steamAuthPort ?? fields.steamAuthPort!, steamMasterPort: payload.steamMasterPort ?? fields.steamMasterPort! }, originalIni)
  if ([payload.serverPort ?? fields.serverPort, payload.steamAuthPort ?? fields.steamAuthPort, payload.steamMasterPort ?? fields.steamMasterPort].some(value => value == null)) throw new Error('世界端口配置不完整')
  const overrides = { ...leveldataConfig.overrides, ...worldgenConfig.overrides,
    ...payload.worldRuleOverrides, ...payload.worldgenOverrides }
  const worldgen = updateWorldgen(originalWorldgen, payload.worldgenPreset, overrides, world.kind)
  const meta = path.join(resolveClusterPaths(instance.installPath).clusterRoot, '.bsp-panel-config.json')
  assertWorldPanelMetadata(instance.installPath)
  const transaction = await beginContentTransaction(instance.id, instance.installPath)
  try {
    for (const file of [iniPath, worldgenPath, meta]) transaction.protect(file)
    backupFile(iniPath); backupFile(worldgenPath)
    writeFileAtomic(iniPath, ini); writeFileAtomic(worldgenPath, worldgen)
    if (payload.worldSeed !== undefined) writeWorldSeed(instance.installPath, world.id, payload.worldSeed)
    if (world.role === 'master' && payload.serverPort !== undefined) await updateGameInstanceRuntime(instance.id, { gamePort: payload.serverPort })
    transaction.commit()
  }
  catch (error) {
    try { transaction.rollback(rollbackContentSnapshot) } catch { markContentRecoveryFailed(instance.id, true) }
    throw error
  }
}
