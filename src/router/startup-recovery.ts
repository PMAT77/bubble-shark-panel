export const STARTUP_RECOVERY_ROUTE_NAME = 'startupRecovery'

/** 只接受应用内的绝对路径，避免把恢复页变成任意跳转入口。 */
export function resolveStartupRedirect(value: unknown) {
  if (typeof value !== 'string') return undefined
  const target = value.trim()
  if (!target.startsWith('/') || target.startsWith('//') || target.includes('\\') || target.startsWith('/startup-recovery')) {
    return undefined
  }
  return target
}

export function startupRecoveryLocation(redirect: unknown) {
  const target = resolveStartupRedirect(redirect)
  return {
    name: STARTUP_RECOVERY_ROUTE_NAME,
    query: target ? { redirect: target } : {},
  }
}
