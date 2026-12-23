import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AiCollectedContext } from './context-collector'
import { runLocalRulesDiagnosis } from './local-rules-engine'

function makeContext(overrides: Partial<AiCollectedContext> = {}): AiCollectedContext {
  return {
    instance: {
      id: 'inst-1',
      nodeId: 'local-node',
      name: '测试森林服',
      gameCode: '343050',
      status: 'running',
      containerId: 'c1',
      runtimePid: 100,
      runtimeStartedAt: new Date().toISOString(),
      installPath: '/data/inst-1',
      configPath: null,
      queryPort: null,
      gamePort: 10999,
      rconPort: null,
      lastCommand: null,
      lastExitCode: null,
      lastError: null,
      lastErrorPhase: null,
      runtimeWarning: null,
      runtimeReadyAt: new Date().toISOString(),
      runtimeFailureKind: null,
      unexpectedExitAt: null,
      installLogStatus: null,
      installPercent: null,
      installLogUpdatedAt: null,
      updateAvailable: false,
      localBuildId: null,
      remoteBuildId: null,
      updateCheckedAt: null,
      autoStart: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    runtimeMode: 'native',
    installPath: '/data/inst-1',
    worlds: [
      { id: 'master', displayName: '地上', kind: 'surface', role: 'master', enabled: true, configured: true, state: 'running' },
    ],
    worldLogSlices: [],
    consoleLogText: '',
    combinedLogText: '',
    mods: [],
    blacklistedMap: new Map(),
    overlappingPorts: [],
    hostPortConflicts: [],
    hostMemory: { totalMb: 8192, availableMb: 4096, swapTotalMb: 2048, swapFreeMb: 2048 },
    estimatedRequiredMemoryMb: 512,
    clusterConfigSnippet: '',
    summary: {
      instanceId: 'inst-1',
      instanceName: '测试森林服',
      status: 'running',
      runtimeMode: 'native',
      worldCount: 1,
      logLinesCount: 10,
      modCount: 0,
      enabledModCount: 0,
      includeLogs: true,
      includeMods: true,
      includeConfig: true,
      redaction: { secrets: 0, playerIds: 0, paths: 0, ips: 0 },
    },
    promptSnapshotText: '',
    ...overrides,
  }
}

describe('AI 本地离线规则诊断引擎', () => {
  it('健康态实例无误报', () => {
    const report = runLocalRulesDiagnosis(makeContext())
    assert.equal(report.healthStatus, 'healthy')
    assert.equal(report.findings.length, 0)
  })

  it('精准识别 Lua 堆栈中的 workshop ID 并关联 Mod 名称', () => {
    const ctx = makeContext({
      mods: [
        {
          workshopId: '123456789',
          name: '测试冲突模组',
          enabled: true,
          loadOrder: 2,
          installStatus: 'ready',
          installError: null,
          loadedCopyStale: false,
          blacklisted: false,
        },
      ],
      combinedLogText: [
        'LUA ERROR stack traceback:',
        '[string "../mods/workshop-123456789/modmain.lua"]:42: attempt to index field \'foo\' (a nil value)',
      ].join('\n'),
    })
    const report = runLocalRulesDiagnosis(ctx)
    assert.equal(report.healthStatus, 'error')
    const hit = report.findings.find(f => f.ruleId === 'lua:mod:123456789')
    assert.ok(hit)
    assert.ok(hit.title.includes('测试冲突模组'))
    assert.equal(hit.workshopId, '123456789')
  })

  it('识别 Klei 集群令牌失效与端口冲突', () => {
    const ctx = makeContext({
      overlappingPorts: [10999],
      combinedLogText: 'E_INVALID_TOKEN: Invalid cluster token\nYour Server Will Not Start',
    })
    const report = runLocalRulesDiagnosis(ctx)
    assert.equal(report.healthStatus, 'error')
    assert.ok(report.findings.some(f => f.ruleId === 'login:DST_CLUSTER_TOKEN_INVALID'))
    assert.ok(report.findings.some(f => f.ruleId === 'port:overlap_running'))
  })

  it('识别黑名单 Mod 与内存保护锁定', () => {
    const base = makeContext()
    const ctx = makeContext({
      instance: { ...base.instance, runtimeFailureKind: 'memory_protection' },
      mods: [
        {
          workshopId: '999888',
          name: '黑名单模组',
          enabled: true,
          loadOrder: 1,
          installStatus: 'ready',
          installError: null,
          loadedCopyStale: false,
          blacklisted: true,
          blacklistReason: '导致崩溃',
        },
      ],
    })
    const report = runLocalRulesDiagnosis(ctx)
    assert.ok(report.findings.some(f => f.ruleId === 'mod:blacklist:999888'))
    assert.ok(report.findings.some(f => f.ruleId === 'memory:oom_or_protected'))
  })

  it('按关键词主题聚焦检索，无关自由输入返回引导态而非整张体检卡', () => {
    const ctx = makeContext({
      mods: [
        {
          workshopId: '999888',
          name: '失败模组',
          enabled: true,
          loadOrder: 1,
          installStatus: 'failed',
          installError: 'timeout',
          loadedCopyStale: false,
          blacklisted: false,
        },
      ],
      overlappingPorts: [10999],
    })

    // 问 Mod：只返回 Mod 相关问题并提示其他类别数
    const modReport = runLocalRulesDiagnosis(ctx, 'mod 报错')
    assert.equal(modReport.queryIntent, 'topic_match')
    assert.equal(modReport.findings.length, 1)
    assert.equal(modReport.findings[0]?.ruleId, 'mod:download_failed')
    assert.equal(modReport.otherFindingsCount, 1)

    // 问内存：无内存问题时明确告知未检测到，同时告知存在其他待排查项
    const memReport = runLocalRulesDiagnosis(ctx, '内存够不够')
    assert.equal(memReport.queryIntent, 'topic_match')
    assert.equal(memReport.findings.length, 0)
    assert.equal(memReport.healthStatus, 'healthy')
    assert.equal(memReport.otherFindingsCount, 2)
    assert.ok(memReport.summary.includes('未在当前日志与状态中检测到'))

    // 自由闲聊/无意义输入：不硬塞体检卡
    const chatReport = runLocalRulesDiagnosis(ctx, '123')
    assert.equal(chatReport.queryIntent, 'unrecognized_chat')
    assert.equal(chatReport.findings.length, 0)
    assert.equal(chatReport.otherFindingsCount, 2)
    assert.ok(chatReport.summary.includes('暂不支持自由对话'))
  })
})
