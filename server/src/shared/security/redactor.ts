export interface RedactionStats {
  secrets: number
  playerIds: number
  paths: number
  ips: number
}

const ANSI_ESCAPE_RE = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001B\\))/g
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g

const CLUSTER_TOKEN_LINE_RE = /^(\s*(?:cluster_token|cluster_password|server_password|password)\s*=\s*).+$/gim
const PDS_TOKEN_RE = /\bpds-[A-Za-z0-9^_-]{8,}\b/gi
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi
const SK_KEY_RE = /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/g
const AI_KEY_RE = /\bAIza[A-Za-z0-9_-]{20,}\b/g
const BSP_PAT_RE = /\bbsp_pat_[A-Za-z0-9_-]{12,}\b/g
const QUOTED_KV_SECRET_RE = /\b(token|password|passwd|secret|api[_-]?key|webServer\.password|auth\.token)\s*([=:])\s*(['"])([^'"\r\n]+)\3/gi
const KV_SECRET_RE = /\b(token|password|passwd|secret|api[_-]?key)\s*([=:])\s*([^\s&'",;]+)/gi
const NETWORK_SECRET_CLI_RE = /(--network-secret(?:=|\s+))([^\s'"`]+)/gi
const NETWORK_SECRET_TOML_RE = /(\bnetwork_secret\s*=\s*['"]?)([^'"\r\n]+)(['"]?)/gi
const AUTH_TOKEN_TOML_RE = /(\bauth\.token\s*=\s*['"]?)([^'"\r\n]+)(['"]?)/gi
const WEBSERVER_PASS_TOML_RE = /(\bwebServer\.password\s*=\s*['"]?)([^'"\r\n]+)(['"]?)/gi
const BSP_INVITE_CODE_RE = /\bBSP1-[A-Za-z0-9_-]{12,}(?:-[0-9A-Fa-f]{2})?\b/g
const EASYTIER_URI_RE = /\beasytier:\/\/[^\s'"`]+/gi
const URL_CREDENTIAL_RE = /(\/\/)[^/\s:@]+:[^/\s@]+@/g

const PLAYER_KU_ID_RE = /\bKU_[A-Za-z0-9_-]{6,}\b/g
const UNIX_ABS_PATH_RE = /\/(?:var\/lib|opt|home|root|mnt|srv)\/[^\s'"`)\]>:;,]{3,}/g
const WIN_ABS_PATH_RE = /\b[A-Za-z]:\\(?:Users|BubbleSharkData|Program Files|games|Steam|DST)[^\s'"`)\]>:;,]{2,}/gi
const IPV4_RE = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g

export interface RedactOptions {
  installPath?: string | null
  redactPlayerIds?: boolean
  redactPaths?: boolean
  redactPublicIps?: boolean
}

export interface RedactResult {
  text: string
  stats: RedactionStats
}

function isPublicIpv4(a: number, b: number): boolean {
  if (a > 255 || b > 255) return false
  if (a === 10 || a === 127 || a === 0) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  return true
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 公共敏感文本脱敏器（AI 诊断、MCP 输出、插件日志与导出共用） */
export function redactSensitiveText(input: string, options: RedactOptions = {}): RedactResult {
  const stats: RedactionStats = {
    secrets: 0,
    playerIds: 0,
    paths: 0,
    ips: 0,
  }
  if (!input) {
    return { text: '', stats }
  }

  let text = input
    .replace(ANSI_ESCAPE_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')

  // ── 强制凭据脱敏（不可关闭）────────────────────────────────────────────
  text = text.replace(CLUSTER_TOKEN_LINE_RE, (_, prefix: string) => {
    stats.secrets += 1
    return `${prefix}[凭据已隐藏]`
  })
  text = text.replace(PDS_TOKEN_RE, () => {
    stats.secrets += 1
    return '[集群令牌已隐藏]'
  })
  text = text.replace(BEARER_RE, (_, prefix: string) => {
    stats.secrets += 1
    return `${prefix}[凭据已隐藏]`
  })
  text = text.replace(SK_KEY_RE, () => {
    stats.secrets += 1
    return '[密钥已隐藏]'
  })
  text = text.replace(AI_KEY_RE, () => {
    stats.secrets += 1
    return '[密钥已隐藏]'
  })
  text = text.replace(BSP_PAT_RE, () => {
    stats.secrets += 1
    return '[令牌已隐藏]'
  })
  text = text.replace(NETWORK_SECRET_CLI_RE, (_, prefix: string) => {
    stats.secrets += 1
    return `${prefix}[凭据已隐藏]`
  })
  text = text.replace(NETWORK_SECRET_TOML_RE, (full, prefix: string, val: string, suffix: string) => {
    if (val === '[凭据已隐藏]') return full
    stats.secrets += 1
    return `${prefix}[凭据已隐藏]${suffix}`
  })
  text = text.replace(AUTH_TOKEN_TOML_RE, (full, prefix: string, val: string, suffix: string) => {
    if (val === '[凭据已隐藏]') return full
    stats.secrets += 1
    return `${prefix}[凭据已隐藏]${suffix}`
  })
  text = text.replace(WEBSERVER_PASS_TOML_RE, (full, prefix: string, val: string, suffix: string) => {
    if (val === '[凭据已隐藏]') return full
    stats.secrets += 1
    return `${prefix}[凭据已隐藏]${suffix}`
  })
  text = text.replace(BSP_INVITE_CODE_RE, () => {
    stats.secrets += 1
    return '[邀请码已隐藏]'
  })
  text = text.replace(EASYTIER_URI_RE, () => {
    stats.secrets += 1
    return '[联机地址已隐藏]'
  })
  text = text.replace(QUOTED_KV_SECRET_RE, (full, key: string, sep: string, quote: string, val: string) => {
    if (val === '[凭据已隐藏]' || val === '[已隐去]' || val === '[密钥已隐藏]' || val === '[令牌已隐藏]') return full
    stats.secrets += 1
    return `${key}${sep}${quote}[凭据已隐藏]${quote}`
  })
  text = text.replace(KV_SECRET_RE, (full, key: string, sep: string, val: string) => {
    if (val === '[凭据已隐藏]' || val === '[已隐去]' || val === '[密钥已隐藏]' || val === '[令牌已隐藏]') return full
    stats.secrets += 1
    return `${key}${sep}[凭据已隐藏]`
  })
  text = text.replace(URL_CREDENTIAL_RE, (_, prefix: string) => {
    stats.secrets += 1
    return `${prefix}[凭据已隐藏]@`
  })

  // ── 可选隐私脱敏（默认开启）────────────────────────────────────────────
  if (options.redactPlayerIds !== false) {
    text = text.replace(PLAYER_KU_ID_RE, () => {
      stats.playerIds += 1
      return '[玩家ID]'
    })
  }

  if (options.redactPaths !== false) {
    const installPath = options.installPath?.trim()
    if (installPath && installPath.length >= 4) {
      const normalized = installPath.replace(/[\\/]+$/, '')
      const forward = normalized.replace(/\\/g, '/')
      const candidates = normalized === forward ? [normalized] : [normalized, forward]
      for (const candidate of candidates) {
        const re = new RegExp(escapeRegex(candidate), 'gi')
        text = text.replace(re, () => {
          stats.paths += 1
          return '<installPath>'
        })
      }
    }
    text = text.replace(UNIX_ABS_PATH_RE, () => {
      stats.paths += 1
      return '<path>'
    })
    text = text.replace(WIN_ABS_PATH_RE, () => {
      stats.paths += 1
      return '<path>'
    })
  }

  if (options.redactPublicIps !== false) {
    text = text.replace(IPV4_RE, (full, aStr: string, bStr: string, cStr: string, dStr: string) => {
      const a = Number(aStr)
      const b = Number(bStr)
      const c = Number(cStr)
      const d = Number(dStr)
      if (c > 255 || d > 255) return full
      if (!isPublicIpv4(a, b)) return full
      stats.ips += 1
      return '[IP已隐藏]'
    })
  }

  return { text, stats }
}

export function mergeRedactionStats(target: RedactionStats, delta: RedactionStats): RedactionStats {
  target.secrets += delta.secrets
  target.playerIds += delta.playerIds
  target.paths += delta.paths
  target.ips += delta.ips
  return target
}
