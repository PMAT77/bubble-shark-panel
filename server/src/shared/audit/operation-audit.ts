import { readBrandEnv } from '../../../../shared/brand-env'
import { ErrorCode } from '../../../../shared/constants/error-code'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import fs from 'node:fs'
import path from 'node:path'
import { findActiveApiTokenByRawToken, findUserByToken, isApiTokenRaw } from '../db/index'
import { loadServerConfig } from '../config'
import { summarizeAuditParams } from '../http/audit-params'
import type { AuditParamSummary } from '../http/audit-params'
import { resolveHeaderToken } from '../http/token'

/**
 * 用户操作审计：谁在什么时候对面板做了什么。
 *
 * 这是本项目公开劣势清单里长期挂着的一条（README 至今写着「查不到谁在什么时候重启了世界」），
 * 也是 B 端采购的合规硬门槛。落盘用 NDJSON 而不是数据库表，与插件调用审计同一理由：
 * **审计要比被审计的对象更耐久**——面板数据库损坏或回滚时，审计文件仍在，且管理员能直接看。
 *
 * 记什么：
 * - 只记**写操作**（POST / PUT / PATCH / DELETE）：读操作量大且没有追责价值；
 * - 成功的写操作与**被拒的写操作**都记：后者是安全事件，比成功操作更值得看；
 * - 排除登录相关接口的请求体（密码在摘要阶段已被脱敏，但登录本身另有 auth_sessions 记录）。
 *
 * 不记什么：静态资源、健康检查、SSE 流式接口（它们不改变状态）。
 */

const AUDIT_DIR_NAME = 'audit'
const AUDIT_FILE_NAME = 'operations.ndjson'
/** 单文件上限：超过就丢掉最旧的一半，避免长期运行写满磁盘 */
const MAX_RECORDS = 20_000
/** 写操作的方法白名单 */
const AUDITED_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
/** 不记审计的路径前缀（健康检查、流式接口、纯查询类） */
const IGNORED_PATH_PREFIXES = ['/health', '/api/ping', '/api/meta']
/**
 * 历史上使用 POST 承载的纯只读查询与高频会话辅助接口。
 * 它们不修改业务状态（或仅签发短时 SSE 票据 / 静默续期），记入操作审计只会淹没真实写操作。
 */
const READ_ONLY_POST_PATHS = new Set([
  '/app/instance/list',
  '/app/instance/status-counts',
  '/app/instance/room-summaries',
  '/app/instance/world-summaries',
  '/app/instance/player-summaries',
  '/app/instance/options',
  '/app/instance/metrics',
  '/app/instance/offline-package/inspect',
  '/app/instance/backup/list',
  '/app/instance/migration/report',
  '/app/instance/worlds/adopt/preview',
  '/app/world-templates/parse-lua',
  '/app/instance/console/stream-ticket',
  '/app/node/list',
  '/app/notify/channel/list',
  '/app/notify/settings/get',
  '/app/schedule/list',
  '/app/system/network/validate',
  '/app/account/token/refresh',
  '/app/ai/diagnose/local',
  '/app/ai/chat/stream',
  '/app/ai/providers/models',
  '/api/v1/frp/parse-toml',
  '/api/v1/frp/frps-wizard',
  '/mcp',
])
/** 登录类接口请求时尚无 token，成功响应体里的 data.account 来自服务端校验结果，可用于回填操作者 */
const LOGIN_ACCOUNT_BACKFILL_PATHS = new Set([
  '/app/account/login',
  '/app/account/guest-login',
])
/** JSON 业务信封中代表鉴权/权限拒绝的错误码（路由默认返回 HTTP 200） */
const DENIED_ERROR_CODES = new Set<string>([
  ErrorCode.UNAUTHORIZED,
  ErrorCode.FORBIDDEN,
  ErrorCode.FORCE_PASSWORD_CHANGE,
  ErrorCode.LOGIN_RATE_LIMITED,
])

export interface AuditResponseEnvelope {
  status?: unknown
  code?: unknown
  error?: unknown
  /** 仅由服务端成功响应回填的已认证账号，绝不来自客户端请求体 */
  account?: string | null
}

interface AuditOperator {
  account: string | null
  userId: string | null
}

export interface OperationAuditRecord {
  id: number
  at: string
  /** 操作账号；未认证时为 null */
  account: string | null
  userId: string | null
  method: string
  /** 路由路径（不含查询串，避免把令牌之类拼进 URL 的参数写进审计） */
  path: string
  params: AuditParamSummary
  statusCode: number
  outcome: 'ok' | 'denied' | 'error'
  durationMs: number
  requestId: string
}

