import { readMigrationBundle } from '../../infra/game-adapter/dst/migration-bundle'
import { importMigrationBundle } from './migration-import-service'
import { alignClusterOwnership, rewriteImportedShardPorts } from './import-staging'
import fs from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { SaveImportCandidate } from '../../../../shared/contracts/backup'
import {
  DST_APP_ID,
  DST_CLUSTER_NAME,
  DST_CONF_DIR,
  DST_STORAGE_DIR,
} from '../../infra/game-adapter/dst/constants'
import {
  parseClusterIni,
} from '../../infra/game-adapter/dst/cluster-ini'
import {
  resolveClusterPaths,
  resolveInstanceInstallPath,
} from '../../infra/game-adapter/dst/cluster-service'
import {
  readClusterTokenFile,
  validateClusterToken,
  writeClusterTokenFile,
} from '../../infra/game-adapter/dst/cluster-token'
import {
  markPanelMasterWorldSaved,
  markPanelRoomSaved,
} from '../../infra/game-adapter/dst/panel-config-meta'
import {
  parseModOverridesEntries,
} from '../../infra/game-adapter/dst/mod-config'
import { isDstWorkshopModPresent } from '../../infra/game-adapter/dst/mod-download'
import { removeDstLegacyModLinks } from '../../infra/game-adapter/dst/ugc-mod-install'
import { isWorldSeedModId } from '../../infra/game-adapter/dst/world-seed'
import { findDstServerBinary } from '../../infra/game-adapter/dst/cluster-config'
import { normalizeDirectoryPath } from '../../infra/filesystem-browse'
import { replaceDirectory } from '../../infra/backup/archive'
import { LOCAL_NODE_ID } from '../../shared/dst/local-dst-instance'
import { getBlacklistLookupMapSafe } from '../mod/mod-blacklist-service'
import {
  deleteInstanceModsByInstanceId,
  getGameInstanceById,
  listInstanceMods,
  updateGameInstanceRuntime,
  upsertInstanceMod,
} from '../../shared/db/index'
import { createInstanceBackupUnlocked } from './backup-service'
import { InstanceArchiveBusyError, withInstanceArchiveOperationLock } from './archive-lock'
import { isModDownloadAutoStartEnabled, startModDownloadQueue } from '../mod/mod-download-service'
import { syncInstanceModFilesFromDbUnlocked } from '../mod/mod-file-sync-service'
import { MISSING_MOD_CONTENT_ERROR } from '../mod/mod-readiness-service'
import { archiveWorldDefinitions, readArchiveMods, readArchiveWorlds } from '../../infra/game-adapter/dst/world-archive'
import { hasInstanceWorldManifest } from '../../infra/game-adapter/dst/world-registry'
import type { WorldDefinition } from '../../../../shared/contracts/world'
import { withDstPortOperation } from '../../shared/instance/dst-port-operation'
import { assertInstanceRuntimeStopped } from '../../infra/container/instance-stopped'

/** 目录大小扫描上限：超出后停止累计（session 小文件可达数十万，防 probe/导入卡死） */
const SIZE_SCAN_MAX_FILES = 50_000
/** probe 最多返回的集群候选数 */
const PROBE_MAX_CANDIDATES = 10
/** 集群候选向下递归搜索的层数（覆盖用户 zip 包装目录与备份包 klei-storage 布局） */
const PROBE_MAX_SEARCH_DEPTH = 3

// ---------------------------------------------------------------------------
// 源目录探测（probe）
// ---------------------------------------------------------------------------

interface ClusterCandidate {
  dirName: string
  clusterPath: string
}

/** 目录含 cluster.ini 即视为 DST 集群存档（导入与上传识别共用） */
export function isClusterDirectory(dirPath: string): boolean {
  return fs.existsSync(path.join(dirPath, 'cluster.ini'))
}

/** 在目录下寻找形如 Cluster_N 的子集群目录（官方存档固定命名，大小写不敏感匹配） */
function findClusterSubdirectories(parentDir: string): ClusterCandidate[] {
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(parentDir, { withFileTypes: true })
  }
  catch {
    return []
  }
  return entries
    .filter(entry => entry.isDirectory() && /^cluster_\d+$/i.test(entry.name))
    .map(entry => ({
      dirName: entry.name,
      clusterPath: path.join(parentDir, entry.name),
    }))
    .filter(candidate => isClusterDirectory(candidate.clusterPath))
}

