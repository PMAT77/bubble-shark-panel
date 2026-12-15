import type { ComputedRef, InjectionKey } from 'vue'
import type { InstanceItem } from '@/api/modules/instance'
import { getDesktopBridge } from '@/utils/desktop-bridge'

const LAST_ACTIVE_INSTANCE_STORAGE_KEY = 'bsp:desktop:lastActiveInstanceId'

export const DESKTOP_WORKBENCH_REFRESH_KEY: InjectionKey<() => Promise<void>> = Symbol('desktopWorkbenchRefresh')
export const DESKTOP_WORKBENCH_INSTANCES_KEY: InjectionKey<ComputedRef<InstanceItem[]>> = Symbol('desktopWorkbenchInstances')

export async function readLastActiveInstanceId(): Promise<string | null> {
  const bridge = getDesktopBridge()
  if (bridge) {
    try {
      const prefs = await bridge.getDesktopPreferences()
      if (prefs.lastActiveInstanceId) {
        return prefs.lastActiveInstanceId
      }
    }
    catch {
      // 主进程偏好不可用时回退本地存储
    }
  }
  try {
    return localStorage.getItem(LAST_ACTIVE_INSTANCE_STORAGE_KEY)?.trim() || null
  }
  catch {
    return null
  }
}

export async function persistLastActiveInstanceId(instanceId: string | null): Promise<void> {
  const normalized = instanceId?.trim() || null
  try {
    if (normalized) {
      localStorage.setItem(LAST_ACTIVE_INSTANCE_STORAGE_KEY, normalized)
    }
    else {
      localStorage.removeItem(LAST_ACTIVE_INSTANCE_STORAGE_KEY)
    }
  }
  catch {
    // 忽略本地存储受限
  }
  const bridge = getDesktopBridge()
  if (bridge) {
    try {
      await bridge.updateDesktopPreferences({ lastActiveInstanceId: normalized })
    }
    catch {
      // 忽略 IPC 持久化失败，不阻断切页
    }
  }
}
