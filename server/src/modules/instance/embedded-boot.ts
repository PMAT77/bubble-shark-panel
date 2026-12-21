import type { FastifyInstance, FastifyRequest } from 'fastify'
import { readBrandEnv } from '../../../../shared/brand-env'
import { getServerContainerConfig } from '../../shared/config/container'
import { diagnoseDstInstallReadiness } from '../../infra/game-adapter/dst/install-readiness'
import { abortableDelay } from '../../shared/abort'
import { listGameInstances, updateGameInstanceRuntime, type DbGameInstance } from '../../shared/db'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { LOCAL_NODE_ID } from '../../shared/dst/local-dst-instance'
import { handleInstanceStart } from './instance-start-service'
import { instanceStartSource } from './start-source'
import { linkStartupWorldProjections, startupIsActive, waitForStartupTask } from './startup-state'

const DEFAULT_AUTO_START_STAGGER_MS = 15_000

let autoStartController: AbortController | null = null

export function resolveAutoStartStaggerMs(): number {
  const raw = readBrandEnv('BSP_AUTO_START_STAGGER_MS')?.trim()
  if (!raw) {
    return DEFAULT_AUTO_START_STAGGER_MS
  }
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_AUTO_START_STAGGER_MS
  }
  return Math.floor(parsed)
}

function resetStartupReportForBoot(instance: DbGameInstance) {
  const report = instance.lastStartupReport ? structuredClone(instance.lastStartupReport) : null
  if (!report) {
    return undefined
  }
  if (startupIsActive(report)) {
    report.status = 'cancelled'
    report.phase = 'cancelled'
  }
  report.phaseDeadlineAt = null
  report.updatedAt = new Date().toISOString()
  if (report.worlds) {
    for (const world of Object.values(report.worlds)) {
      if (world.enabled && !world.protectionStop && world.state !== 'failed') {
        world.state = 'stopped'
      }
      world.readyAt = null
      world.deadlineAt = null
      world.cleanupCompleted = true
      delete world.runtimeRef
    }
    linkStartupWorldProjections(report)
  }
  else {
    report.master.state = 'stopped'
    report.master.readyAt = null
    report.master.cleanupCompleted = true
    if (report.caves.state !== 'disabled') {
      report.caves.state = report.caves.protectionStop ? 'failed' : 'stopped'
      report.caves.readyAt = null
      report.caves.cleanupCompleted = true
    }
  }
  return report
}

/**
 * `embedded` / `desktop` 模式启动期一次性静默状态对齐（Reconcile）：
 * 面板退出意味着所有直管 DST 子进程均已随面板终止，因此启动时须把库里残留的
 * `running` / 启动中 / 安装中状态静默重置，绝不能误报「异常退出」通知告警。
 */
export async function reconcileEmbeddedInstancesOnBoot(
  app: FastifyInstance,
  nodeId: string = LOCAL_NODE_ID,
): Promise<number> {
  const instances = await listGameInstances({ nodeId })
  const isDesktop = getServerContainerConfig().runtimeMode === 'desktop'
  let reconciled = 0

  for (const instance of instances) {
    if (instance.status === 'installing' || instance.status === 'pending_install') {
      await updateGameInstanceRuntime(instance.id, {
        status: 'error',
        installLogStatus: 'failed',
        lastErrorPhase: 'install',
        lastError: isDesktop
          ? '桌面端重启导致安装中断，请点击「更新服务端」重新拉取。'
          : '容器重启导致安装中断，请点击「更新服务端」重新拉取。',
        installPercent: null,
        lastCommand: null,
      })
      reconciled += 1
      continue
    }

    const activeStartup = startupIsActive(instance.lastStartupReport)
    if (instance.status !== 'running' && !activeStartup && !instance.containerId) {
      continue
    }

    const resetReport = resetStartupReportForBoot(instance)
    const isMemoryProtected = instance.runtimeFailureKind === 'memory_protection'
    await updateGameInstanceRuntime(instance.id, {
      status: 'stopped',
      containerId: null,
      runtimePid: null,
      runtimeStartedAt: null,
      runtimeReadyAt: null,
      ...(isMemoryProtected
        ? {}
        : {
            lastError: null,
            runtimeWarning: null,
            runtimeFailureKind: null,
          }),
      ...(resetReport ? { lastStartupReport: resetReport } : {}),
    })
    instanceConsoleLogStore.appendSystem(
      instance.id,
      isDesktop ? '桌面端已重启，运行状态已重置' : '容器已重启，运行状态已重置',
    )
    reconciled += 1
    app.log.info({ instanceId: instance.id, runtimeMode: isDesktop ? 'desktop' : 'embedded' }, '直管模式启动期已静默重置残留运行状态')
  }

  return reconciled
}

