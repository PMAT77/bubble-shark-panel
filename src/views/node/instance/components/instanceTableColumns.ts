import type { DataTableColumns, DropdownOption } from 'naive-ui'
import type { InstanceItem, InstanceRuntimeMetrics } from '@/api/modules/instance'
import type { PermissionKey } from '../../../../../shared/constants/permissions'
import { statusBadgeClass } from '@/constants/statusDictionary'
import { NButton, NDropdown, NTag, NTooltip } from 'naive-ui'
import { h } from 'vue'
import {
  canOpenInstallLog,
  computeUptimeSecondsFromStartedAt,
  formatMemoryMb,
  formatUptime,
  getInstanceListStatus,
  isInstanceInstallingStatus,
} from '../instanceDisplay'
import { canRetryInstanceInstall, resolveInstanceUpdateState } from '../instanceUpdatePresentation'
import { canUpdateInstance, getUpdateInstanceButtonTitle } from '../composables/useInstanceLifecycleActions'
import { isStartupActive } from '../startupPresentation'
import { formatDateTime } from '../utils'

export interface InstanceRowAction {
  key: string
  label: string
  disabled?: boolean
  loading?: boolean
  title?: string
  type?: 'default' | 'error'
  /** 仅桌面端操作列内联展示（不进入「更多」下拉） */
  inlineOnly?: boolean
  /** 仅收进下拉（桌面端操作列不内联展示） */
  menuOnly?: boolean
  onClick: () => void
}

const INSTANCE_ACTION_PERMISSIONS: Record<string, PermissionKey> = {
  detail: 'instance:read',
  console: 'instance.console:read',
  update: 'instance:update',
  start: 'instance:lifecycle',
  stop: 'instance:lifecycle',
  restart: 'instance:lifecycle',
  delete: 'instance:delete',
}

export interface InstanceRowActionDeps {
  hasPermission: (key: PermissionKey) => boolean
  isActionLoading: (id: string, action: 'start' | 'stop' | 'restart' | 'update' | 'delete') => boolean
  isInstanceActionRunning: (id: string) => boolean
  openDetail: (id: string) => void
  openConsole: (id: string) => void
  confirmUpdate: (row: InstanceItem) => void
  confirmStart: (row: InstanceItem) => void
  confirmDangerous: (row: InstanceItem, action: 'stop' | 'cancel_install' | 'restart' | 'delete') => void
}

export function buildInstanceRowActions(row: InstanceItem, deps: InstanceRowActionDeps): InstanceRowAction[] {
  const stopAction = row.status === 'installing' || row.status === 'pending_install' ? 'cancel_install' : 'stop'
  const stopLabel = row.installTask?.cleanupPending ? '再次停止' : stopAction === 'cancel_install' ? '取消安装' : '停止'
  const instanceActionRunning = deps.isInstanceActionRunning(row.id)
  const actions: InstanceRowAction[] = [
    {
      key: 'detail',
      label: '详情',
      inlineOnly: true,
      onClick: () => deps.openDetail(row.id),
    },
    {
      key: 'console',
      label: '控制台',
      inlineOnly: true,
      disabled: instanceActionRunning || row.status === 'pending_install' || row.status === 'installing',
      onClick: () => deps.openConsole(row.id),
    },
    {
      key: 'update',
      label: canRetryInstanceInstall(row) ? '重试安装' : '更新',
      menuOnly: true,
      loading: deps.isActionLoading(row.id, 'update'),
      disabled: instanceActionRunning || !canUpdateInstance(row),
      title: getUpdateInstanceButtonTitle(row),
      onClick: () => deps.confirmUpdate(row),
    },
    {
      key: 'start',
      label: '启动',
      menuOnly: true,
      loading: deps.isActionLoading(row.id, 'start'),
      disabled: instanceActionRunning || isStartupActive(row.startup) || row.installTask?.cleanupPending || row.installLogStatus === 'cancelled' || row.status === 'running' || row.status === 'pending_install' || row.status === 'installing',
      onClick: () => deps.confirmStart(row),
    },
    {
      key: 'stop',
      label: stopLabel,
      menuOnly: true,
      loading: deps.isActionLoading(row.id, 'stop'),
      disabled: instanceActionRunning || (!isStartupActive(row.startup) && !row.installTask?.cleanupPending && (row.status === 'stopped' || row.status === 'error')),
      onClick: () => deps.confirmDangerous(row, stopAction),
    },
    {
      key: 'restart',
      label: '重启',
      menuOnly: true,
      loading: deps.isActionLoading(row.id, 'restart'),
      disabled: instanceActionRunning || row.installTask?.cleanupPending || row.installLogStatus === 'cancelled' || row.status === 'pending_install' || row.status === 'installing',
      onClick: () => deps.confirmDangerous(row, 'restart'),
    },
    {
      key: 'delete',
      label: '删除',
      menuOnly: true,
      type: 'error',
      disabled: instanceActionRunning || row.status === 'pending_install' || row.status === 'installing',
      onClick: () => deps.confirmDangerous(row, 'delete'),
    },
  ]
  return actions.filter(action => deps.hasPermission(INSTANCE_ACTION_PERMISSIONS[action.key]!))
}

