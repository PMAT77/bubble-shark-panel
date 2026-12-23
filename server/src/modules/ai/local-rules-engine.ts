import type {
  AiDiagnosisFinding,
  AiLocalDiagnosisReport,
  AiLocalQueryIntent,
  AiSuggestedAction,
} from '../../../../shared/contracts/ai'
import { classifyKleiStartupLoginFailure } from '../instance/container-log-probe'
import type { AiCollectedContext } from './context-collector'

interface LocalTopicRule {
  label: string
  categories: AiDiagnosisFinding['category'][]
  pattern: RegExp
}

const LOCAL_TOPIC_RULES: readonly LocalTopicRule[] = [
  {
    label: 'Mod / 模组',
    categories: ['mod', 'lua'],
    pattern: /mod|模组|创意工坊|工坊|冲突|订阅|下载失败|黑名单|workshop/i,
  },
  {
    label: '洞穴 / 多世界',
    categories: ['world', 'port'],
    pattern: /洞穴|从世界|地上|地下|分片|连不上|世界|master|caves/i,
  },
  {
    label: '端口与网络',
    categories: ['port'],
    pattern: /端口|占用|bind|eaddrinuse|udp|防火墙/i,
  },
  {
    label: '内存与闪退',
    categories: ['memory', 'lua'],
    pattern: /内存|oom|闪退|卡死|爆内存|swap|137|killed/i,
  },
  {
    label: '令牌与登录',
    categories: ['login'],
    pattern: /令牌|token|登录|大厅|klei|账号|房间.*搜不到|联机/i,
  },
  {
    label: 'Lua 崩溃日志',
    categories: ['lua', 'mod'],
    pattern: /lua|崩溃|堆栈|traceback|报错栈|脚本/i,
  },
]

const FULL_CHECK_FORCE_PATTERN = /全面|全部|完整体检|一键体检/i
const FULL_CHECK_INTENT_PATTERN = /体检|健康|检查|全面|全部|诊断|报错|错误|异常|故障|问题|启动失败|起不来|日志|状态|怎么了|为什么|排查|分析|卡住|挂了/i

export interface LocalQueryClassification {
  intent: AiLocalQueryIntent
  topicLabel?: string
  categories?: AiDiagnosisFinding['category'][]
}

export function classifyLocalDiagnosisQuery(userQuestion?: string): LocalQueryClassification {
  const trimmed = userQuestion?.trim() ?? ''
  if (!trimmed) {
    return { intent: 'full_check' }
  }
  if (FULL_CHECK_FORCE_PATTERN.test(trimmed)) {
    return { intent: 'full_check' }
  }
  for (const rule of LOCAL_TOPIC_RULES) {
    if (rule.pattern.test(trimmed)) {
      return {
        intent: 'topic_match',
        topicLabel: rule.label,
        categories: rule.categories,
      }
    }
  }
  if (FULL_CHECK_INTENT_PATTERN.test(trimmed)) {
    return { intent: 'full_check' }
  }
  return { intent: 'unrecognized_chat' }
}

function extractLinesMatching(text: string, pattern: RegExp, max = 4): string[] {
  const matched: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (pattern.test(line)) {
      matched.push(line.length > 220 ? `${line.slice(0, 219)}…` : line)
      if (matched.length >= max) break
    }
  }
  return matched
}

function extractWorkshopIdsFromLuaErrors(text: string): string[] {
  const ids = new Set<string>()
  const sections = text.split(/LUA ERROR stack traceback:/i)
  const searchPool = sections.length > 1 ? sections.slice(1).join('\n') : ''
  for (const match of searchPool.matchAll(/workshop-(\d+)/g)) {
    if (match[1]) ids.add(match[1])
  }
  if (ids.size === 0) {
    for (const line of text.split(/\r?\n/)) {
      if (/ModIndex|modmain|error/i.test(line)) {
        for (const match of line.matchAll(/workshop-(\d+)/g)) {
          if (match[1]) ids.add(match[1])
        }
      }
    }
  }
  return [...ids]
}

