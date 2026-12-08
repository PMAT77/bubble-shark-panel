import { describe, expect, it } from 'vitest'
import { isTrustedLocalSenderUrl } from './sender-guard'

describe('isTrustedLocalSenderUrl', () => {
  it('accepts only exact http://127.0.0.1:<localPort> URLs', () => {
    expect(isTrustedLocalSenderUrl('http://127.0.0.1:49200/', 49200)).toBe(true)
    expect(isTrustedLocalSenderUrl('http://127.0.0.1:49200/#/desktop/gallery', 49200)).toBe(true)
  })

  it('rejects remote domains, wrong ports, localhost, and https', () => {
    expect(isTrustedLocalSenderUrl('https://127.0.0.1:49200/', 49200)).toBe(false)
    expect(isTrustedLocalSenderUrl('http://localhost:49200/', 49200)).toBe(false)
    expect(isTrustedLocalSenderUrl('http://127.0.0.1:49201/', 49200)).toBe(false)
    expect(isTrustedLocalSenderUrl('http://192.168.1.50:8888/', 8888)).toBe(false)
    expect(isTrustedLocalSenderUrl('http://127.0.0.1.evil.com:49200/', 49200)).toBe(false)
    expect(isTrustedLocalSenderUrl(undefined, 49200)).toBe(false)
    expect(isTrustedLocalSenderUrl('http://127.0.0.1:49200/', null)).toBe(false)
  })
})
