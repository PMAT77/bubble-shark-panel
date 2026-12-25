export function normalizeRequestToken(tokenHeader: string | string[] | undefined): string {
  if (Array.isArray(tokenHeader)) {
    return tokenHeader[0]?.trim() ?? ''
  }
  return typeof tokenHeader === 'string' ? tokenHeader.trim() : ''
}

/** 从 Authorization 请求头解析 Bearer 令牌（大小写不敏感） */
export function extractBearerToken(authorizationHeader: string | string[] | undefined): string {
  const raw = Array.isArray(authorizationHeader)
    ? authorizationHeader[0]
    : authorizationHeader
  if (typeof raw !== 'string') {
    return ''
  }
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim())
  return match?.[1]?.trim() ?? ''
}

/** 统一解析请求头中的鉴权令牌：优先兼容历史 `Token` 头，其次支持标准 `Authorization: Bearer` */
export function resolveHeaderToken(headers: {
  token?: string | string[]
  authorization?: string | string[]
  [key: string]: unknown
}): string {
  const legacy = normalizeRequestToken(headers.token)
  if (legacy) {
    return legacy
  }
  const upperToken = normalizeRequestToken(headers.Token as string | string[] | undefined)
  if (upperToken) {
    return upperToken
  }
  return extractBearerToken(headers.authorization ?? (headers.Authorization as string | string[] | undefined))
}

