import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { InstanceStartupSnapshot } from '@/api/modules/instance'
import {
  UNVERIFIED_STARTUP_FAILURE_MESSAGE,
  createStartupNoticeTracker,
  getCurrentStartupFailure,
  getStartupFailureView,
  isInstanceWorldReady,
  isPrimaryWorldReady,
  shouldPollStartup,
  startupDiagnosisMessage,
  startupFailureTitle,
  startupPhaseLabel,
} from './startupPresentation'
import {
  dismissStartupFailure,
  getStartupFailureSignature,
  isStartupFailureDismissed,
} from './startupFailureDismissal'

function snapshot(overrides: Partial<InstanceStartupSnapshot> = {}): InstanceStartupSnapshot {
  return {
    taskId: 'task-1', status: 'running', phase: 'caves_loading',
    startedAt: '2026-10-10T10:00:00.000Z', phaseStartedAt: '2026-10-10T10:01:00.000Z',
    updatedAt: '2026-10-10T10:02:00.000Z', phaseDeadlineAt: null,
    elapsedSeconds: 120, remainingSeconds: 240,
    master: { state: 'ready', memoryPeakMb: 2000 }, caves: { state: 'loading', memoryPeakMb: 1300 }, diagnosis: null,
    ...overrides,
  }
}

describe('完整启动展示', () => {
  it('用实际失败世界名称区分第二地上和旧洞穴', () => {
    const failed = snapshot({ status: 'failed', phase: 'failed', activeWorldId: 'forest-two', worlds: {
      master: { displayName: '主世界', role: 'master', kind: 'surface', enabled: true, state: 'ready', memoryPeakMb: null },
      'forest-two': { displayName: '地上2', role: 'secondary', kind: 'surface', enabled: true, state: 'failed', memoryPeakMb: null },
    } })
    assert.equal(startupFailureTitle(failed), '地上2启动失败，主世界继续运行')
    assert.equal(startupFailureTitle({ ...failed, worlds: undefined }), '洞穴启动失败，主世界继续运行')
  })
  it('多世界按实际加载目标展示，不能因旧的两个世界就绪而显示全部成功', () => {
    const current = snapshot({ phase: 'world_loading', activeWorldId: 'world-forest', primaryWorldId: 'master', worlds: {
      master: { displayName: '主世界', role: 'master', kind: 'surface', enabled: true, state: 'ready', memoryPeakMb: null },
      caves: { displayName: '洞穴', role: 'secondary', kind: 'caves', enabled: true, state: 'ready', memoryPeakMb: null },
      'world-forest': { displayName: '第二地上', role: 'secondary', kind: 'surface', enabled: true, state: 'loading', memoryPeakMb: null },
    } })
    const instance = { status: 'running' as const, runtimeReadyAt: current.startedAt, startup: current }
    assert.equal(startupPhaseLabel(current), '第二地上加载中')
    assert.equal(isInstanceWorldReady(instance), false)
    assert.equal(isPrimaryWorldReady(instance), true)
    current.phase = 'connecting'
    assert.equal(startupPhaseLabel(current), '验证第二地上连接')
    current.status = 'success'; current.phase = 'ready'; current.worlds!['world-forest']!.state = 'ready'
    assert.equal(startupPhaseLabel(current), '全部世界已就绪')
    assert.equal(isInstanceWorldReady(instance), true)
    assert.equal(isPrimaryWorldReady(instance), true)
  })
  it('洞穴失败继续查询主世界，并明确显示局部失败；单独主世界不显示全部就绪', () => {
    const partial = snapshot({ status: 'failed', phase: 'failed', caves: { state: 'failed', memoryPeakMb: 1536 }, diagnosis: { code: 'shard_connect_timeout', message: '洞穴未连接主世界' } })
    assert.equal(startupPhaseLabel(partial), '主世界运行中 · 洞穴启动失败')
    assert.equal(isInstanceWorldReady({ status: 'running', runtimeReadyAt: partial.startedAt, startup: partial }), true)
    const partialView = getCurrentStartupFailure({ status: 'running', lastError: '洞穴启动失败', lastErrorPhase: 'runtime', startup: partial })
    assert.equal(partialView?.scope, 'partial_world')
    assert.equal(partialView?.tone, 'warning')
    assert.equal(partialView?.badge, '洞穴异常')
    assert.equal(partialView?.message, '洞穴未连接主世界')
    const managedPartial = snapshot({
      status: 'failed',
      phase: 'failed',
      activeWorldId: 'forest-two',
      worlds: {
        master: { displayName: '主世界', role: 'master', kind: 'surface', enabled: true, state: 'ready', memoryPeakMb: null },
        'forest-two': { displayName: '地上2', role: 'secondary', kind: 'surface', enabled: true, state: 'failed', memoryPeakMb: null },
      },
      diagnosis: { code: 'shard_connect_timeout', message: '地上2未连接主世界' },
    })
    assert.equal(isPrimaryWorldReady({ status: 'running', runtimeReadyAt: managedPartial.startedAt, startup: managedPartial }), true)
    const managedView = getCurrentStartupFailure({ status: 'running', lastError: '地上2启动失败', lastErrorPhase: 'runtime', startup: managedPartial })
    assert.equal(managedView?.scope, 'partial_world')
    assert.equal(managedView?.badge, '部分世界异常')
    assert.equal(managedView?.tone, 'warning')
    assert.equal(startupPhaseLabel(snapshot({ target: 'master', status: 'success', phase: 'ready', caves: { state: 'stopped', memoryPeakMb: null } })), '主世界已就绪')
  })
  it('主世界ready不能遮盖洞穴加载或互联等待', () => {
    const instance = { status: 'running' as const, runtimeReadyAt: '2026-10-10T10:01:00Z', startup: snapshot() }
    assert.equal(isInstanceWorldReady(instance), true)
    assert.equal(shouldPollStartup(instance), true)
    assert.equal(startupPhaseLabel(instance.startup), '洞穴加载中')
    assert.equal(startupPhaseLabel(snapshot({ phase: 'connecting' })), '验证分片连接')
    assert.equal(isInstanceWorldReady({ ...instance, startup: snapshot({ status: 'success', phase: 'ready' }) }), true)
    assert.equal(shouldPollStartup({ ...instance, startup: snapshot({ status: 'success', phase: 'ready' }) }), false)
  })
  it('停止实例不会因历史成功记录而显示就绪或继续轮询', () => {
    const instance = { status: 'stopped' as const, runtimeReadyAt: null, startup: snapshot({ status: 'success', phase: 'ready' }) }
    assert.equal(isInstanceWorldReady(instance), false)
    assert.equal(shouldPollStartup(instance), false)
  })
})

