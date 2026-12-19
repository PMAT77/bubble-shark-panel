/**
 * 更新检查共用一个串行队列：手动查询和定时查询不能同时读取旧状态并写回结果。
 */
export interface SerialTaskQueue {
  run<T>(task: () => Promise<T>): Promise<T>
}

export function createSerialTaskQueue(): SerialTaskQueue {
  let tail: Promise<void> = Promise.resolve()

  return {
    run<T>(task: () => Promise<T>): Promise<T> {
      const result = tail.then(task, task)
      tail = result.then(() => undefined, () => undefined)
      return result
    },
  }
}