/**
 * 识别源目录形态：集群目录本身 / Klei 根 / DoNotStarveTogether 目录 /
 * 客户端 DoNotStarveTogether/<userid>/Cluster_N / 面板备份包 klei-storage 布局。
 * 向下有界递归搜索，兼容用户本地压缩包的任意包装层级。
 */
function findClusterCandidates(sourcePath: string): ClusterCandidate[] {
  if (isClusterDirectory(sourcePath)) {
    return [{ dirName: path.basename(sourcePath), clusterPath: sourcePath }]
  }
  // 选中 DoNotStarveTogether 时优先在其下找
  const confDir = path.join(sourcePath, DST_CONF_DIR)
  if (fs.existsSync(confDir) && fs.statSync(confDir).isDirectory()) {
    const inConfDir = findClusterSubdirectories(confDir)
    if (inConfDir.length > 0) {
      return inConfDir
    }
  }
  const found: ClusterCandidate[] = []
  const visit = (dir: string, depth: number): boolean => {
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    }
    catch {
      return false
    }
    for (const entry of entries) {
      if (found.length >= PROBE_MAX_CANDIDATES) {
        return true
      }
      if (!entry.isDirectory()) {
        continue
      }
      const childDir = path.join(dir, entry.name)
      if (/^cluster_\d+$/i.test(entry.name)) {
        if (isClusterDirectory(childDir)) {
          found.push({ dirName: entry.name, clusterPath: childDir })
        }
        continue
      }
      if (depth < PROBE_MAX_SEARCH_DEPTH && visit(childDir, depth + 1)) {
        return true
      }
    }
    return false
  }
  visit(sourcePath, 1)
  return found.slice(0, PROBE_MAX_CANDIDATES)
}

/** shard 的 save 目录非空即视为世界已生成 */
function isSaveDirectoryGenerated(shardDir: string | undefined): boolean {
  if (!shardDir) {
    return false
  }
  const saveDir = path.join(shardDir, 'save')
  if (!fs.existsSync(saveDir)) {
    return false
  }
  try {
    return fs.readdirSync(saveDir).length > 0
  }
  catch {
    return false
  }
}

interface DirectorySizeScan {
  bytes: number
  fileCount: number
  incomplete: boolean
}

/** 带文件数上限的目录大小统计（符号链接不跟随） */
function scanDirectorySize(dirPath: string): DirectorySizeScan {
  const scan: DirectorySizeScan = { bytes: 0, fileCount: 0, incomplete: false }
  const visit = (current: string) => {
    if (scan.incomplete) {
      return
    }
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    }
    catch {
      return
    }
    for (const entry of entries) {
      if (scan.incomplete) {
        return
      }
      const entryPath = path.join(current, entry.name)
      if (entry.isSymbolicLink()) {
        continue
      }
      if (entry.isDirectory()) {
        visit(entryPath)
        continue
      }
      if (entry.isFile()) {
        scan.fileCount += 1
        if (scan.fileCount > SIZE_SCAN_MAX_FILES) {
          scan.incomplete = true
          return
        }
        try {
          scan.bytes += fs.statSync(entryPath).size
        }
        catch {
          // 文件在扫描期间被删除：跳过
        }
      }
    }
  }
  visit(dirPath)
  return scan
}

function resolveShardDir(clusterPath: string, shard: 'Master' | 'Caves'): string | undefined {
  const shardDir = path.join(clusterPath, shard)
  return fs.existsSync(shardDir) ? shardDir : undefined
}

/**
 * 解析源 modoverrides.lua 的 Mod 条目：Master 优先，Master 缺失时退回 Caves。
 *
 * 面板内置的世界种子 Mod 会随源档一起出现在 modoverrides.lua 里，但它不是玩家订阅的
 * 创意工坊 Mod：留着会被当成一条"未下载"的订阅排进下载队列并永远失败，因此在源头滤掉。
 */
function readSourceModEntries(clusterPath: string) {
  if (fs.existsSync(path.join(clusterPath, '.bsp-worlds.json'))) return readArchiveMods(clusterPath)
  const readEntries = (shard: 'Master' | 'Caves') =>
    parseModOverridesEntries(path.join(clusterPath, shard, 'modoverrides.lua'))
      .filter(entry => !isWorldSeedModId(entry.workshopId))
  const masterEntries = readEntries('Master')
  if (masterEntries.length > 0) {
    return masterEntries
  }
  return readEntries('Caves')
}