describe('启动失败分类', () => {
  const failed = (diagnosis: InstanceStartupSnapshot['diagnosis']) => ({
    status: 'error' as const, lastError: '旧错误原文', lastErrorPhase: 'runtime' as const,
    startup: snapshot({ status: 'failed', phase: 'failed', master: { state: 'failed' }, caves: { state: 'stopped' }, diagnosis }),
  })

  it('只有带证据版本的明确令牌错误才展示令牌问题', () => {
    const legacy = failed({ code: 'DST_CLUSTER_TOKEN_INVALID', message: '旧版：Klei 集群令牌缺失或无效' })
    assert.equal(startupDiagnosisMessage(legacy.startup.diagnosis!), UNVERIFIED_STARTUP_FAILURE_MESSAGE)
    assert.equal(getStartupFailureView(legacy)?.kind, 'unclassified')
    assert.equal(getStartupFailureView(legacy)?.title, '上次启动失败，原因待核实')
    assert.equal(getCurrentStartupFailure(legacy)?.kind, 'unclassified')
    assert.doesNotMatch(getStartupFailureView(legacy)!.message, /令牌|token/i)

    const versionOne = failed({ code: 'DST_CLUSTER_TOKEN_INVALID', message: '旧版：Klei 集群令牌缺失或无效', evidenceVersion: 1 })
    assert.equal(getStartupFailureView(versionOne)?.kind, 'unclassified')
    assert.equal(getStartupFailureView(versionOne)?.message, UNVERIFIED_STARTUP_FAILURE_MESSAGE)

    const verified = failed({ code: 'DST_CLUSTER_TOKEN_INVALID', message: 'Klei 登录请求被拒绝，请检查集群令牌', evidenceVersion: 2 })
    assert.equal(getStartupFailureView(verified)?.kind, 'token_invalid')
    assert.equal(getStartupFailureView(verified)?.badge, '令牌失效')
    assert.equal(getStartupFailureView(verified)?.message, 'Klei 登录请求被拒绝，请检查集群令牌')
  })

  it('网络、拥有权和无法归因的登录失败使用各自的文案', () => {
    const network = failed({ code: 'KLEI_LOGIN_NETWORK_FAILURE', message: '连接 Klei 登录服务器失败：无法解析主机', evidenceVersion: 2 })
    assert.deepEqual(
      { kind: getStartupFailureView(network)?.kind, badge: getStartupFailureView(network)?.badge, title: getStartupFailureView(network)?.title },
      { kind: 'login_network', badge: '登录网络异常', title: 'Klei 登录网络异常' },
    )
    assert.match(getStartupFailureView(network)!.message, /连接 Klei 登录服务器失败/)
    assert.equal(getStartupFailureView(failed({ code: 'KLEI_ACCOUNT_NOT_OWNED', message: 'Klei 账号没有游戏拥有权', evidenceVersion: 2 }))?.kind, 'account_not_owned')
    assert.equal(getStartupFailureView(failed({ code: 'KLEI_LOGIN_FAILED', message: 'Klei 登录失败，请查看日志', evidenceVersion: 2 }))?.kind, 'login_failed')
  })

  it('非登录分类保持原文，只有旧文本和安装错误不会冒充启动诊断', () => {
    const lua = failed({ code: 'lua_error', message: 'Lua 脚本错误：worldgen.lua:12' })
    assert.equal(getStartupFailureView(lua)?.kind, 'startup_failed')
    assert.equal(getStartupFailureView(lua)?.message, 'Lua 脚本错误：worldgen.lua:12')
    assert.equal(getStartupFailureView({ status: 'error', lastError: 'E_INVALID_TOKEN 旧文本', lastErrorPhase: 'runtime', startup: null })?.kind, 'unclassified')
    assert.equal(getStartupFailureView({ status: 'error', lastError: '下载失败', lastErrorPhase: 'install', startup: null }), null)
    assert.equal(getCurrentStartupFailure({ ...failed(null), status: 'stopped' }), null)
  })
})

