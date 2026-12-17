import type { InstanceItem } from '@/api/modules/instance'
import { getCurrentStartupFailure } from './startupPresentation'

const DISMISSED_STARTUP_FAILURE_PREFIX = 'bsp:desktop-startup-failure-dismissed:'

type DismissibleFailureInstance = Pick<InstanceItem, 'id' | 'status' | 'lastError' | 'lastErrorPhase' | 'startup'>
type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem'>

function browserStorage(): KeyValueStorage | null {
  try {
    return globalThis.localStorage ?? null
  }
  catch {
    return null
  }
}

/** 同一次启动失败使用同一签名，新的启动任务会重新显示提示。 */
export function getStartupFailureSignature(instance: DismissibleFailureInstance): string | null {
  const failure = getCurrentStartupFailure(instance)
  if (!failure) return null
  const taskId = instance.startup?.taskId
  return taskId
    ? `${taskId}:${failure.kind}`
    : `${instance.lastErrorPhase ?? ''}:${instance.startup?.startedAt ?? ''}:${failure.kind}:${instance.lastError ?? ''}`
}

function dismissalKey(instance: Pick<InstanceItem, 'id'>) {
  return `${DISMISSED_STARTUP_FAILURE_PREFIX}${instance.id}`
}

export function isStartupFailureDismissed(
  instance: DismissibleFailureInstance,
  storage: KeyValueStorage | null = browserStorage(),
) {
  const signature = getStartupFailureSignature(instance)
  if (!signature || !storage) return false
  try {
    return storage.getItem(dismissalKey(instance)) === signature
  }
  catch {
    return false
  }
}

export function dismissStartupFailure(
  instance: DismissibleFailureInstance,
  storage: KeyValueStorage | null = browserStorage(),
) {
  const signature = getStartupFailureSignature(instance)
  if (!signature || !storage) return
  try {
    storage.setItem(dismissalKey(instance), signature)
  }
  catch { /* 存储不可用时仍由当前页面保留关闭状态。 */ }
}
