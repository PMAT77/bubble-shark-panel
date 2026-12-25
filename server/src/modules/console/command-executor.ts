export const BSP_CMD_LOG_PREFIX = 'BSPCMD:'
export const BSP_USER_ERROR_PREFIX = 'BSP_USER:'

const BYPASS_WRAPPER_PATTERNS: readonly RegExp[] = [
  /\b(c_shutdown|c_reset|c_regenerateworld|c_regenerateshard|c_rollback|Shutdown)\s*\(/i,
  /\bTheNet\s*:\s*SendWorld(Rollback|Reset)RequestToServer\b/i,
]

const MAX_RECEIPT_OUTPUT_LENGTH = 1500

export function isInternalConsoleProtocolLine(text: string): boolean {
  return text.includes(BSP_CMD_LOG_PREFIX)
}

export function shouldBypassCommandWrapper(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed) {
    return false
  }
  return BYPASS_WRAPPER_PATTERNS.some(pattern => pattern.test(trimmed))
}

/**
 * 将任意用户输入转义为单行 Lua 双引号字符串字面量，防止 DST stdin 按行切分破坏脚本。
 */
export function escapeLuaDoubleQuotedString(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\0/g, '\\0')
    .replace(/[\u2028\u2029]/g, '\\n')
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function decodeReceiptPayload(encoded: string): string {
  return encoded.replace(/\\(\\|n)/g, (_, ch: string) => (ch === 'n' ? '\n' : '\\'))
}

/**
 * 生成严格单行的 Lua 5.1 安全捕获包装脚本（DST 使用 Lua 5.1，须用 loadstring 而非 load）。
 */
export function buildWrappedLuaCommand(command: string, token: string): string {
  const escapedCommand = escapeLuaDoubleQuotedString(command)
  const escapedToken = escapeLuaDoubleQuotedString(token)
  return (
    `do local __c="${escapedCommand}";local __t="${escapedToken}";local __p=print;local __o={};local __l=0;`
    + `local __enc=function(s) s=tostring(s or "") s=string.gsub(s,"\\\\","\\\\\\\\") `
    + `s=string.gsub(s,"\\r\\n","\\\\n") s=string.gsub(s,"[\\r\\n]","\\\\n") `
    + `if #s>${MAX_RECEIPT_OUTPUT_LENGTH} then s=string.sub(s,1,${MAX_RECEIPT_OUTPUT_LENGTH}).."..." end return s end;`
    + `print=function(...) __p(...) if #__o<20 and __l<${MAX_RECEIPT_OUTPUT_LENGTH} then `
    + `local __a={} local __n=select("#",...) for __i=1,__n do __a[__i]=tostring(select(__i,...)) end `
    + `local __s=table.concat(__a,"\\t") __l=__l+#__s __o[#__o+1]=__s end end;`
    + `local __f,__e=loadstring("return "..__c);if not __f then __f,__e=loadstring(__c) end;`
    + `if not __f then print=__p;__p("${BSP_CMD_LOG_PREFIX}"..__t..":ERR:"..__enc(__e)) `
    + `else local __r={pcall(__f)};print=__p;`
    + `if not __r[1] then __p("${BSP_CMD_LOG_PREFIX}"..__t..":ERR:"..__enc(__r[2])) `
    + `else local __m=table.maxn(__r);`
    + `if #__o>0 then __p("${BSP_CMD_LOG_PREFIX}"..__t..":OK:"..__enc(table.concat(__o,"\\n"))) `
    + `elseif __m>=2 then local __a={} for __i=2,__m do __a[#__a+1]=tostring(__r[__i]) end `
    + `__p("${BSP_CMD_LOG_PREFIX}"..__t..":OK:"..__enc(table.concat(__a,"\\t"))) `
    + `else __p("${BSP_CMD_LOG_PREFIX}"..__t..":OK:") end end end end`
  )
}

export interface ParsedCommandReceipt {
  status: 'ok' | 'error'
  payload: string
}

export function parseCommandReceiptLine(text: string, token: string): ParsedCommandReceipt | null {
  if (!token || !text.includes(BSP_CMD_LOG_PREFIX)) {
    return null
  }
  const pattern = new RegExp(`${escapeRegExp(`${BSP_CMD_LOG_PREFIX}${token}:`)}(OK|ERR):(.*)$`)
  const match = pattern.exec(text)
  if (!match) {
    return null
  }
  return {
    status: match[1] === 'OK' ? 'ok' : 'error',
    payload: decodeReceiptPayload(match[2] ?? ''),
  }
}

export function translateDstLuaError(rawError: string): string {
  const cleaned = rawError.trim()
  if (!cleaned) {
    return '执行出错，未返回具体原因'
  }
  const userIdx = cleaned.indexOf(BSP_USER_ERROR_PREFIX)
  if (userIdx >= 0) {
    const userMessage = cleaned.slice(userIdx + BSP_USER_ERROR_PREFIX.length).trim()
    return userMessage || '执行未成功'
  }
  if (/attempt to index global 'ThePlayer'\s*\(a nil value\)/i.test(cleaned)) {
    return '专用服务器无法直接使用 ThePlayer（没有当前操作角色），请指定具体在线玩家或使用指令大全里的专用服指令'
  }
  const callNilMatch = cleaned.match(/attempt to call global '([^']+)'\s*\(a nil value\)/i)
  if (callNilMatch?.[1]) {
    return `指令或函数 "${callNilMatch[1]}" 不存在，请检查拼写或确认对应 Mod 已启用`
  }
  if (/attempt to (?:index|call) .*\(a nil value\)/i.test(cleaned)) {
    return '目标对象不存在或未在当前世界加载（例如玩家已离线或位于另一个世界）'
  }
  if (/syntax error|unexpected symbol|unfinished string|expected near|'<eof>' expected/i.test(cleaned)) {
    return 'Lua 语法有误，请检查括号、引号或逗号是否成对'
  }
  if (/bad argument/i.test(cleaned)) {
    return '参数类型或格式不正确，请核对传入参数'
  }
  return `执行出错：${cleaned.slice(0, 200)}`
}

export function formatCommandSuccessMessage(output: string): string {
  const trimmed = output.trim()
  if (!trimmed) {
    return '指令已执行'
  }
  return trimmed
}