export function actionToDropdownOption(action: InstanceRowAction): DropdownOption {
  const option: DropdownOption = {
    label: action.loading ? `${action.label}…` : action.label,
    key: action.key,
    disabled: Boolean(action.disabled || action.loading),
  }
  if (action.type === 'error') {
    option.props = { class: 'text-red-600 dark:text-red-400' }
  }
  return option
}

export function installProgressHint(row: InstanceItem) {
  if (!isInstanceInstallingStatus(row.status)) {
    return row.lastError ?? ''
  }
  const percent = row.installTask?.overallPercent ?? row.installPercent
  return `${percent == null ? '正在安装' : `整体估算约 ${percent}%`}，当前阶段：${row.installTask?.phase ?? row.lastCommand ?? '准备安装环境'}`
}

export function formatCpuPercent(rate: number | null | undefined) {
  if (rate === null || typeof rate === 'undefined' || !Number.isFinite(rate)) {
    return '—'
  }
  return `${rate.toFixed(1)}%`
}

function renderRuntimePlaceholder() {
  return h('span', { class: 'text-sm text-muted-foreground' }, '—')
}

function createTextActionButton(options: InstanceRowAction) {
  return h(
    NButton,
    {
      size: 'small',
      text: true,
      type: options.type,
      disabled: options.disabled,
      loading: options.loading,
      title: options.title,
      onClick: options.onClick,
    },
    { default: () => options.label },
  )
}

function renderActionDropdown(actions: InstanceRowAction[], loadingActions: InstanceRowAction[]) {
  const options = actions.map(actionToDropdownOption)
  const hasLoading = loadingActions.some(action => action.loading)
  return h(
    NDropdown,
    {
      trigger: 'click',
      options,
      onSelect: (key: string) => {
        const action = actions.find(item => item.key === key)
        if (!action || action.disabled || action.loading) {
          return
        }
        action.onClick()
      },
    },
    {
      default: () => h(
        NButton,
        {
          size: 'small',
          secondary: true,
          loading: hasLoading,
        },
        { default: () => '更多' },
      ),
    },
  )
}

function renderInstanceStateColumn(row: InstanceItem) {
  const state = getInstanceListStatus(row)
  const installing = isInstanceInstallingStatus(row.status)
  const detail = installing ? undefined : state.diagnosis ?? (row.lastError?.trim() || state.readinessDetail)
  const tag = h(
    'span',
    {
      class: `text-xs px-2 py-0.5 rounded-full ${statusBadgeClass(state.tone)}`,
      title: installProgressHint(row),
      tabindex: installing || detail ? 0 : undefined,
      role: installing ? 'progressbar' : undefined,
      'aria-label': installing ? installProgressHint(row) : undefined,
      'aria-valuemin': installing ? 0 : undefined,
      'aria-valuemax': installing ? 100 : undefined,
      'aria-valuenow': installing ? row.installTask?.overallPercent ?? row.installPercent ?? undefined : undefined,
    },
    state.label,
  )
  const badges = [detail
    ? h(NTooltip, { trigger: 'hover' }, {
        trigger: () => tag,
        default: () => h('span', { class: 'block max-w-[min(30rem,80vw)] break-words' }, detail),
      })
    : tag]
  const unexpectedExitAt = row.unexpectedExitAt?.trim()
  if (unexpectedExitAt) {
    badges.push(
      h(
        NTooltip,
        { trigger: 'hover' },
        {
          trigger: () => h('span', { class: 'text-xs px-1.5 py-0.5 rounded-full bg-red-500/15 text-red-500' }, '异常退出'),
          default: () => `上次运行异常退出（${unexpectedExitAt.replace('T', ' ').slice(0, 19)}）`,
        },
      ),
    )
  }
  return h('span', { class: 'inline-flex flex-wrap items-center gap-1' }, badges)
}

