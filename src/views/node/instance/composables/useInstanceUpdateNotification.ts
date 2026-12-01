import { computed, ref, watch } from 'vue'
import type { Ref } from 'vue'
import type { NotificationApiInjection } from 'naive-ui/es/notification/src/NotificationProvider'
import type { NotificationReactive } from 'naive-ui'
import type { InstanceItem } from '@/api/modules/instance'
import { isInstanceInstallingStatus } from '../instanceDisplay'
import { resolveInstanceUpdateState } from '../instanceUpdatePresentation'

/** 用户手动关闭通知后记录签名，避免同一批更新反复弹出 */
const UPDATE_NOTIFY_DISMISSED_KEY = 'bsp-instance-update-dismissed'
/** @deprecated 旧版在弹出 toast 时即写入，会阻止通知显示，挂载时清理 */
const UPDATE_NOTIFY_STORAGE_KEY_LEGACY = 'bsp-instance-update-notified'

export function useInstanceUpdateNotification(
  instances: Ref<InstanceItem[]>,
  notification: NotificationApiInjection,
) {
  const notificationRef = ref<NotificationReactive | null>(null)
  /** 当前已展示通知对应的签名，避免轮询刷新列表时反复销毁/重建 */
  const notifySignature = ref<string | null>(null)

  const instancesWithUpdate = computed(() =>
    instances.value.filter(item => resolveInstanceUpdateState(item) === 'available'),
  )

  function buildUpdateNotifySignature(list: InstanceItem[]) {
    return list
      .filter(item => resolveInstanceUpdateState(item) === 'available')
      .map(item => `${item.id}:${item.remoteBuildId ?? ''}`)
      .sort()
      .join('|')
  }

  function dismiss() {
    notificationRef.value?.destroy()
    notificationRef.value = null
    notifySignature.value = null
  }

  function suppressForCurrentBatch() {
    const signature = buildUpdateNotifySignature(instances.value)
    if (signature) {
      localStorage.setItem(UPDATE_NOTIFY_DISMISSED_KEY, signature)
    }
    dismiss()
  }

  function clearLegacyStorage() {
    sessionStorage.removeItem(UPDATE_NOTIFY_STORAGE_KEY_LEGACY)
    localStorage.removeItem(UPDATE_NOTIFY_STORAGE_KEY_LEGACY)
  }

  function sync(pending: InstanceItem[]) {
    if (pending.length === 0) {
      dismiss()
      return
    }
    const signature = buildUpdateNotifySignature(instances.value)
    if (!signature) {
      return
    }
    if (localStorage.getItem(UPDATE_NOTIFY_DISMISSED_KEY) === signature) {
      dismiss()
      return
    }
    if (instances.value.some(item => isInstanceInstallingStatus(item.status))) {
      dismiss()
      return
    }
    if (notificationRef.value && notifySignature.value === signature) {
      return
    }
    const names = pending.map(item => item.name).join('、')
    dismiss()
    notifySignature.value = signature
    notificationRef.value = notification.warning({
      title: '游戏服务端需要更新',
      content: `${names} 的版本或游戏文件需要更新。请先停止实例，使用「更多 → 更新」更新后再启动。`,
      duration: 0,
      closable: true,
      onClose: () => {
        localStorage.setItem(UPDATE_NOTIFY_DISMISSED_KEY, signature)
        dismiss()
      },
    })
  }

  watch(instancesWithUpdate, pending => sync(pending), { deep: true, immediate: true })

  return {
    clearLegacyStorage,
    dismiss,
    suppressForCurrentBatch,
  }
}