export interface EmbeddedAutoStartDeps {
  listInstances?: () => Promise<DbGameInstance[]>
  isReadyToStart?: (installPath: string) => boolean
  startOne?: (instance: DbGameInstance) => Promise<{ ok: boolean, taskId?: string, error?: string }>
  waitForTask?: (instanceId: string, taskId: string, signal?: AbortSignal) => Promise<unknown>
  staggerMs?: number
}

export function cancelEmbeddedAutoStart(): void {
  autoStartController?.abort()
  autoStartController = null
}

/**
 * 面板监听就绪后，在后台顺序错峰拉起开启了 `autoStart` 的实例，
 * 避免多个实例同时加载 Mod 瞬间压垮低功耗 NAS CPU 与内存。
 */
export function scheduleEmbeddedAutoStart(
  app: FastifyInstance,
  deps: EmbeddedAutoStartDeps = {},
): Promise<void> {
  cancelEmbeddedAutoStart()
  const controller = new AbortController()
  autoStartController = controller
  const signal = controller.signal

  const listInstances = deps.listInstances ?? (() => listGameInstances({ nodeId: LOCAL_NODE_ID }))
  const isReadyToStart = deps.isReadyToStart ?? (installPath => diagnoseDstInstallReadiness(installPath).ready)
  const staggerMs = deps.staggerMs ?? resolveAutoStartStaggerMs()
  const waitForTask = deps.waitForTask ?? ((id, taskId, abortSignal) => waitForStartupTask(id, taskId, abortSignal))
  const startOne = deps.startOne ?? (async (instance: DbGameInstance) => {
    const syntheticRequest = {
      id: `auto-start-${instance.id}`,
      url: '/internal/embedded/auto-start',
      headers: {},
      body: { id: instance.id },
    } as unknown as FastifyRequest
    const result = await instanceStartSource.run('automatic', () =>
      handleInstanceStart(app, syntheticRequest, { skipAuth: true }),
    )
    if ('error' in result && result.error) {
      return { ok: false, error: result.error }
    }
    return {
      ok: true,
      taskId: 'data' in result ? (result.data as { taskId?: string } | undefined)?.taskId : undefined,
    }
  })

  return (async () => {
    try {
      const candidates = (await listInstances())
        .filter(instance =>
          instance.autoStart
          && instance.status === 'stopped'
          && Boolean(instance.installPath?.trim())
          && instance.runtimeFailureKind !== 'memory_protection'
          && isReadyToStart(instance.installPath!.trim()),
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))

      if (candidates.length === 0) {
        return
      }
      app.log.info({ count: candidates.length, staggerMs }, '准备按顺序错峰自动启动实例')

      for (let index = 0; index < candidates.length; index += 1) {
        if (signal.aborted) {
          break
        }
        const instance = candidates[index]!
        try {
          const outcome = await startOne(instance)
          if (!outcome.ok) {
            app.log.warn({ instanceId: instance.id, error: outcome.error }, '自动启动实例失败，继续处理后续实例')
            continue
          }
          if (outcome.taskId && index < candidates.length - 1 && staggerMs > 0) {
            await Promise.race([
              waitForTask(instance.id, outcome.taskId, signal).catch(() => {}),
              abortableDelay(staggerMs, signal).catch(() => {}),
            ])
          }
        }
        catch (error) {
          if (signal.aborted) {
            break
          }
          app.log.warn({ instanceId: instance.id, error }, '自动启动实例异常，继续处理后续实例')
        }
      }
    }
    finally {
      if (autoStartController === controller) {
        autoStartController = null
      }
    }
  })()
}