function buildCandidateDetail(candidate: ClusterCandidate): { detail: SaveImportCandidate } {
  const warnings: string[] = []
  const registry = readArchiveWorlds(candidate.clusterPath)
  const managed = registry.source === 'manifest'
  const masterDir = resolveShardDir(candidate.clusterPath, 'Master')
  const cavesDir = resolveShardDir(candidate.clusterPath, 'Caves')
  if (!managed && !masterDir) {
    warnings.push('未找到 Master 分片目录，导入后主世界无法启动')
  }

  let clusterName: string | null = null
  let shardEnabled = false
  const clusterIniPath = path.join(candidate.clusterPath, 'cluster.ini')
  try {
    const content = fs.readFileSync(clusterIniPath, 'utf8')
    const parsed = parseClusterIni(content)
    clusterName = parsed.fields.clusterName
    shardEnabled = parsed.fields.shardEnabled
  }
  catch {
    warnings.push('房间配置文件解析失败，未能识别房间名与包含的世界')
  }
  if (!managed && shardEnabled && !cavesDir) {
    warnings.push('源档包含洞穴但没找到洞穴目录，导入后请在「房间设置」重新保存以启用洞穴')
  }

  const extraShardDirs = fs
    .readdirSync(candidate.clusterPath, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !(managed ? registry.worlds.some(world => world.directory === entry.name) : ['Master', 'Caves'].includes(entry.name)))
    .map(entry => entry.name)
  if (extraShardDirs.length > 0) {
    warnings.push(`存在未接管目录（${extraShardDirs.slice(0, 3).join('、')}${extraShardDirs.length > 3 ? ' 等' : ''}），这些目录会原样复制且不会启动`)
  }

  const sizeScan = scanDirectorySize(candidate.clusterPath)

  return {
    detail: {
      dirName: candidate.dirName,
      clusterPath: candidate.clusterPath,
      clusterName,
      shards: [
        ...(masterDir ? ['master' as const] : []),
        ...(cavesDir ? ['caves' as const] : []),
      ],
      ...(managed ? { worlds: archiveWorldDefinitions(candidate.clusterPath) } : {}),
      worldGenerated: managed ? registry.worlds.some(world => isSaveDirectoryGenerated(path.join(candidate.clusterPath, world.directory))) : isSaveDirectoryGenerated(masterDir) || isSaveDirectoryGenerated(cavesDir),
      modCount: readSourceModEntries(candidate.clusterPath).length,
      migration: undefined as SaveImportCandidate['migration'],
      hasTokenFile: fs.existsSync(path.join(candidate.clusterPath, 'cluster_token.txt')),
      sizeBytes: sizeScan.bytes,
      sizeIncomplete: sizeScan.incomplete,
      warnings,
    },
  }
}

export interface ProbeSaveImportResult {
  ok: boolean
  message?: string
  result?: {
    sourcePath: string
    candidates: ReturnType<typeof buildCandidateDetail>['detail'][]
    warnings: string[]
  }
}

/** 探测本地目录可识别出的 DST 集群存档候选（只读操作，不做导入） */
export function probeSaveImportSource(rawSourcePath: string): ProbeSaveImportResult {
  const sourcePath = normalizeDirectoryPath(rawSourcePath)
  if (!fs.existsSync(sourcePath)) {
    return { ok: false, message: '源目录不存在' }
  }
  if (!fs.statSync(sourcePath).isDirectory()) {
    return { ok: false, message: '源路径不是目录' }
  }
  const candidates = findClusterCandidates(sourcePath).slice(0, PROBE_MAX_CANDIDATES)
  if (candidates.length === 0) {
    return { ok: false, message: '未在该目录下找到存档（缺少房间配置文件或房间目录）' }
  }
  try { return {
    ok: true,
    result: {
      sourcePath,
      candidates: candidates.map(buildCandidateDetail).map(item => item.detail),
      warnings: [],
    },
  } } catch (error) { return { ok: false, message: error instanceof Error ? error.message : '源世界清单无效' } }
}

