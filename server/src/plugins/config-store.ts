import fs from 'node:fs'
import path from 'node:path'
import type { PluginConfigField, PluginConfigSchemaSpec } from '../../../shared/contracts/plugin'
import { decryptSecret, encryptSecret, isEncryptedSecret } from '../shared/security/secret-box'
import { resolvePluginDataDir } from './registry'

const CONFIG_FILE_NAME = 'config.json'
const KV_FILE_NAME = 'kv.json'
const KV_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/
const MAX_KV_KEYS = 200
const MAX_KV_BYTES = 1024 * 1024

function configFilePath(pluginId: string): string {
  return path.join(resolvePluginDataDir(pluginId), CONFIG_FILE_NAME)
}

function kvFilePath(pluginId: string): string {
  return path.join(resolvePluginDataDir(pluginId), KV_FILE_NAME)
}

/** 原子写入受保护 JSON 文件（非 Windows 下设为 0600，防止密钥被同机其他用户读取） */
function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  const payload = `${JSON.stringify(data, null, 2)}\n`
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmpPath, filePath)
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(filePath, 0o600)
    }
    catch {
      // 文件系统不支持 chmod 时忽略
    }
  }
}

function readJsonRecord(filePath: string): Record<string, unknown> {
  try {
    if (!fs.existsSync(filePath)) {
      return {}
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return {}
  }
  catch {
    return {}
  }
}

export function hasSavedPluginConfig(pluginId: string): boolean {
  return fs.existsSync(configFilePath(pluginId))
}

/** 读取插件完整配置（合并 schema 默认值与已保存值，secret 透明解密，仅限插件自身能力通道读取） */
export function readPluginConfigRaw(
  pluginId: string,
  schema?: PluginConfigSchemaSpec | null,
): Record<string, unknown> {
  const stored = readJsonRecord(configFilePath(pluginId))
  const merged: Record<string, unknown> = { ...stored }
  for (const field of schema?.fields ?? []) {
    if (field.type === 'secret' && typeof merged[field.key] === 'string' && merged[field.key]) {
      try {
        merged[field.key] = decryptSecret(merged[field.key] as string)
      }
      catch {
        // 密文损坏或密钥丢失时视为空值，交由管理员重填，不让读取接口整体崩溃
        merged[field.key] = ''
      }
      continue
    }
    if (!(field.key in merged) && field.default !== undefined) {
      merged[field.key] = field.default
    }
  }
  return merged
}

export interface PluginConfigUiSnapshot {
  schema: PluginConfigSchemaSpec | null
  values: Record<string, unknown>
  secretConfiguredKeys: string[]
  hasSavedConfig: boolean
}

/** 读取给前端渲染的脱敏配置：所有 secret 字段一律返回空串，仅通过 secretConfiguredKeys 告知是否已设置 */
export function readPluginConfigForUi(
  pluginId: string,
  schema?: PluginConfigSchemaSpec | null,
): PluginConfigUiSnapshot {
  const raw = readPluginConfigRaw(pluginId, schema)
  const values: Record<string, unknown> = {}
  const secretConfiguredKeys: string[] = []
  const fields = schema?.fields ?? []

  if (fields.length === 0) {
    return {
      schema: schema ?? null,
      values: {},
      secretConfiguredKeys: [],
      hasSavedConfig: hasSavedPluginConfig(pluginId),
    }
  }

  for (const field of fields) {
    const val = raw[field.key]
    if (field.type === 'secret') {
      const configured = typeof val === 'string' && val.length > 0
      if (configured) {
        secretConfiguredKeys.push(field.key)
      }
      values[field.key] = ''
      continue
    }
    values[field.key] = val !== undefined ? val : (field.default ?? defaultValueForField(field))
  }

  return {
    schema: schema ?? null,
    values,
    secretConfiguredKeys,
    hasSavedConfig: hasSavedPluginConfig(pluginId),
  }
}

function defaultValueForField(field: PluginConfigField): unknown {
  switch (field.type) {
    case 'boolean':
      return false
    case 'multiselect':
      return []
    case 'number':
      return null
    default:
      return ''
  }
}

function isEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim().length === 0
  if (Array.isArray(value)) return value.length === 0
  return false
}