export function runLocalRulesDiagnosis(
  ctx: AiCollectedContext,
  userQuestion?: string,
): AiLocalDiagnosisReport {
  const findings: AiDiagnosisFinding[] = []
  const instanceId = ctx.instance.id
  const logText = ctx.combinedLogText

  // ── 规则 1：Klei 登录与集群令牌 ──────────────────────────────────────────
  const loginDiag = classifyKleiStartupLoginFailure(logText)
  if (loginDiag) {
    findings.push({
      ruleId: `login:${loginDiag.code}`,
      severity: 'critical',
      category: 'login',
      title: loginDiag.code === 'DST_CLUSTER_TOKEN_INVALID'
        ? 'Klei 集群令牌无效或已过期'
        : loginDiag.code === 'KLEI_ACCOUNT_NOT_OWNED'
          ? 'Klei 账号缺少游戏拥有权'
          : loginDiag.code === 'KLEI_LOGIN_NETWORK_FAILURE'
            ? '连接 Klei 登录服务器失败'
            : 'Klei 服务器登录失败',
      summary: loginDiag.message,
      evidence: extractLinesMatching(logText, /E_INVALID_TOKEN|ACCOUNT_NOT_OWNED|CURL ERROR|Your Server Will Not Start/i, 4),
      steps: loginDiag.code === 'DST_CLUSTER_TOKEN_INVALID'
        ? [
            '前往「房间设置」检查并重新生成有效的 Klei 集群令牌（pds-g^...）',
            '若仅作局域网测试，可切换为离线模式后重启实例',
          ]
        : [
            '检查服务器/本机网络连通性、代理或防火墙策略',
            '确认后尝试重新启动实例并观察实时控制台',
          ],
      actions: [
        { type: 'navigate_room', label: '前往房间设置', instanceId },
        { type: 'navigate_console', label: '查看控制台', instanceId },
      ],
    })
  }
  if (/E_ROWID_EXIST/i.test(logText)) {
    findings.push({
      ruleId: 'login:row_id_exist',
      severity: 'warning',
      category: 'login',
      title: '大厅房间记录残留（E_ROWID_EXIST）',
      summary: 'Klei 大厅仍保留上一次未正常释放的房间记录，短时间重启可能导致注册失败。',
      evidence: extractLinesMatching(logText, /E_ROWID_EXIST/i, 2),
      steps: ['停止实例后等待 30–60 秒再重新启动', '如仍持续出现，请检查是否存在残留的游戏进程'],
      actions: [{ type: 'navigate_console', label: '查看控制台', instanceId }],
    })
  }

  // ── 规则 2：Lua 崩溃堆栈归因 Mod ─────────────────────────────────────────
  const hasLuaError = /LUA ERROR stack traceback:/i.test(logText)
  if (hasLuaError) {
    const implicatedIds = extractWorkshopIdsFromLuaErrors(logText)
    const modMap = new Map(ctx.mods.map(m => [m.workshopId, m]))
    const evidence = extractLinesMatching(logText, /LUA ERROR|\[string .+\]:\d+:|attempt to |stack overflow/i, 5)

    if (implicatedIds.length > 0) {
      for (const workshopId of implicatedIds.slice(0, 4)) {
        const mod = modMap.get(workshopId)
        const name = mod?.name ?? `workshop-${workshopId}`
        findings.push({
          ruleId: `lua:mod:${workshopId}`,
          severity: 'critical',
          category: 'mod',
          title: `Lua 崩溃堆栈命中 Mod「${name}」`,
          summary: mod
            ? `在报错堆栈中定位到 workshop-${workshopId}（当前加载顺序 #${mod.loadOrder}，${mod.enabled ? '已启用' : '已禁用'}）。可能是版本不兼容或与其他 Mod 冲突。`
            : `在报错堆栈中定位到 workshop-${workshopId}，可能是外部/本地残余 Mod 导致崩溃。`,
          evidence,
          workshopId,
          steps: [
            '在模组管理中暂时禁用该 Mod 后重启测试',
            '检查该 Mod 是否依赖前置库 Mod，或尝试更新至最新版本',
            '若多个 Mod 同时命中堆栈，建议二分法逐个排查冲突',
          ],
          actions: [
            { type: 'navigate_mods', label: `排查 Mod (${workshopId})`, instanceId, workshopId },
            { type: 'navigate_console', label: '查看完整日志', instanceId },
          ],
        })
      }
    }
    else {
      findings.push({
        ruleId: 'lua:generic_error',
        severity: 'critical',
        category: 'lua',
        title: '检测到 Lua 运行时致命错误',
        summary: '日志包含 LUA ERROR 堆栈，但未直接出现 workshop ID，可能来自存档脚本异常、核心引擎更新或本地未归档 Mod。',
        evidence,
        steps: [
          '打开实时控制台定位 LUA ERROR 上方 10 行内的触发事件',
          '若最近刚更新过游戏或改动世界配置，可先尝试回档或备份后逐批禁用 Mod',
        ],
        actions: [
          { type: 'navigate_console', label: '查看控制台', instanceId },
          { type: 'navigate_backups', label: '查看存档备份', instanceId },
        ],
      })
    }
  }

  // ── 规则 3：Mod 黑名单、下载失败与副本过期 ──────────────────────────────
  const blacklistedHit = ctx.mods.filter(m => m.blacklisted && m.enabled)
  for (const mod of blacklistedHit.slice(0, 3)) {
    findings.push({
      ruleId: `mod:blacklist:${mod.workshopId}`,
      severity: 'warning',
      category: 'mod',
      title: `已启用 Mod 命中全局黑名单：${mod.name}`,
      summary: mod.blacklistReason
        ? `全局黑名单原因：${mod.blacklistReason}`
        : '该 Mod 已被管理员加入全局禁用黑名单，可能会影响正常启停或同步。',
      evidence: [`workshop-${mod.workshopId}（${mod.name}）`],
      workshopId: mod.workshopId,
      steps: ['前往模组管理卸载或禁用该 Mod'],
      actions: [{ type: 'navigate_mods', label: '前往模组管理', instanceId, workshopId: mod.workshopId }],
    })
  }

  const failedMods = ctx.mods.filter(m => m.enabled && m.installStatus === 'failed')
  if (failedMods.length > 0) {
    findings.push({
      ruleId: 'mod:download_failed',
      severity: 'warning',
      category: 'mod',
      title: `${failedMods.length} 个已启用 Mod 下载或安装失败`,
      summary: `失败项：${failedMods.slice(0, 4).map(m => `${m.name}(${m.workshopId})`).join('、')}`,
      evidence: failedMods.slice(0, 4).map(m => `workshop-${m.workshopId}: ${m.installError || '安装失败'}`),
      steps: ['前往模组管理重试下载，或检查面板 Steam 代理配置'],
      actions: [{ type: 'navigate_mods', label: '前往模组管理', instanceId }],
    })
  }

  const staleMods = ctx.mods.filter(m => m.enabled && m.loadedCopyStale)
  if (staleMods.length > 0) {
    findings.push({
      ruleId: 'mod:stale_copy',
      severity: 'info',
      category: 'mod',
      title: `${staleMods.length} 个 Mod 的运行副本已过期`,
      summary: `游戏加载的副本旧于最新下载版本：${staleMods.slice(0, 4).map(m => m.name).join('、')}`,
      evidence: staleMods.slice(0, 4).map(m => `workshop-${m.workshopId} [副本过期]`),
      steps: ['在模组管理中触发更新或重新落位，并在维护窗口重启实例'],
      actions: [{ type: 'navigate_mods', label: '前往模组管理', instanceId }],
    })
  }

  // ── 规则 4：端口冲突与多世界互联 ────────────────────────────────────────
  if (ctx.overlappingPorts.length > 0) {
    findings.push({
      ruleId: 'port:overlap_running',
      severity: 'critical',
      category: 'port',
      title: `与同节点运行中实例端口冲突（${ctx.overlappingPorts.join('、')}）`,
      summary: '该实例配置的 UDP 端口与当前节点上其他运行中的实例重叠，启动后会绑定失败或串流。',
      evidence: [`冲突端口：${ctx.overlappingPorts.join(', ')}`],
      steps: ['在实例设置中重新自动分配端口，或先停止占用端口的其他实例'],
      actions: [{ type: 'navigate_worlds', label: '前往世界管理', instanceId }],
    })
  }
  else if (ctx.hostPortConflicts.length > 0) {
    findings.push({
      ruleId: 'port:host_in_use',
      severity: 'critical',
      category: 'port',
      title: `宿主机 UDP 端口已被占用（${ctx.hostPortConflicts.join('、')}）`,
      summary: '宿主机当前已有其他进程占用了本实例所需端口，会导致服务端无法正常启动。',
      evidence: [`占用端口：${ctx.hostPortConflicts.join(', ')}`],
      steps: ['释放占用该端口的残留进程，或在面板中重新分配端口'],
      actions: [{ type: 'navigate_worlds', label: '前往世界管理', instanceId }],
    })
  }
  else if (/EADDRINUSE|bind failed|Could not bind/i.test(logText)) {
    findings.push({
      ruleId: 'port:log_bind_failed',
      severity: 'critical',
      category: 'port',
      title: '日志显示网络端口绑定失败',
      summary: '服务端日志出现端口绑定错误，可能是同端口残留进程或宿主机端口冲突。',
      evidence: extractLinesMatching(logText, /EADDRINUSE|bind failed|Could not bind/i, 3),
      steps: ['确认同节点没有重复实例运行', '检查世界分片端口配置并重试启动'],
      actions: [{ type: 'navigate_worlds', label: '前往世界管理', instanceId }],
    })
  }

  const startup = ctx.instance.lastStartupReport
  if (ctx.instance.status === 'running' && startup?.status === 'failed' && startup.master.state === 'ready') {
    findings.push({
      ruleId: 'world:partial_failure',
      severity: 'warning',
      category: 'world',
      title: '主世界正常运行，但从世界（如洞穴）启动异常',
      summary: startup.diagnosis?.message || '部分从世界未能成功就绪或未能连上主世界。',
      evidence: startup.worlds
        ? Object.entries(startup.worlds)
            .filter(([, w]) => w.state === 'failed')
            .map(([id, w]) => `${id}: state=${w.state}`)
        : [],
      steps: ['打开控制台切换查看从世界日志，排查是否仅某个世界加载了不兼容 Mod 或端口冲突'],
      actions: [
        { type: 'navigate_console', label: '查看控制台', instanceId },
        { type: 'navigate_worlds', label: '前往世界管理', instanceId },
      ],
    })
  }

  // ── 规则 5：内存保护锁定与 OOM 风险 ──────────────────────────────────────
  const oomEvidence = ctx.instance.runtimeFailureKind === 'memory_protection'
    || ctx.instance.runtimeFailureKind === 'memory'
    || ctx.instance.lastExitCode === 137
    || /oom-kill|out of memory|Killed process/i.test(logText)

  if (oomEvidence) {
    findings.push({
      ruleId: 'memory:oom_or_protected',
      severity: 'critical',
      category: 'memory',
      title: ctx.instance.runtimeFailureKind === 'memory_protection'
        ? '已触发内存保护锁定'
        : '疑似内存不足（OOM）导致进程退出',
      summary: ctx.hostMemory
        ? `当前宿主机可用内存约 ${ctx.hostMemory.availableMb ?? '未知'} MiB，Swap 剩余约 ${ctx.hostMemory.swapFreeMb ?? '未知'} MiB；按 ${ctx.summary.enabledModCount} 个启用 Mod 估算规划下界约 ${ctx.estimatedRequiredMemoryMb} MiB。`
        : '检测到 OOM 或退出码 137 信号，建议排查 Mod 内存占用并增加可用内存/Swap。',
      evidence: extractLinesMatching(logText, /oom-kill|out of memory|Killed process/i, 3),
      steps: [
        '精简高内存消耗的 Mod 或暂缓同时开启多个世界',
        '在低内存 Linux 服务器上建议配置足够的 Swap（如 bsp setup-swap）',
      ],
      actions: [{ type: 'navigate_mods', label: '查看启用 Mod', instanceId }],
    })
  }
  else if (
    ctx.hostMemory
    && ctx.hostMemory.availableMb !== null
    && (ctx.hostMemory.availableMb + (ctx.hostMemory.swapFreeMb ?? 0)) < ctx.estimatedRequiredMemoryMb
  ) {
    findings.push({
      ruleId: 'memory:low_headroom',
      severity: 'warning',
      category: 'memory',
      title: '宿主机可用内存余量偏低',
      summary: `当前可用内存与 Swap 合计约 ${ctx.hostMemory.availableMb + (ctx.hostMemory.swapFreeMb ?? 0)} MiB，低于按 ${ctx.summary.enabledModCount} 个启用 Mod 估算的 ${ctx.estimatedRequiredMemoryMb} MiB。`,
      evidence: [],
      steps: ['启动多世界或大型 Mod 合集前建议预留足够内存，避免被系统 OOM 终止'],
      actions: [{ type: 'navigate_mods', label: '前往模组管理', instanceId }],
    })
  }

  // ── 规则 6：实例报错但未命中具体规则 ────────────────────────────────────
  if (findings.length === 0 && (ctx.instance.status === 'error' || ctx.instance.lastError)) {
    findings.push({
      ruleId: 'status:unclassified_error',
      severity: 'warning',
      category: 'status',
      title: '实例存在异常记录（暂未匹配到内置规则）',
      summary: ctx.instance.lastError || '实例当前处于异常状态，但日志中未命中常见错误指纹。',
      evidence: [],
      steps: [
        '打开实时控制台检查最后 50 行输出',
        '如需深度分析复杂日志或自定义报错，可在设置页的「AI 模型」中配置自有大模型 API',
      ],
      actions: [{ type: 'navigate_console', label: '查看控制台', instanceId }],
    })
  }

  const computeHealthStatus = (list: AiDiagnosisFinding[]): AiLocalDiagnosisReport['healthStatus'] => {
    const crit = list.filter(f => f.severity === 'critical').length
    const warn = list.filter(f => f.severity === 'warning').length
    return crit > 0 ? 'error' : warn > 0 ? 'warning' : 'healthy'
  }

  const classification = classifyLocalDiagnosisQuery(userQuestion)

  if (classification.intent === 'unrecognized_chat') {
    const overallHealth = computeHealthStatus(findings)
    const countTip = findings.length > 0
      ? ` 当前实例检测到 ${findings.length} 项待排查问题，可点击下方按钮查看完整体检报告。`
      : ''
    return {
      instanceId,
      instanceName: ctx.instance.name,
      generatedAt: new Date().toISOString(),
      healthStatus: overallHealth,
      summary: `当前为本地离线规则模式，仅支持一键体检与故障关键词检索，暂不支持自由对话。${countTip}`,
      findings: [],
      contextSummary: ctx.summary,
      queryIntent: 'unrecognized_chat',
      otherFindingsCount: findings.length,
    }
  }

  if (classification.intent === 'topic_match' && classification.categories && classification.topicLabel) {
    const allowed = new Set(classification.categories)
    const matchedFindings = findings.filter(f => allowed.has(f.category))
    const otherFindingsCount = findings.length - matchedFindings.length
    const topicLabel = classification.topicLabel

    let summary: string
    if (matchedFindings.length > 0) {
      summary = `针对「${topicLabel}」检出 ${matchedFindings.length} 项相关问题`
      if (otherFindingsCount > 0) {
        summary += `，另有 ${otherFindingsCount} 项其他类别提醒可点一键体检查看`
      }
      summary += '。'
    }
    else {
      summary = `未在当前日志与状态中检测到与「${topicLabel}」相关的异常。`
      if (otherFindingsCount > 0) {
        summary += `不过实例存在 ${otherFindingsCount} 项其他类别待排查项，可点击运行完整体检查看。`
      }
    }

    return {
      instanceId,
      instanceName: ctx.instance.name,
      generatedAt: new Date().toISOString(),
      healthStatus: matchedFindings.length > 0 ? computeHealthStatus(matchedFindings) : 'healthy',
      summary,
      findings: matchedFindings,
      contextSummary: ctx.summary,
      queryIntent: 'topic_match',
      matchedTopicLabel: topicLabel,
      otherFindingsCount,
    }
  }

  const criticalCount = findings.filter(f => f.severity === 'critical').length
  const warningCount = findings.filter(f => f.severity === 'warning').length
  const healthStatus = computeHealthStatus(findings)

  let summary: string
  if (healthStatus === 'healthy') {
    const runningWorlds = ctx.worlds.filter(w => w.state === 'running').length
    summary = ctx.instance.status === 'running'
      ? `实例「${ctx.instance.name}」运行状态正常（${runningWorlds}/${ctx.worlds.length || 1} 个世界在线，启用 ${ctx.summary.enabledModCount} 个 Mod），未检测到登录失败、Lua 崩溃、端口冲突或 OOM 信号。`
      : `实例「${ctx.instance.name}」当前处于「${ctx.instance.status}」状态（已订阅 ${ctx.summary.modCount} 个 Mod），未在现有日志与配置中发现明确故障指纹。`
    if (userQuestion && userQuestion.trim().length > 0 && !/体检|健康|状态|检查/.test(userQuestion)) {
      summary += ' 当前为本地离线规则诊断，若需围绕你的具体问题做深入推理或联网检索，可在模型下拉框切换自定义大模型 API。'
    }
  }
  else {
    summary = `共检出 ${criticalCount} 项严重问题、${warningCount} 项警告，请优先按下列步骤排查。`
  }

  return {
    instanceId,
    instanceName: ctx.instance.name,
    generatedAt: new Date().toISOString(),
    healthStatus,
    summary,
    findings,
    contextSummary: ctx.summary,
    queryIntent: 'full_check',
    otherFindingsCount: 0,
  }
}