// ---------------------------------------------------------------------------
// 导入执行
// ---------------------------------------------------------------------------

export interface ImportSaveToInstanceOptions {
  app?: FastifyInstance
  instanceId: string
  /** 上传解压后识别出的集群目录绝对路径 */
  sourceClusterPath: string
  /** 可选：源档展示名（如上传的压缩包文件名），用于安全备份备注；缺省用目录名 */
  sourceLabel?: string
  /** 可选：导入时写入的 Klei 集群令牌 */
  clusterToken?: string
  createdBy?: string
}

export interface ImportSaveToInstanceResult {
  ok: boolean
  message?: string
  result?: {
    importedShards: Array<'master' | 'caves'>
    importedWorlds?: WorldDefinition[]
    modCount: number
    missingWorkshopContent: string[]
    tokenSource: 'provided' | 'existing' | 'source' | 'none'
    safetyBackupId?: string
    gamePortSynced?: boolean
    warnings: string[]
  }
}

/** child 是否位于 dir 内部（跨盘符/不同根时必然为否，兼容上传源在系统临时目录的场景） */
function isInsideDir(childPath: string, dirPath: string): boolean {
  const rel = path.relative(path.resolve(dirPath), path.resolve(childPath))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** 源路径不得与目标实例目录互相包含（防自我复制嵌套爆炸） */
export function validateSourceTargetDisjoint(sourcePath: string, installPath: string, clusterRoot: string): string | undefined {
  if (isInsideDir(installPath, sourcePath)) {
    return '源目录不能包含实例安装目录'
  }
  if (isInsideDir(sourcePath, clusterRoot)) {
    return '源目录不能位于实例存档目录内部'
  }
  return undefined
}

/** 清扫同实例历史导入/恢复残留 staging（进程崩溃遗留） */
function cleanStaleStagingDirectories(installPath: string): void {
  try {
    for (const entry of fs.readdirSync(installPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue
      }
      if (entry.name.startsWith('.import-staging-') || entry.name.startsWith('.restore-staging-')) {
        fs.rmSync(path.join(installPath, entry.name), { recursive: true, force: true, maxRetries: 1 })
      }
    }
  }
  catch {
    // best-effort
  }
}

/** 将实例现有 Mod 记录替换为源档 modoverrides 的内容，并探测缺失的 workshop 内容 */
async function syncImportedModsToDb(options: {
  app?: FastifyInstance
  instanceId: string
  installPath: string
  clusterRoot: string
}): Promise<{ modCount: number, missingWorkshopContent: string[], blacklistedWorkshopIds: string[], modSyncOk: boolean }> {
  const { app, instanceId, installPath, clusterRoot } = options
  const entries = readSourceModEntries(clusterRoot)
  const missingWorkshopContent: string[] = []
  const blacklistedWorkshopIds: string[] = []
  try {
    const blacklistMap = await getBlacklistLookupMapSafe(entries.map(entry => entry.workshopId))
    // 导入是整个替换库里的 Mod 清单：先按旧清单收掉 mods/workshop-<id> 接入，
    // 否则被换掉的那些 Mod 会留下链接、继续被 DST 当成仍订阅的 Mod 加载
    const previousMods = await listInstanceMods(instanceId)
    await deleteInstanceModsByInstanceId(instanceId)
    removeDstLegacyModLinks(installPath, previousMods.map(mod => mod.workshopId))
    for (const [index, entry] of entries.entries()) {
      const blacklisted = blacklistMap.has(entry.workshopId)
      if (blacklisted && entry.enabled) {
        blacklistedWorkshopIds.push(entry.workshopId)
      }
      // 源档 modoverrides.lua 只有创意工坊 ID，内容在不在本机必须按磁盘判定：
      // 把没下载的记成「已就绪」会让面板显示全部开启、游戏里却只加载出有文件的那几个。
      const contentPresent = isDstWorkshopModPresent(installPath, entry.workshopId)
      if (!contentPresent && !blacklisted) {
        missingWorkshopContent.push(entry.workshopId)
      }
      await upsertInstanceMod({
        instanceId,
        workshopId: entry.workshopId,
        name: `workshop-${entry.workshopId}`,
        enabled: blacklisted ? false : entry.enabled,
        loadOrder: index,
        installStatus: contentPresent ? 'ready' : 'pending',
        installError: contentPresent ? null : MISSING_MOD_CONTENT_ERROR,
        downloadIntent: null,
        config: JSON.stringify(entry.configurationOptions),
      })
    }
    return { modCount: entries.length, missingWorkshopContent, blacklistedWorkshopIds, modSyncOk: true }
  }
  catch (error) {
    app?.log.warn({ instanceId, error }, '导入后 Mod 入库失败，请到 Mod 页面手动核对')
    return { modCount: entries.length, missingWorkshopContent, blacklistedWorkshopIds, modSyncOk: false }
  }
}

export function validateLocalImportClusterDirectory(rawSourcePath: string):
  | { ok: true, clusterPath: string }
  | { ok: false, message: string } {
  const trimmed = rawSourcePath.trim()
  if (!trimmed) {
    return { ok: false, message: '源存档目录不能为空' }
  }
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, message: '源存档目录必须为绝对路径' }
  }
  const normalized = normalizeDirectoryPath(trimmed)
  if (!fs.existsSync(normalized)) {
    return { ok: false, message: '源存档目录不存在' }
  }
  let rootStat: fs.Stats
  try {
    rootStat = fs.lstatSync(normalized)
  }
  catch {
    return { ok: false, message: '无法读取源存档目录' }
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return { ok: false, message: '源存档路径必须是普通目录（不允许符号链接）' }
  }
  let realRoot: string
  try {
    realRoot = fs.realpathSync(normalized)
  }
  catch {
    return { ok: false, message: '无法解析源存档目录真实路径' }
  }

  const stack = [realRoot]
  while (stack.length > 0) {
    const current = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    }
    catch {
      return { ok: false, message: '读取源存档目录内容失败' }
    }
    for (const entry of entries) {
      const entryPath = path.join(current, entry.name)
      if (entry.isSymbolicLink()) {
        try {
          const targetReal = fs.realpathSync(entryPath)
          if (!isInsideDir(targetReal, realRoot)) {
            return { ok: false, message: '源存档目录包含越界符号链接，已拒绝导入' }
          }
        }
        catch {
          return { ok: false, message: '源存档目录包含无效或越界符号链接，已拒绝导入' }
        }
        continue
      }
      if (entry.isDirectory()) {
        stack.push(entryPath)
      }
    }
  }

  if (!isClusterDirectory(realRoot)) {
    return { ok: false, message: '选中的目录不是有效的饥荒集群存档（缺少 cluster.ini）' }
  }
  return { ok: true, clusterPath: realRoot }
}