export interface CreateInstanceColumnsOptions {
  isMobileMode: boolean
  isSingleNode: boolean
  canUpdate: boolean
  uptimeNowMs: number
  getNodeName: (nodeId: string) => string
  getMetricsForInstance: (id: string) => InstanceRuntimeMetrics | null | undefined
  openDetail: (id: string) => void
  openInstallLogModal: (row: InstanceItem) => void
  actionDeps: InstanceRowActionDeps
}

export function createInstanceTableColumns(options: CreateInstanceColumnsOptions): DataTableColumns<InstanceItem> {
  function renderCpu(row: InstanceItem) {
    if (row.status !== 'running') return renderRuntimePlaceholder()
    const metrics = options.getMetricsForInstance(row.id)
    if (metrics?.cpuUsageRate === null || typeof metrics?.cpuUsageRate === 'undefined') {
      return renderRuntimePlaceholder()
    }
    return h(
      'span',
      { class: 'text-sm', title: '该实例主世界进程的 CPU 占用（100% 表示占满一个核心）' },
      formatCpuPercent(metrics.cpuUsageRate),
    )
  }

  function renderMemory(row: InstanceItem) {
    if (row.status !== 'running') return renderRuntimePlaceholder()
    const metrics = options.getMetricsForInstance(row.id)
    return h(
      'span',
      { class: 'text-sm', title: '该实例主世界进程占用的内存' },
      formatMemoryMb(metrics?.memoryMb),
    )
  }

  function renderUptime(row: InstanceItem) {
    if (row.status !== 'running') return renderRuntimePlaceholder()
    const metricsUptime = options.getMetricsForInstance(row.id)?.uptimeSeconds ?? null
    const seconds = metricsUptime !== null
      ? metricsUptime
      : computeUptimeSecondsFromStartedAt(row.runtimeStartedAt, options.uptimeNowMs)
    return h(
      'span',
      { class: 'text-sm', title: '自本次启动以来的运行时长' },
      formatUptime(seconds),
    )
  }

  function renderRowActions(row: InstanceItem) {
    const actions = buildInstanceRowActions(row, options.actionDeps)
    if (!options.isMobileMode) {
      const inlineActions = actions.filter(action => !action.menuOnly)
      const menuActions = actions.filter(action => action.menuOnly)
      const children = inlineActions.map(action => createTextActionButton(action))
      if (menuActions.length > 0) {
        children.push(renderActionDropdown(menuActions, actions))
      }
      return h('div', { class: 'flex flex-wrap gap-4' }, children)
    }
    const mobileActions = actions.filter(action => !action.inlineOnly)
    return renderActionDropdown(mobileActions, actions)
  }

  return [
    ...(options.canUpdate ? [{ type: 'selection' as const }] : []),
    {
      title: '实例名称',
      key: 'name',
      width: 200,
      render: (row) => {
        const children = [h('span', {
          class: 'cursor-pointer hover:text-primary transition-colors',
          title: '查看实例详情',
          onClick: () => options.openDetail(row.id),
        }, row.name)]
        if (resolveInstanceUpdateState(row) === 'available') {
          children.push(
            h(NTag, { type: 'warning', size: 'small', round: true }, { default: () => '需要更新' }),
          )
        }
        return h('div', { class: 'flex flex-wrap items-center gap-2' }, children)
      },
    },
    {
      title: '游戏',
      key: 'gameCode',
      width: 140,
    },
    ...options.isSingleNode
      ? []
      : [{
          title: '节点',
          key: 'nodeId',
          width: 180,
          render: (row: InstanceItem) => options.getNodeName(row.nodeId),
        }],
    {
      title: 'CPU',
      key: 'cpu',
      width: 90,
      render: renderCpu,
    },
    {
      title: '内存',
      key: 'memory',
      width: 100,
      render: renderMemory,
    },
    {
      title: '运行时长',
      key: 'uptime',
      width: 110,
      render: renderUptime,
    },
    {
      title: '状态',
      key: 'status',
      width: 110,
      render: renderInstanceStateColumn,
    },
    {
      title: '日志',
      key: 'installLog',
      width: 108,
      render: (row) => {
        const canOpen = canOpenInstallLog(row)
        return h(
          NButton,
          {
            size: 'small',
            secondary: true,
            disabled: !canOpen,
            title: canOpen ? '查看安装日志' : '暂无安装日志',
            onClick: () => options.openInstallLogModal(row),
          },
          { default: () => '查看日志' },
        )
      },
    },
    {
      title: '更新时间',
      key: 'updatedAt',
      width: 180,
      render: row => formatDateTime(row.updatedAt),
    },
    {
      title: '操作',
      key: 'actions',
      width: options.isMobileMode ? 88 : 180,
      fixed: 'right',
      render: renderRowActions,
    },
  ]
}