export type SavePluginConfigResult
  = | { ok: true, ui: PluginConfigUiSnapshot, raw: Record<string, unknown> }
    | { ok: false, message: string }

/** 按 schema 校验并保存插件配置；secret 字段留空且未列入 clearSecretKeys 时保留原值 */
export function savePluginConfig(
  pluginId: string,
  schema: PluginConfigSchemaSpec,
  incomingValues: Record<string, unknown>,
  clearSecretKeys: readonly string[] = [],
): SavePluginConfigResult {
  const existing = readJsonRecord(configFilePath(pluginId))
  const clearSet = new Set(clearSecretKeys)
  const next: Record<string, unknown> = {}

  for (const field of schema.fields) {
    const provided = incomingValues[field.key]

    if (field.type === 'secret') {
      if (clearSet.has(field.key)) {
        next[field.key] = ''
      }
      else if (typeof provided === 'string' && provided.length > 0) {
        next[field.key] = encryptSecret(provided)
      }
      else if (typeof existing[field.key] === 'string' && (existing[field.key] as string).length > 0) {
        const prev = existing[field.key] as string
        next[field.key] = isEncryptedSecret(prev) ? prev : encryptSecret(prev)
      }
      else {
        next[field.key] = ''
      }
      if (field.required && isEmptyValue(next[field.key])) {
        return { ok: false, message: `配置项「${field.label}」不能为空` }
      }
      continue
    }

    if (field.type === 'boolean') {
      if (provided !== undefined && typeof provided !== 'boolean') {
        return { ok: false, message: `配置项「${field.label}」须为布尔值` }
      }
      next[field.key] = typeof provided === 'boolean'
        ? provided
        : (typeof field.default === 'boolean' ? field.default : false)
      continue
    }

    if (field.type === 'number') {
      if (provided === null || provided === undefined || provided === '') {
        if (field.required) {
          return { ok: false, message: `配置项「${field.label}」不能为空` }
        }
        next[field.key] = null
        continue
      }
      const num = typeof provided === 'number' ? provided : Number(provided)
      if (!Number.isFinite(num)) {
        return { ok: false, message: `配置项「${field.label}」须为有效数字` }
      }
      if (field.min !== undefined && num < field.min) {
        return { ok: false, message: `配置项「${field.label}」不能小于 ${field.min}` }
      }
      if (field.max !== undefined && num > field.max) {
        return { ok: false, message: `配置项「${field.label}」不能大于 ${field.max}` }
      }
      next[field.key] = num
      continue
    }

    if (field.type === 'multiselect') {
      const list = Array.isArray(provided)
        ? provided.filter(item => typeof item === 'string' || typeof item === 'number')
        : (Array.isArray(field.default) ? field.default : [])
      if (field.options && field.options.length > 0) {
        const allowed = new Set(field.options.map(opt => String(opt.value)))
        if (list.some(item => !allowed.has(String(item)))) {
          return { ok: false, message: `配置项「${field.label}」包含无效选项` }
        }
      }
      if (field.required && list.length === 0) {
        return { ok: false, message: `配置项「${field.label}」至少选择一项` }
      }
      next[field.key] = list
      continue
    }

    if (field.type === 'select') {
      const val = provided === undefined ? field.default : provided
      if (isEmptyValue(val)) {
        if (field.required) {
          return { ok: false, message: `配置项「${field.label}」不能为空` }
        }
        next[field.key] = ''
        continue
      }
      if (field.options && field.options.length > 0) {
        const allowed = new Set(field.options.map(opt => String(opt.value)))
        if (!allowed.has(String(val))) {
          return { ok: false, message: `配置项「${field.label}」选项无效` }
        }
      }
      next[field.key] = val
      continue
    }

    // string | textarea | instanceSelect
    const strVal = provided === undefined || provided === null
      ? (typeof field.default === 'string' ? field.default : '')
      : String(provided)
    if (field.required && !strVal.trim()) {
      return { ok: false, message: `配置项「${field.label}」不能为空` }
    }
    next[field.key] = strVal
  }

  writeJsonAtomic(configFilePath(pluginId), next)
  return {
    ok: true,
    ui: readPluginConfigForUi(pluginId, schema),
    raw: readPluginConfigRaw(pluginId, schema),
  }
}