/** 将外部 Klei 集群存档导入为目标实例的世界存档（要求实例已停止且已完成游戏安装） */
export async function importSaveToInstance(options: ImportSaveToInstanceOptions): Promise<ImportSaveToInstanceResult> {
  const { app, instanceId, createdBy } = options
  try {
    const instance = await getGameInstanceById(instanceId)
    return await withDstPortOperation(instance?.nodeId ?? LOCAL_NODE_ID, () => withInstanceArchiveOperationLock(instanceId, async () => {
      return await importSaveToInstanceLocked(options)
    }))
  }
  catch (error) {
    if (error instanceof InstanceArchiveBusyError) {
      return { ok: false, message: error.message }
    }
    const message = error instanceof Error ? error.message : '存档导入失败'
    app?.log.error({ instanceId, createdBy, error: message }, '存档导入失败')
    return { ok: false, message: `存档导入失败: ${message}` }
  }
}

async function importSaveToInstanceLocked(options: ImportSaveToInstanceOptions): Promise<ImportSaveToInstanceResult> {
  const { app, instanceId, createdBy } = options

  const instance = await getGameInstanceById(instanceId)
  if (!instance) {
    return { ok: false, message: '实例不存在' }
  }
  if (instance.nodeId !== LOCAL_NODE_ID) {
    return { ok: false, message: '当前仅支持本地节点实例导入存档' }
  }
  if (instance.gameCode !== DST_APP_ID) {
    return { ok: false, message: '当前仅支持 DST 实例导入存档' }
  }
  if (instance.status === 'running') {
    return { ok: false, message: '实例运行中，必须先停止实例再导入存档' }
  }
  await assertInstanceRuntimeStopped(instanceId)

  const installPath = resolveInstanceInstallPath(instance)
  if (!fs.existsSync(installPath)) {
    return { ok: false, message: '实例安装目录不存在，请先完成游戏安装' }
  }
  if (!findDstServerBinary(installPath)) {
    return { ok: false, message: '实例尚未完成游戏安装，请先安装游戏再导入存档' }
  }

  const sourcePath = normalizeDirectoryPath(options.sourceClusterPath)
  if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isDirectory()) {
    return { ok: false, message: '源存档目录不存在' }
  }
  if (!isClusterDirectory(sourcePath)) {
    return { ok: false, message: '这不是有效的存档目录（缺少房间配置文件）' }
  }
  const { clusterRoot } = resolveClusterPaths(installPath)
  const disjointError = validateSourceTargetDisjoint(sourcePath, installPath, clusterRoot)
  if (disjointError) {
    return { ok: false, message: disjointError }
  }

  const stagedMasterDir = resolveShardDir(sourcePath, 'Master')
  const stagedCavesDir = resolveShardDir(sourcePath, 'Caves')
  const sourceWorlds = readArchiveWorlds(sourcePath)
  if (sourceWorlds.source !== 'manifest' && !stagedMasterDir && !stagedCavesDir) {
    return { ok: false, message: '源存档缺少 Master/Caves 分片目录，无法导入' }
  }

  const bundle = await readMigrationBundle(sourcePath)
  if (bundle || sourceWorlds.source === 'manifest' || hasInstanceWorldManifest(installPath) || instance.lastStartupReport?.worlds) {
    if (instance.status !== 'stopped') return { ok: false, message: '请先停止实例再恢复迁移包' }
    return importMigrationBundle({ ...options, sourceClusterPath: sourcePath }, instance, installPath, bundle)
  }

  const warnings: string[] = []
  if (!stagedMasterDir) {
    warnings.push('源存档没有 Master 分片，导入后主世界无法启动')
  }

  // 导入前清扫历史残留 staging，避免堆积
  cleanStaleStagingDirectories(installPath)

  // 导入前安全备份：实例已有存档才创建
  let safetyBackupId: string | undefined
  if (fs.existsSync(path.join(installPath, DST_STORAGE_DIR))) {
    const safety = await createInstanceBackupUnlocked({
      app,
      instanceId,
      kind: 'pre_import',
      note: `导入 ${options.sourceLabel?.trim() || path.basename(sourcePath)} 前的自动安全备份`,
      createdBy: createdBy ?? '',
      saveBeforeArchive: false,
    })
    if (!safety.ok || !safety.backup) {
      return { ok: false, message: safety.message ?? '导入前安全备份失败，已中止导入' }
    }
    safetyBackupId = safety.backup.id
  }

  // staging 采用完整 klei-storage 布局，复用面板 meta 写入函数
  const stagingRoot = path.join(installPath, `.import-staging-${Date.now()}`)
  const stagedCluster = path.join(stagingRoot, DST_STORAGE_DIR, DST_CONF_DIR, DST_CLUSTER_NAME)
  try {
    fs.mkdirSync(stagedCluster, { recursive: true })
    fs.cpSync(sourcePath, stagedCluster, { recursive: true })
  }
  catch (error) {
    fs.rmSync(stagingRoot, { recursive: true, force: true })
    const message = error instanceof Error ? error.message : '复制源存档失败'
    app?.log.error({ instanceId, sourcePath, error: message }, '存档导入复制失败')
    return { ok: false, message: `复制源存档失败: ${message}` }
  }

  try {
    // 端口重写：世界数据与端口无关，统一为实例当前端口体系，避免与其它实例冲突
    const { gamePort, importedShards } = rewriteImportedShardPorts(stagedCluster, instance, installPath, {
      master: Boolean(stagedMasterDir), caves: Boolean(stagedCavesDir),
    })

    // DB 端口对齐：磁盘目标端口与 DB 记录不一致时同步 DB
    let gamePortSynced = false
    if (instance.gamePort !== null && gamePort !== instance.gamePort) {
      await updateGameInstanceRuntime(instanceId, { gamePort: gamePort })
      gamePortSynced = true
      warnings.push(`实例游戏端口已按本机配置重写为 ${gamePort}（原档端口 ${instance.gamePort}）`)
    }

    // 集群令牌：表单提供 > 实例已有 > 源档自带
    const tokenPath = path.join(stagedCluster, 'cluster_token.txt')
    let tokenSource: 'provided' | 'existing' | 'source' | 'none' = 'none'
    const providedToken = options.clusterToken?.trim()
    if (providedToken) {
      const tokenError = validateClusterToken(providedToken)
      if (tokenError) {
        return { ok: false, message: tokenError }
      }
      writeClusterTokenFile(tokenPath, providedToken)
      tokenSource = 'provided'
    }
    else {
      const existingToken = readClusterTokenFile(path.join(clusterRoot, 'cluster_token.txt'))
      if (existingToken && !validateClusterToken(existingToken)) {
        writeClusterTokenFile(tokenPath, existingToken)
        tokenSource = 'existing'
      }
      else if (fs.existsSync(tokenPath)) {
        tokenSource = 'source'
      }
    }
    if (tokenSource === 'none') {
      warnings.push('未配置 Klei 集群令牌，公网游玩需在「房间设置」粘贴后才能被搜到')
    }

    // 面板元数据：房间与主世界均来自源档，标记后面板状态与导入档对齐
    markPanelRoomSaved(stagingRoot)
    markPanelMasterWorldSaved(stagingRoot)

    // 原子替换：staged Cluster_1 换入正式存档位（全新实例时目标父目录尚不存在，先补齐）
    fs.mkdirSync(path.dirname(clusterRoot), { recursive: true })
    replaceDirectory(clusterRoot, stagedCluster)
    fs.rmSync(stagingRoot, { recursive: true, force: true })

    alignClusterOwnership(clusterRoot)

    const modSync = await syncImportedModsToDb({
      app,
      instanceId,
      installPath,
      // 此时 stagedCluster 已改名就位为 clusterRoot，Mod 解析读正式存档
      clusterRoot,
    })
    if (!modSync.modSyncOk) {
      warnings.push('Mod 列表写入面板数据库失败，请到 Mod 页面手动核对，否则下次同步可能丢失导入 Mod 配置')
    }
    if (modSync.missingWorkshopContent.length > 0) {
      warnings.push(`${modSync.missingWorkshopContent.length} 个 Mod 文件尚未准备好，请在「Mod 管理 → 已订阅」处理缺失 Mod`)
    }
    if (modSync.blacklistedWorkshopIds.length > 0) {
      warnings.push(`${modSync.blacklistedWorkshopIds.length} 个 Mod 命中全局黑名单，已自动保持禁用（${modSync.blacklistedWorkshopIds.join(', ')}）`)
    }
    if (modSync.modSyncOk) {
      try {
        // 只把真正就绪的 Mod 写进 modoverrides.lua：否则 DST 每次启动都会自行补下载，
        // legacy 包在容器网络下常超时失败，玩家进游戏只看到一部分 Mod。
        await syncInstanceModFilesFromDbUnlocked(instanceId, installPath)
        // 缺失内容默认不在导入过程里开跑：几十个 Mod 一起下会长时间占住 SteamCMD 串行锁，
        // 由用户在 Mod 页显式点「开始下载」，队列再逐批处理（BSP_MOD_DOWNLOAD_AUTO_START=1 恢复自动）
        if (isModDownloadAutoStartEnabled()) {
          await startModDownloadQueue({ instanceId, installPath })
        }
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        app?.log.warn({ instanceId, error: message }, '导入后同步 Mod 文件失败')
        warnings.push('Mod 配置文件同步失败，请到 Mod 页面手动核对后再启动实例')
      }
    }

    app?.log.info({ instanceId, sourcePath, importedShards, modCount: modSync.modCount }, '存档导入完成')
    return {
      ok: true,
      result: {
        importedShards,
        modCount: modSync.modCount,
        missingWorkshopContent: modSync.missingWorkshopContent,
        tokenSource,
        safetyBackupId,
        gamePortSynced,
        warnings,
      },
    }
  }
  catch (error) {
    fs.rmSync(stagingRoot, { recursive: true, force: true })
    const message = error instanceof Error ? error.message : '存档导入失败'
    app?.log.error({ instanceId, sourcePath, error: message }, '存档导入整理失败')
    return { ok: false, message: `存档导入失败: ${message}` }
  }
}

export { alignClusterOwnership, resolveTargetShardPorts, rewriteStagedServerIni } from './import-staging'
