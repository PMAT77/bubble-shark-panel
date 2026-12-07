import process from 'node:process'

/**
 * 构建派生 Node 子进程环境变量。
 *
 * 在 Electron 主进程或 utilityProcess 内部，`process.execPath` 指向 Electron 可执行文件；
 * 派生子进程（如 `modinfo-reader`、`mod-download-worker`、插件宿主）必须注入
 * `ELECTRON_RUN_AS_NODE=1`，否则会弹出新的 Electron GUI 窗口。
 */
export function buildNodeChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  versions: Record<string, string | undefined> = process.versions as unknown as Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  if (versions.electron) {
    env.ELECTRON_RUN_AS_NODE = '1'
  }
  return env
}
