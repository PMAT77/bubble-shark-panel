import type { ContainerRef, ContainerRuntime } from '../../infra/container/types'

/** 只清理观察到的运行轮次；查不到状态时保留引用，不能误删同名的新进程。 */
export async function cleanupWorldRuntime(runtime: ContainerRuntime, expected: ContainerRef, cancelled: () => boolean = () => false, emergency = false): Promise<boolean> {
  if (cancelled()) return false
  const current = await runtime.findByName(expected.name)
  if (cancelled()) return false
  if (!current) return true
  if (current.id !== expected.id) return false
  const inspected = await runtime.inspect(current)
  if (cancelled() || inspected.probeFailed) return false
  if (expected.runtimeIdentity && expected.runtimeIdentity !== inspected.runtimeIdentity
    && (inspected.runtimeIdentity || inspected.running || inspected.restarting)) return false
  // Native Adapter 将服务代号绑定到引用对象；必须保留 findByName 返回的原对象。
  const ref = current
  ref.runtimeIdentity = inspected.runtimeIdentity ?? expected.runtimeIdentity
  if (emergency && runtime.emergencyRemove) {
    await runtime.emergencyRemove(ref)
    return !cancelled() && !await runtime.findByName(expected.name)
  }
  try { await runtime.stop(ref, 15) }
  catch { /* 仍尝试移除，但必须再次确认运行轮次没有改变。 */ }
  if (cancelled()) return false
  const afterStop = await runtime.findByName(expected.name)
  if (cancelled()) return false
  if (!afterStop) return true
  if (afterStop.id !== ref.id) return false
  const afterInspect = await runtime.inspect(afterStop)
  if (cancelled() || afterInspect.probeFailed || (ref.runtimeIdentity && afterInspect.runtimeIdentity !== ref.runtimeIdentity
    && (afterInspect.runtimeIdentity || afterInspect.running || afterInspect.restarting))) return false
  await runtime.remove(ref)
  if (cancelled()) return false
  return !await runtime.findByName(expected.name)
}