export function formatLocalReportMarkdown(report: AiLocalDiagnosisReport): string {
  const badge = report.healthStatus === 'error'
    ? '异常'
    : report.healthStatus === 'warning'
      ? '需关注'
      : '正常'
  const parts: string[] = [
    `### 本地离线诊断（${badge}）`,
    report.summary,
  ]
  for (const item of report.findings) {
    const label = item.severity === 'critical' ? '严重' : item.severity === 'warning' ? '警告' : '提示'
    parts.push(`\n#### [${label}] ${item.title}`)
    parts.push(item.summary)
    if (item.evidence.length > 0) {
      parts.push('```\n' + item.evidence.join('\n') + '\n```')
    }
    if (item.steps.length > 0) {
      parts.push(item.steps.map(step => `- ${step}`).join('\n'))
    }
  }
  return parts.join('\n\n')
}

export function collectReportActions(report: AiLocalDiagnosisReport): AiSuggestedAction[] {
  const seen = new Set<string>()
  const actions: AiSuggestedAction[] = []
  for (const finding of report.findings) {
    for (const action of finding.actions) {
      const key = `${action.type}:${action.instanceId ?? ''}:${action.workshopId ?? ''}:${action.command ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      actions.push(action)
      if (actions.length >= 6) return actions
    }
  }
  return actions
}
