import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { decryptSecret, encryptSecret, isEncryptedSecret } from './secret-box'

describe('secret-box 本地凭据加密', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-secret-box-'))

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('使用 AES-256-GCM 加解密并持久化独立主密钥文件', () => {
    const plain = 'easytier-super-secret-密钥-2026'
    const enc1 = encryptSecret(plain, tempDir)
    const enc2 = encryptSecret(plain, tempDir)
    assert.ok(isEncryptedSecret(enc1))
    assert.ok(enc1.startsWith('enc:v1:'))
    assert.notEqual(enc1, enc2, '每次加密应使用随机 IV')
    assert.ok(!enc1.includes('easytier-super-secret'))
    assert.equal(decryptSecret(enc1, tempDir), plain)
    assert.equal(decryptSecret(enc2, tempDir), plain)
    assert.ok(fs.existsSync(path.join(tempDir, '.secret-key')))
    // 幂等加密已加密值
    assert.equal(encryptSecret(enc1, tempDir), enc1)
  })

  it('兼容旧版明文与空字符串', () => {
    assert.equal(encryptSecret('', tempDir), '')
    assert.equal(decryptSecret('', tempDir), '')
    assert.equal(decryptSecret('legacy-plain-value', tempDir), 'legacy-plain-value')
  })

  it('密文被篡改或格式损坏时明确报错', () => {
    const enc = encryptSecret('integrity-check-value', tempDir)
    const parts = enc.split(':')
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3]}:AAAA`
    assert.throws(() => decryptSecret(tampered, tempDir))
    assert.throws(() => decryptSecret('enc:v1:bad', tempDir))
  })
})
