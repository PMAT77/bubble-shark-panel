import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { loadServerConfig } from '../config'

const ENCRYPTED_PREFIX = 'enc:v1:'
const SECRET_KEY_FILE = '.secret-key'
const KEY_BYTES = 32
const IV_BYTES = 12
const AUTH_TAG_BYTES = 16

function resolveKeyFilePath(keyDir?: string): string {
  const dir = keyDir ? path.resolve(keyDir) : path.dirname(loadServerConfig().dbPath)
  return path.join(dir, SECRET_KEY_FILE)
}

function writeKeyFileAtomic(keyFilePath: string, keyHex: string): void {
  fs.mkdirSync(path.dirname(keyFilePath), { recursive: true })
  const tmpPath = `${keyFilePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, `${keyHex}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    fs.renameSync(tmpPath, keyFilePath)
  }
  catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true })
    }
    catch {
      // 忽略临时文件清理异常
    }
    throw err
  }
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(keyFilePath, 0o600)
    }
    catch {
      // 文件系统不支持 chmod 时忽略
    }
  }
}

function readOrCreateMasterKey(keyDir?: string): Buffer {
  const keyFilePath = resolveKeyFilePath(keyDir)
  if (fs.existsSync(keyFilePath)) {
    const raw = fs.readFileSync(keyFilePath, 'utf8').trim()
    if (!/^[0-9a-f]{64}$/i.test(raw)) {
      throw new Error(`本地主密钥文件已损坏：${SECRET_KEY_FILE}`)
    }
    return Buffer.from(raw, 'hex')
  }
  const key = randomBytes(KEY_BYTES)
  writeKeyFileAtomic(keyFilePath, key.toString('hex'))
  return key
}

export function isEncryptedSecret(value: string): boolean {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_PREFIX)
}

/**
 * 使用 AES-256-GCM 加密敏感字符串。
 * 格式：enc:v1:<iv_b64url>:<tag_b64url>:<ciphertext_b64url>
 */
export function encryptSecret(plaintext: string, keyDir?: string): string {
  if (!plaintext) {
    return ''
  }
  if (isEncryptedSecret(plaintext)) {
    return plaintext
  }
  const key = readOrCreateMasterKey(keyDir)
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${ENCRYPTED_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`
}

/**
 * 解密由 encryptSecret 生成的密文；若不带 enc:v1: 前缀则按旧版明文原样返回。
 * 密文格式非法或鉴权标签校验失败时明确抛错。
 */
export function decryptSecret(value: string, keyDir?: string): string {
  if (!value) {
    return ''
  }
  if (!isEncryptedSecret(value)) {
    return value
  }
  const payload = value.slice(ENCRYPTED_PREFIX.length)
  const parts = payload.split(':')
  if (parts.length !== 3) {
    throw new Error('加密凭据格式无效，无法解密')
  }
  const [ivB64, tagB64, cipherB64] = parts as [string, string, string]
  const iv = Buffer.from(ivB64, 'base64url')
  const tag = Buffer.from(tagB64, 'base64url')
  const ciphertext = Buffer.from(cipherB64, 'base64url')
  if (iv.length !== IV_BYTES || tag.length !== AUTH_TAG_BYTES) {
    throw new Error('加密凭据元数据长度异常，无法解密')
  }
  const key = readOrCreateMasterKey(keyDir)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  return decrypted.toString('utf8')
}
