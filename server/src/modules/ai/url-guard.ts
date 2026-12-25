import type { DnsLookupEntry, DnsLookupFn } from '../../shared/security/url-guard'
import {
  assertSafeTargetUrl,
  isCloudMetadataIp,
  isLocalOrPrivateIp,
  resolveOutboundProxyUrl,
  safeHttpRequest,
  type SafeHttpRequestInit,
  type SafeHttpResponse,
} from '../../shared/security/url-guard'

export type { DnsLookupEntry, DnsLookupFn }
export { isCloudMetadataIp, isLocalOrPrivateIp }

export class AiUrlGuardError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AiUrlGuardError'
  }
}

function makeAiError(message: string): Error {
  return new AiUrlGuardError(message)
}

export async function assertSafeAiTargetUrl(
  rawUrl: string,
  options: { allowLocalAddress: boolean; dnsLookup?: DnsLookupFn },
): Promise<URL> {
  return assertSafeTargetUrl(rawUrl, {
    ...options,
    localAddressMessage: '默认禁止访问本地或内网地址；若接入 Ollama/vLLM，请开启「允许本地/内网地址」',
    dnsLocalAddressMessage: rawHost => `域名 ${rawHost} 解析到了内网或回环地址，已拦截；若确为本地服务请开启「允许本地/内网地址」`,
    createError: makeAiError,
  })
}

export function resolveAiProxyUrl(
  targetHostname: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  return resolveOutboundProxyUrl(targetHostname, env)
}

export type AiHttpResponse = SafeHttpResponse

export interface AiHttpRequestInit extends Omit<SafeHttpRequestInit, 'method' | 'createError' | 'localAddressMessage' | 'dnsLocalAddressMessage'> {
  method: 'GET' | 'POST'
}

/** 统一安全的 AI 出站请求入口（复用 shared/security/url-guard） */
export async function aiHttpRequest(rawUrl: string, init: AiHttpRequestInit): Promise<AiHttpResponse> {
  return safeHttpRequest(rawUrl, {
    ...init,
    localAddressMessage: '默认禁止访问本地或内网地址；若接入 Ollama/vLLM，请开启「允许本地/内网地址」',
    dnsLocalAddressMessage: rawHost => `域名 ${rawHost} 解析到了内网或回环地址，已拦截；若确为本地服务请开启「允许本地/内网地址」`,
    createError: makeAiError,
  })
}