describe('启动失败提示关闭', () => {
  const failed = (taskId: string, id = 'inst-1') => ({
    id, status: 'error' as const, lastError: '旧错误原文', lastErrorPhase: 'runtime' as const,
    startup: snapshot({
      taskId, status: 'failed', phase: 'failed', master: { state: 'failed' }, caves: { state: 'stopped' },
      diagnosis: { code: 'DST_CLUSTER_TOKEN_INVALID', message: '旧版：Klei 集群令牌缺失或无效' },
    }),
  })

  it('只关闭当前这次启动失败，新任务或其它实例仍会重新提示', () => {
    const values = new Map<string, string>()
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
    }
    const legacy = failed('task-legacy')
    const signature = getStartupFailureSignature(legacy)
    assert.ok(signature)
    assert.equal(isStartupFailureDismissed(legacy, storage), false)

    dismissStartupFailure(legacy, storage)
    assert.equal(isStartupFailureDismissed(legacy, storage), true)
    assert.notEqual(getStartupFailureSignature(failed('task-new')), signature)
    assert.equal(isStartupFailureDismissed(failed('task-new'), storage), false)
    assert.equal(isStartupFailureDismissed(failed('task-legacy', 'inst-2'), storage), false)
  })

  it('存储不可用时不影响关闭当前页面的提示', () => {
    const storage = {
      getItem: () => { throw new Error('storage denied') },
      setItem: () => { throw new Error('storage denied') },
    }
    const instance = failed('task-legacy')
    assert.equal(isStartupFailureDismissed(instance, storage), false)
    assert.doesNotThrow(() => dismissStartupFailure(instance, storage))
    assert.equal(isStartupFailureDismissed(instance, null), false)
    assert.doesNotThrow(() => dismissStartupFailure(instance, null))
  })
})