export function resolveOperationAuditRoot(): string {
  const configured = readBrandEnv('BSP_OPERATION_AUDIT_ROOT')?.trim()
  if (configured) {
    return path.resolve(configured)
  }
  return path.join(path.dirname(loadServerConfig().dbPath), AUDIT_DIR_NAME)
}

function auditFilePath(): string {
  return path.join(resolveOperationAuditRoot(), AUDIT_FILE_NAME)
}

let sequence = 0

/**
 * 判定一次写入的结果：
 * - HTTP 401/403 或 JSON 信封返回未登录 / 越权 / 待改密 / 限流 -> denied
 * - 其余非 2xx 或 JSON 信封含业务错误（code 非 OK 或 error 非空） -> error
 * - 其余 2xx -> ok
 */
export function resolveOperationOutcome(
  statusCode: number,
  envelope?: AuditResponseEnvelope | null,
): OperationAuditRecord['outcome'] {
  if (statusCode === 401 || statusCode === 403) {
    return 'denied'
  }
  if (statusCode < 200 || statusCode >= 300) {
    return 'error'
  }
  if (envelope) {
    if (envelope.status === 0) {
      return 'denied'
    }
    if (typeof envelope.code === 'string' && DENIED_ERROR_CODES.has(envelope.code)) {
      return 'denied'
    }
    if (typeof envelope.code === 'string' && envelope.code !== ErrorCode.OK) {
      return 'error'
    }
    if (typeof envelope.error === 'string' && envelope.error.trim().length > 0) {
      return 'error'
    }
  }
  return 'ok'
}

/** 是否值得记一条审计 */
export function shouldAuditRequest(method: string, url: string): boolean {
  const upperMethod = method.toUpperCase()
  if (!AUDITED_METHODS.has(upperMethod)) {
    return false
  }
  const routePath = extractAuditPath(url)
  if (routePath === '/mcp') {
    return false
  }
  if (IGNORED_PATH_PREFIXES.some(prefix => routePath.startsWith(prefix))) {
    return false
  }
  if (upperMethod === 'POST' && READ_ONLY_POST_PATHS.has(routePath)) {
    return false
  }
  return true
}

/** 从 Fastify preSerialization 的原始对象响应中提取信封摘要，不修改响应体 */
export function extractAuditResponseEnvelope(routePath: string, payload: unknown): AuditResponseEnvelope | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null
  }
  const record = payload as Record<string, unknown>
  if (!('status' in record) && !('code' in record) && !('error' in record)) {
    return null
  }
  const envelope: AuditResponseEnvelope = {
    status: record.status,
    code: record.code,
    error: record.error,
  }
  if (
    LOGIN_ACCOUNT_BACKFILL_PATHS.has(routePath)
    && resolveOperationOutcome(200, envelope) === 'ok'
    && record.data
    && typeof record.data === 'object'
    && !Array.isArray(record.data)
  ) {
    const account = (record.data as Record<string, unknown>).account
    if (typeof account === 'string' && account.trim().length > 0) {
      envelope.account = account.trim()
    }
  }
  return envelope
}

/** 去掉查询串：审计记路径，不记可能含敏感参数的查询 */
export function extractAuditPath(url: string): string {
  return url.split('?')[0] ?? ''
}

export interface AppendOperationAuditInput {
  account: string | null
  userId: string | null
  method: string
  path: string
  body: unknown
  statusCode: number
  envelope?: AuditResponseEnvelope | null
  durationMs: number
  requestId: string
}

export function appendOperationAudit(input: AppendOperationAuditInput): OperationAuditRecord {
  sequence += 1
  const record: OperationAuditRecord = {
    id: sequence,
    at: new Date().toISOString(),
    account: input.account,
    userId: input.userId,
    method: input.method.toUpperCase(),
    path: input.path,
    params: summarizeAuditParams(input.body),
    statusCode: input.statusCode,
    outcome: resolveOperationOutcome(input.statusCode, input.envelope),
    durationMs: Math.max(0, Math.round(input.durationMs)),
    requestId: input.requestId,
  }
  try {
    const filePath = auditFilePath()
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8')
    enforceRetention(filePath)
  }
  catch {
    // 审计写入失败不能影响业务请求本身；调用方会把它记进面板日志
  }
  return record
}

