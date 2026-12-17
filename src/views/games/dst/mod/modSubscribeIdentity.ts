import type { ModIdentityResolveResult } from '@/api/modules/mod'

export interface EnrichSubscribedModIdentityInput {
  instanceId: string
  workshopId: string
  /** 页面/实例是否仍是发起订阅时的状态 */
  isCurrent: () => boolean
  reload: () => Promise<void>
  resolve: (instanceId: string, workshopIds: string[]) => Promise<{ data: ModIdentityResolveResult }>
}

export interface EnrichSubscribedModIdentitiesInput extends Omit<EnrichSubscribedModIdentityInput, 'workshopId'> {
  workshopIds: string[]
}

const IDENTITY_BATCH_SIZE = 512

/**
 * 批量补齐本地导入项的工坊名称与封面：后台触发，失败静默。
 *
 * 只提交一次补全请求（超过接口上限时分批），任一批确实补写后才刷新一次列表。
 */
export async function enrichSubscribedModIdentities(input: EnrichSubscribedModIdentitiesInput): Promise<boolean> {
  try {
    const ids = [...new Set(input.workshopIds.map(id => id.trim()).filter(Boolean))]
    if (!ids.length || !input.isCurrent()) {
      return false
    }
    let resolved = false
    for (let index = 0; index < ids.length; index += IDENTITY_BATCH_SIZE) {
      if (!input.isCurrent()) {
        return false
      }
      const { data } = await input.resolve(input.instanceId, ids.slice(index, index + IDENTITY_BATCH_SIZE))
      if (!input.isCurrent()) {
        return false
      }
      resolved ||= data.resolvedIds.length > 0
    }
    if (!resolved) {
      return false
    }
    await input.reload()
    return true
  }
  catch {
    return false
  }
}

/**
 * 订阅请求返回后补工坊名称与封面：后台触发，失败静默。
 *
 * 只有服务端确实补写了当前 Mod、且页面仍指向同一实例时才刷新列表；
 * 返回是否发生了刷新。
 */
export function enrichSubscribedModIdentity(input: EnrichSubscribedModIdentityInput): Promise<boolean> {
  return enrichSubscribedModIdentities({ ...input, workshopIds: [input.workshopId] })
}