describe('启动终态通知', () => {
  it('swap notices remain deduplicated after page reload, with a fallback when storage is unavailable', (t) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
    const values = new Map<string, string>()
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    } })
    t.after(() => {
      if (original) Object.defineProperty(globalThis, 'sessionStorage', original)
      else Reflect.deleteProperty(globalThis, 'sessionStorage')
    })
    const swapAdvice = { state: 'low' as const, message: '追加 2 GiB swap', command: 'sudo bsp setup-swap' }
    const active = snapshot({ swapAdvice })
    assert.deepEqual(createStartupNoticeTracker().consumeSwap('instance', active), swapAdvice)
    assert.equal(createStartupNoticeTracker().consumeSwap('instance', active), null)
    assert.deepEqual(createStartupNoticeTracker().consumeSwap('instance', snapshot({ taskId: 'task-2', swapAdvice })), swapAdvice)
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get: () => { throw new Error('storage denied') } })
    const tracker = createStartupNoticeTracker()
    assert.deepEqual(tracker.consumeSwap('instance', active), swapAdvice)
    assert.equal(tracker.consumeSwap('instance', active), null)
  })
  it('swap notices ignore history, cancelled tasks, unknown and adequate readings', () => {
    const tracker = createStartupNoticeTracker()
    const swapAdvice = { state: 'low' as const, message: '追加 2 GiB swap', command: 'sudo bsp setup-swap' }
    assert.equal(tracker.consumeSwap('instance', snapshot({ status: 'failed', swapAdvice })), null)
    assert.equal(tracker.consumeSwap('instance', snapshot({ status: 'cancelled', swapAdvice })), null)
    assert.equal(tracker.consumeSwap('instance', snapshot({ swapAdvice: { ...swapAdvice, state: 'unknown' } })), null)
    assert.equal(tracker.consumeSwap('instance', snapshot({ swapAdvice: { ...swapAdvice, state: 'ready' } })), null)
    assert.deepEqual(tracker.consumeSwap('instance', snapshot({ swapAdvice })), swapAdvice)
    assert.equal(tracker.consumeSwap('instance', snapshot({ swapAdvice })), null)
    assert.equal(tracker.consumeSwap('instance', snapshot({ status: 'failed', swapAdvice })), null)
  })
  it('fast failures of accepted tasks notify once, and new starts can notify again', () => {
    const tracker = createStartupNoticeTracker()
    const swapAdvice = { state: 'none' as const, message: '创建 2 GiB swap', command: 'sudo bsp setup-swap' }
    tracker.accept('instance', 0, 'task-2')
    assert.equal(tracker.consumeSwap('instance', snapshot({ swapAdvice })), null)
    const failed = snapshot({ taskId: 'task-2', status: 'failed', swapAdvice })
    assert.deepEqual(tracker.consumeSwap('instance', failed), swapAdvice)
    assert.equal(tracker.consume('instance', failed), 'failed')
    assert.equal(tracker.consumeSwap('instance', failed), null)
    assert.deepEqual(tracker.consumeSwap('instance', snapshot({ taskId: 'task-3', swapAdvice })), swapAdvice)
  })
  it('按受理taskId匹配，不受客户端与服务器时钟偏差影响', () => {
    const tracker = createStartupNoticeTracker()
    tracker.accept('instance', Date.parse('2026-10-10T11:00:00Z'), 'task-2')
    assert.equal(tracker.consume('instance', snapshot({ status: 'success' })), null)
    assert.equal(tracker.pending('instance'), true)
    assert.equal(tracker.consume('instance', snapshot({ taskId: 'task-2', status: 'success', phase: 'ready' })), 'success')
  })
  it('请求受理后忽略旧任务，完整成功只通知一次', () => {
    const tracker = createStartupNoticeTracker()
    tracker.accept('instance', Date.parse('2026-10-10T09:59:59Z'))
    assert.equal(tracker.consume('instance', snapshot({ startedAt: '2026-10-10T09:50:00Z', status: 'success' })), null)
    assert.equal(tracker.consume('instance', snapshot()), null)
    assert.equal(tracker.consume('instance', snapshot({ status: 'success', phase: 'ready' })), 'success')
    assert.equal(tracker.consume('instance', snapshot({ status: 'success', phase: 'ready' })), null)
  })
  it('重新启动后旧响应不产生新任务的成功提示', () => {
    const tracker = createStartupNoticeTracker()
    tracker.accept('instance', Date.parse('2026-10-10T09:59:59Z'))
    tracker.consume('instance', snapshot())
    tracker.accept('instance', Date.parse('2026-10-10T10:05:00Z'))
    assert.equal(tracker.consume('instance', snapshot({ status: 'success' })), null)
    assert.equal(tracker.consume('instance', snapshot({ taskId: 'task-2', startedAt: '2026-10-10T10:05:01Z', status: 'success' })), 'success')
  })
  it('取消、打开历史页面、被其他任务替换不会虚报启动成功', () => {
    const tracker = createStartupNoticeTracker()
    assert.equal(tracker.consume('instance', snapshot({ status: 'success' })), null)
    tracker.accept('instance', 0)
    tracker.consume('instance', snapshot())
    assert.equal(tracker.consume('instance', snapshot({ taskId: 'other-task', status: 'success' })), null)
    assert.equal(tracker.pending('instance'), false)
    tracker.accept('instance', 0)
    assert.equal(tracker.consume('instance', snapshot({ status: 'cancelled' })), null)
    assert.equal(tracker.pending('instance'), false)
  })
})