function enforceRetention(filePath: string): void {
  try {
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(line => line.trim().length > 0)
    if (lines.length <= MAX_RECORDS) {
      return
    }
    fs.writeFileSync(filePath, `${lines.slice(Math.floor(lines.length / 2)).join('\n')}\n`, 'utf8')
  }
  catch {
    // 保留策略失败不影响审计写入
  }
}

export function readOperationAudit(options: { account?: string, limit?: number } = {}): OperationAuditRecord[] {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500)
  let lines: string[]
  try {
    lines = fs.readFileSync(auditFilePath(), 'utf8').split('\n').filter(line => line.trim().length > 0)
  }
  catch {
    return []
  }
  const records: OperationAuditRecord[] = []
  for (const line of lines) {
    try {
      const record = JSON.parse(line) as OperationAuditRecord
      if (options.account && record.account !== options.account) {
        continue
      }
      records.push(record)
    }
    catch {
      // 单行损坏（进程被强杀时可能写了一半）跳过，不影响其余记录
    }
  }
  records.reverse()
  return records.slice(0, limit)
}

/** 从请求解析操作者：审计的价值在于「谁做的」，拿不到账号就如实记 null */
async function resolveOperator(request: FastifyRequest): Promise<AuditOperator> {
  const token = resolveHeaderToken(request.headers)
  if (!token) {
    return { account: null, userId: null }
  }
  try {
    if (isApiTokenRaw(token)) {
      const hit = await findActiveApiTokenByRawToken(token)
      return hit
        ? { account: `${hit.user.account} [PAT:${hit.token.name}]`, userId: hit.user.id }
        : { account: null, userId: null }
    }
    const user = await findUserByToken(token)
    return user ? { account: user.account, userId: user.id } : { account: null, userId: null }
  }
  catch {
    return { account: null, userId: null }
  }
}

export interface RegisterOperationAuditOptions {
  resolveOperator?: (request: FastifyRequest) => Promise<AuditOperator>
}

/**
 * 注册操作审计钩子。
 *
 * - `preHandler`：写操作进入路由前解析一次操作者，避免 `logout` / 改密等接口吊销会话后丢失账号；
 * - `preSerialization`：捕获 JSON 业务信封摘要，让 HTTP 200 的拒访与业务失败也能准确分类；
 * - `onResponse`：状态码与耗时已确定，落盘审计且不改变响应内容。
 */
export function registerOperationAudit(
  app: FastifyInstance,
  options?: RegisterOperationAuditOptions,
): void {
  const resolve = options?.resolveOperator ?? resolveOperator
  const operatorByRequest = new WeakMap<FastifyRequest, AuditOperator>()
  const envelopeByRequest = new WeakMap<FastifyRequest, AuditResponseEnvelope>()

  app.addHook('preHandler', async (request) => {
    if (!shouldAuditRequest(request.method, request.url)) {
      return
    }
    const operator = await resolve(request)
    operatorByRequest.set(request, operator)
  })

  app.addHook('preSerialization', (request, _reply, payload, done) => {
    if (shouldAuditRequest(request.method, request.url)) {
      const envelope = extractAuditResponseEnvelope(extractAuditPath(request.url), payload)
      if (envelope) {
        envelopeByRequest.set(request, envelope)
      }
    }
    done(null, payload)
  })

  app.addHook('onResponse', (request, reply, done) => {
    if (!shouldAuditRequest(request.method, request.url)) {
      done()
      return
    }
    const routePath = extractAuditPath(request.url)
    const statusCode = reply.statusCode
    const durationMs = reply.elapsedTime
    const requestId = String(request.id)
    const body = request.body
    const envelope = envelopeByRequest.get(request)
    const cachedOperator = operatorByRequest.get(request)
    const operatorPromise = cachedOperator ? Promise.resolve(cachedOperator) : resolve(request)

    operatorPromise
      .then((operator) => {
        const account = operator.account ?? envelope?.account ?? null
        const record = appendOperationAudit({
          account,
          userId: operator.userId,
          method: request.method,
          path: routePath,
          body,
          statusCode,
          envelope,
          durationMs,
          requestId,
        })
        if (record.outcome === 'denied') {
          request.log.warn({
            account: record.account,
            method: record.method,
            path: record.path,
            statusCode,
            code: typeof envelope?.code === 'string' ? envelope.code : undefined,
          }, '写操作被拒绝，已记入操作审计')
        }
      })
      .catch((error) => {
        request.log.warn({ error }, '操作审计写入失败')
      })
      .finally(() => {
        done()
      })
  })
}
