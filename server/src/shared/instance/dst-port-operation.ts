// ponytail: 进程内按节点串行提交；多进程调度启用后需改为跨进程锁。
const pending = new Map<string, Promise<unknown>>()
export async function withDstPortOperation<T>(nodeId: string, action: () => Promise<T>): Promise<T> {
  const operation = (pending.get(nodeId) ?? Promise.resolve()).catch(() => {}).then(action)
  pending.set(nodeId, operation)
  try { return await operation }
  finally { if (pending.get(nodeId) === operation) pending.delete(nodeId) }
}
