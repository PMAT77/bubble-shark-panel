import type { ModIdentityResolveResult } from '@/api/modules/mod'

export interface EnrichSubscribedModIdentityInput {
  instanceId: string
  workshopId: string
  /** 页面/实例是否仍是发起订阅时的状态 */
  isCurrent: () => boolean
  reload: () => Promise<void>
  resolve: (instanceId: string, workshopIds: string[]) => Promise<{ data: ModIdentityResolveResult }>
}

/**
 * 订阅请求返回后补工坊名称与封面：后台触发，失败静默。
 *
 * 只有服务端确实补写了当前 Mod、且页面仍指向同一实例时才刷新列表；
 * 返回是否发生了刷新。
 */
export async function enrichSubscribedModIdentity(input: EnrichSubscribedModIdentityInput): Promise<boolean> {
  try {
    if (!input.isCurrent()) {
      return false
    }
    const { data } = await input.resolve(input.instanceId, [input.workshopId])
    if (!data.resolvedIds.includes(input.workshopId)) {
      return false
    }
    if (!input.isCurrent()) {
      return false
    }
    await input.reload()
    return true
  }
  catch {
    return false
  }
}
