import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  AiUrlGuardError,
  assertSafeAiTargetUrl,
  isCloudMetadataIp,
  isLocalOrPrivateIp,
  resolveAiProxyUrl,
} from './url-guard'

describe('AI SSRF 与代理安全边界', () => {
  it('硬拦截云元数据地址（即使允许本地地址也不可放行）', async () => {
    assert.equal(isCloudMetadataIp('169.254.169.254'), true)
    assert.equal(isCloudMetadataIp('::ffff:169.254.169.254'), true)
    assert.equal(isCloudMetadataIp('100.100.100.200'), true)
    assert.equal(isCloudMetadataIp('fd00:ec2::254'), true)

    await assert.rejects(
      () => assertSafeAiTargetUrl('http://169.254.169.254/latest/meta-data', { allowLocalAddress: true }),
      AiUrlGuardError,
    )
    await assert.rejects(
      () => assertSafeAiTargetUrl('http://metadata.google.internal/computeMetadata/v1/', { allowLocalAddress: true }),
      AiUrlGuardError,
    )
    await assert.rejects(
      () => assertSafeAiTargetUrl('https://evil.example/v1', {
        allowLocalAddress: true,
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
      AiUrlGuardError,
    )
  })

  it('拒绝非 http/https 协议与内嵌凭据 URL', async () => {
    await assert.rejects(
      () => assertSafeAiTargetUrl('file:///etc/passwd', { allowLocalAddress: true }),
      AiUrlGuardError,
    )
    await assert.rejects(
      () => assertSafeAiTargetUrl('https://user:pass@api.openai.com/v1', { allowLocalAddress: false }),
      AiUrlGuardError,
    )
  })

  it('默认拦截回环与私网地址，显式开启 allowLocalAddress 后放行 Ollama', async () => {
    assert.equal(isLocalOrPrivateIp('127.0.0.1'), true)
    assert.equal(isLocalOrPrivateIp('192.168.1.5'), true)
    assert.equal(isLocalOrPrivateIp('10.0.0.2'), true)
    assert.equal(isLocalOrPrivateIp('8.8.8.8'), false)

    await assert.rejects(
      () => assertSafeAiTargetUrl('http://127.0.0.1:11434/v1', { allowLocalAddress: false }),
      AiUrlGuardError,
    )
    await assert.rejects(
      () => assertSafeAiTargetUrl('http://host.docker.internal:11434/v1', { allowLocalAddress: false }),
      AiUrlGuardError,
    )
    await assert.rejects(
      () => assertSafeAiTargetUrl('https://rebind.example/v1', {
        allowLocalAddress: false,
        dnsLookup: async () => [{ address: '10.0.0.8', family: 4 }],
      }),
      AiUrlGuardError,
    )

    const allowed = await assertSafeAiTargetUrl('http://127.0.0.1:11434/v1', { allowLocalAddress: true })
    assert.equal(allowed.hostname, '127.0.0.1')
    const allowedDocker = await assertSafeAiTargetUrl('http://host.docker.internal:11434/v1', {
      allowLocalAddress: true,
      dnsLookup: async () => [{ address: '192.168.65.254', family: 4 }],
    })
    assert.equal(allowedDocker.hostname, 'host.docker.internal')
  })

  it('本地与私网目标自动绕过系统代理', () => {
    const env = { BSP_AI_HTTPS_PROXY: 'http://127.0.0.1:7890' }
    assert.equal(resolveAiProxyUrl('127.0.0.1', env), null)
    assert.equal(resolveAiProxyUrl('host.docker.internal', env), null)
    assert.equal(resolveAiProxyUrl('192.168.31.10', env), null)
    assert.equal(resolveAiProxyUrl('api.anthropic.com', env), 'http://127.0.0.1:7890/')
  })
})