// ── 插件私有 KV 存储（上限 1 MiB、最多 200 个键）─────────────────────────

function validateKvKey(key: string): boolean {
  return KV_KEY_PATTERN.test(key)
}

function isEncryptedKvEnvelope(value: unknown): value is { __bspEncryptedKv: 1, cipher: string } {
  return Boolean(
    value
    && typeof value === 'object'
    && !Array.isArray(value)
    && (value as { __bspEncryptedKv?: unknown }).__bspEncryptedKv === 1
    && typeof (value as { cipher?: unknown }).cipher === 'string',
  )
}

export function pluginKvGet(pluginId: string, key: string): { ok: true, value: unknown } | { ok: false, message: string } {
  if (!validateKvKey(key)) {
    return { ok: false, message: 'KV 键名不合法（仅允许字母、数字、_、.、:、-，长度 1-128）' }
  }
  const store = readJsonRecord(kvFilePath(pluginId))
  if (!(key in store)) {
    return { ok: true, value: null }
  }
  const raw = store[key]
  if (isEncryptedKvEnvelope(raw)) {
    try {
      const plaintext = decryptSecret(raw.cipher)
      return { ok: true, value: plaintext ? JSON.parse(plaintext) : null }
    }
    catch {
      return { ok: true, value: null }
    }
  }
  return { ok: true, value: raw }
}

export function pluginKvSet(
  pluginId: string,
  key: string,
  value: unknown,
  options?: { encrypt?: boolean },
): { ok: true } | { ok: false, message: string } {
  if (!validateKvKey(key)) {
    return { ok: false, message: 'KV 键名不合法（仅允许字母、数字、_、.、:、-，长度 1-128）' }
  }
  const store = readJsonRecord(kvFilePath(pluginId))
  const storedValue = options?.encrypt
    ? { __bspEncryptedKv: 1 as const, cipher: encryptSecret(JSON.stringify(value ?? null)) }
    : value
  const next = { ...store, [key]: storedValue }
  if (Object.keys(next).length > MAX_KV_KEYS) {
    return { ok: false, message: `KV 存储键数量超出上限（最多 ${MAX_KV_KEYS} 个）` }
  }
  const serialized = Buffer.byteLength(JSON.stringify(next), 'utf8')
  if (serialized > MAX_KV_BYTES) {
    return { ok: false, message: 'KV 存储总大小超出上限（最大 1 MiB）' }
  }
  writeJsonAtomic(kvFilePath(pluginId), next)
  return { ok: true }
}

export function pluginKvDelete(pluginId: string, key: string): { ok: true, deleted: boolean } | { ok: false, message: string } {
  if (!validateKvKey(key)) {
    return { ok: false, message: 'KV 键名不合法' }
  }
  const store = readJsonRecord(kvFilePath(pluginId))
  if (!(key in store)) {
    return { ok: true, deleted: false }
  }
  delete store[key]
  writeJsonAtomic(kvFilePath(pluginId), store)
  return { ok: true, deleted: true }
}

export function pluginKvList(pluginId: string, prefix?: string): string[] {
  const store = readJsonRecord(kvFilePath(pluginId))
  const keys = Object.keys(store).sort()
  if (!prefix) {
    return keys
  }
  return keys.filter(key => key.startsWith(prefix))
}
