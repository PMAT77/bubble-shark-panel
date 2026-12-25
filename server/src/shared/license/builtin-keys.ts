/**
 * 编译期内置公钥占位与解析入口。
 *
 * 正式发布时推荐在 GitHub Actions Variables（或本地构建环境变量）中传入：
 * - `BSP_BUILTIN_LICENSE_PUBLIC_KEY`
 * - `BSP_BUILTIN_PLUGIN_PUBLIC_KEY`
 * `scripts/build-server.mjs` 与 `scripts/build-native-release.mjs` 会通过 esbuild `define`
 * 在打包阶段把公钥内嵌进产物，客户无需手动配置任何环境变量。
 *
 * 若希望直接写进私有发版分支源码，也可填入下方 `DEFAULT_BUILTIN_*` 常量。
 * **严禁将私钥填入本文件或提交至仓库。**
 */

declare const __BSP_BUILTIN_LICENSE_PUBLIC_KEY__: string | undefined
declare const __BSP_BUILTIN_PLUGIN_PUBLIC_KEY__: string | undefined

/** 公开仓库默认留空；填入 Ed25519 SPKI 公钥（base64 或 PEM，支持逗号/换行分隔多公钥轮换） */
const DEFAULT_BUILTIN_LICENSE_PUBLIC_KEY = ''
const DEFAULT_BUILTIN_PLUGIN_PUBLIC_KEY = ''

function readDefined(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function resolveBuiltinLicensePublicKeyRaw(): string | null {
  const injected = typeof __BSP_BUILTIN_LICENSE_PUBLIC_KEY__ !== 'undefined'
    ? readDefined(__BSP_BUILTIN_LICENSE_PUBLIC_KEY__)
    : ''
  return injected || DEFAULT_BUILTIN_LICENSE_PUBLIC_KEY.trim() || null
}

export function resolveBuiltinPluginPublicKeyRaw(): string | null {
  const injected = typeof __BSP_BUILTIN_PLUGIN_PUBLIC_KEY__ !== 'undefined'
    ? readDefined(__BSP_BUILTIN_PLUGIN_PUBLIC_KEY__)
    : ''
  return injected || DEFAULT_BUILTIN_PLUGIN_PUBLIC_KEY.trim() || null
}
