import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CONNECT_HOST_PLACEHOLDER,
  clearDstConnectHostCache,
  isPublicIpv4,
  pickConnectHostFromInterfacePublicIps,
  resetDstConnectHostFetcherForTest,
  resolveDstConnectHost,
  setDstConnectHostFetcherForTest,
} from './connect-host'

describe('connect-host', () => {
  it('isPublicIpv4 rejects RFC1918 and loopback', () => {
    assert.equal(isPublicIpv4('203.0.113.10'), true)
    assert.equal(isPublicIpv4('192.168.1.1'), false)
    assert.equal(isPublicIpv4('10.0.0.1'), false)
    assert.equal(isPublicIpv4('127.0.0.1'), false)
    assert.equal(isPublicIpv4('172.16.0.1'), false)
  })

  it('pickConnectHostFromInterfacePublicIps does not fall back to private IP', () => {
    const resolved = pickConnectHostFromInterfacePublicIps([])
    assert.equal(resolved.host, CONNECT_HOST_PLACEHOLDER)
    assert.equal(resolved.source, 'placeholder')
    assert.equal(resolved.isPlaceholder, true)
    assert.notEqual(resolved.source, 'interface_private')
  })

  it('pickConnectHostFromInterfacePublicIps uses first public NIC address', () => {
    const resolved = pickConnectHostFromInterfacePublicIps(['203.0.113.8', '198.51.100.2'])
    assert.equal(resolved.host, '203.0.113.8')
    assert.equal(resolved.source, 'interface_public')
    assert.equal(resolved.isPlaceholder, false)
  })

  it('resolveDstConnectHost prefers BSP_DST_CONNECT_HOST', async () => {
    const previous = process.env.BSP_DST_CONNECT_HOST
    process.env.BSP_DST_CONNECT_HOST = '203.0.113.55'
    clearDstConnectHostCache()
    try {
      const resolved = await resolveDstConnectHost()
      assert.equal(resolved.host, '203.0.113.55')
      assert.equal(resolved.source, 'env')
      assert.equal(resolved.isPlaceholder, false)
    }
    finally {
      clearDstConnectHostCache()
      if (previous === undefined) {
        delete process.env.BSP_DST_CONNECT_HOST
      }
      else {
        process.env.BSP_DST_CONNECT_HOST = previous
      }
    }
  })

  it('races cloud metadata probes and aborts slow requests once first valid IP arrives', async () => {
    const prevHost = process.env.BSP_DST_CONNECT_HOST
    const prevAuto = process.env.BSP_DST_AUTO_PUBLIC_IP
    const prevMode = process.env.BSP_RUNTIME_MODE
    delete process.env.BSP_DST_CONNECT_HOST
    delete process.env.BSP_DST_AUTO_PUBLIC_IP
    process.env.BSP_RUNTIME_MODE = 'docker'
    clearDstConnectHostCache()

    let abortedCount = 0
    setDstConnectHostFetcherForTest((url, init) => {
      if (url.includes('100.100.100.200/latest/meta-data/eipv4')) {
        return Promise.resolve({ ok: true, text: async () => '203.0.113.77' })
      }
      return new Promise((resolve) => {
        init?.signal?.addEventListener('abort', () => {
          abortedCount += 1
          resolve({ ok: false, text: async () => '' })
        }, { once: true })
      })
    })

    try {
      const started = Date.now()
      const resolved = await resolveDstConnectHost()
      assert.equal(resolved.host, '203.0.113.77')
      assert.equal(resolved.source, 'cloud_metadata')
      assert.ok(Date.now() - started < 500, 'should return immediately without waiting for slow probes')
      assert.ok(abortedCount > 0, 'slow metadata probes should be aborted once winner resolves')
    }
    finally {
      resetDstConnectHostFetcherForTest()
      clearDstConnectHostCache()
      if (prevHost === undefined) delete process.env.BSP_DST_CONNECT_HOST
      else process.env.BSP_DST_CONNECT_HOST = prevHost
      if (prevAuto === undefined) delete process.env.BSP_DST_AUTO_PUBLIC_IP
      else process.env.BSP_DST_AUTO_PUBLIC_IP = prevAuto
      if (prevMode === undefined) delete process.env.BSP_RUNTIME_MODE
      else process.env.BSP_RUNTIME_MODE = prevMode
    }
  })

  it('races IP echo services concurrently when cloud metadata misses', async () => {
    const prevHost = process.env.BSP_DST_CONNECT_HOST
    const prevAuto = process.env.BSP_DST_AUTO_PUBLIC_IP
    const prevMode = process.env.BSP_RUNTIME_MODE
    delete process.env.BSP_DST_CONNECT_HOST
    delete process.env.BSP_DST_AUTO_PUBLIC_IP
    process.env.BSP_RUNTIME_MODE = 'native'
    clearDstConnectHostCache()

    const calledUrls: string[] = []
    setDstConnectHostFetcherForTest((url, init) => {
      calledUrls.push(url)
      if (url.includes('ifconfig.me')) {
        return Promise.resolve({ ok: true, text: async () => '198.51.100.42' })
      }
      if (url.includes('api.ipify.org') || url.includes('icanhazip.com')) {
        return new Promise((resolve) => {
          init?.signal?.addEventListener('abort', () => {
            resolve({ ok: false, text: async () => '' })
          }, { once: true })
        })
      }
      return Promise.resolve({ ok: false, text: async () => '' })
    })

    try {
      const started = Date.now()
      const resolved = await resolveDstConnectHost()
      assert.equal(resolved.host, '198.51.100.42')
      assert.equal(resolved.source, 'ip_echo')
      assert.ok(Date.now() - started < 500, 'concurrent echo race should resolve immediately with fastest echo')
      assert.ok(calledUrls.some(url => url.includes('169.254.169.254')), 'non-desktop mode keeps cloud metadata probes')
    }
    finally {
      resetDstConnectHostFetcherForTest()
      clearDstConnectHostCache()
      if (prevHost === undefined) delete process.env.BSP_DST_CONNECT_HOST
      else process.env.BSP_DST_CONNECT_HOST = prevHost
      if (prevAuto === undefined) delete process.env.BSP_DST_AUTO_PUBLIC_IP
      else process.env.BSP_DST_AUTO_PUBLIC_IP = prevAuto
      if (prevMode === undefined) delete process.env.BSP_RUNTIME_MODE
      else process.env.BSP_RUNTIME_MODE = prevMode
    }
  })

  it('pins IP echo requests to IPv4 on dual-stack hosts', async () => {
    const prevHost = process.env.BSP_DST_CONNECT_HOST
    const prevAuto = process.env.BSP_DST_AUTO_PUBLIC_IP
    const prevMode = process.env.BSP_RUNTIME_MODE
    delete process.env.BSP_DST_CONNECT_HOST
    delete process.env.BSP_DST_AUTO_PUBLIC_IP
    process.env.BSP_RUNTIME_MODE = 'desktop'
    clearDstConnectHostCache()

    const echoRequests: Array<{ url: string, ipv4Only?: boolean }> = []
    setDstConnectHostFetcherForTest((url, init) => {
      echoRequests.push({ url, ipv4Only: init?.ipv4Only })
      if (url.includes('ifconfig.me')) {
        return Promise.resolve({ ok: true, text: async () => init?.ipv4Only ? '203.0.113.42' : '2001:db8::42' })
      }
      return Promise.resolve({ ok: false, text: async () => '' })
    })

    try {
      const resolved = await resolveDstConnectHost()
      assert.equal(resolved.host, '203.0.113.42')
      assert.equal(resolved.source, 'ip_echo')
      assert.equal(echoRequests.length, 3)
      assert.ok(echoRequests.every(request => request.ipv4Only), 'every IP echo probe must force IPv4')
    }
    finally {
      resetDstConnectHostFetcherForTest()
      clearDstConnectHostCache()
      if (prevHost === undefined) delete process.env.BSP_DST_CONNECT_HOST
      else process.env.BSP_DST_CONNECT_HOST = prevHost
      if (prevAuto === undefined) delete process.env.BSP_DST_AUTO_PUBLIC_IP
      else process.env.BSP_DST_AUTO_PUBLIC_IP = prevAuto
      if (prevMode === undefined) delete process.env.BSP_RUNTIME_MODE
      else process.env.BSP_RUNTIME_MODE = prevMode
    }
  })

  it('coalesces concurrent resolveDstConnectHost calls via singleflight', async () => {
    const prevHost = process.env.BSP_DST_CONNECT_HOST
    const prevAuto = process.env.BSP_DST_AUTO_PUBLIC_IP
    const prevMode = process.env.BSP_RUNTIME_MODE
    delete process.env.BSP_DST_CONNECT_HOST
    delete process.env.BSP_DST_AUTO_PUBLIC_IP
    process.env.BSP_RUNTIME_MODE = 'desktop'
    clearDstConnectHostCache()

    let echoFetchCount = 0
    setDstConnectHostFetcherForTest(async (url) => {
      echoFetchCount += 1
      await new Promise(r => setTimeout(r, 20))
      if (url.includes('ipify')) {
        return { ok: true, text: async () => '203.0.113.99' }
      }
      return { ok: false, text: async () => '' }
    })

    try {
      const [a, b, c] = await Promise.all([
        resolveDstConnectHost(),
        resolveDstConnectHost(),
        resolveDstConnectHost(),
      ])
      assert.equal(a.host, '203.0.113.99')
      assert.equal(b.host, '203.0.113.99')
      assert.equal(c.host, '203.0.113.99')
      assert.equal(echoFetchCount, 3, '3 concurrent callers should share 1 discovery round (3 echo URLs)')
    }
    finally {
      resetDstConnectHostFetcherForTest()
      clearDstConnectHostCache()
      if (prevHost === undefined) delete process.env.BSP_DST_CONNECT_HOST
      else process.env.BSP_DST_CONNECT_HOST = prevHost
      if (prevAuto === undefined) delete process.env.BSP_DST_AUTO_PUBLIC_IP
      else process.env.BSP_DST_AUTO_PUBLIC_IP = prevAuto
      if (prevMode === undefined) delete process.env.BSP_RUNTIME_MODE
      else process.env.BSP_RUNTIME_MODE = prevMode
    }
  })

  it('caches failed discovery negatively to avoid repeated timeouts', async () => {
    const prevHost = process.env.BSP_DST_CONNECT_HOST
    const prevAuto = process.env.BSP_DST_AUTO_PUBLIC_IP
    const prevMode = process.env.BSP_RUNTIME_MODE
    delete process.env.BSP_DST_CONNECT_HOST
    delete process.env.BSP_DST_AUTO_PUBLIC_IP
    process.env.BSP_RUNTIME_MODE = 'desktop'
    clearDstConnectHostCache()

    let totalCalls = 0
    setDstConnectHostFetcherForTest(async () => {
      totalCalls += 1
      return { ok: false, text: async () => '' }
    })

    try {
      await resolveDstConnectHost()
      const callsAfterFirst = totalCalls
      assert.equal(callsAfterFirst, 3)

      await resolveDstConnectHost()
      assert.equal(totalCalls, callsAfterFirst, 'second call within negative TTL should hit negative cache')
    }
    finally {
      resetDstConnectHostFetcherForTest()
      clearDstConnectHostCache()
      if (prevHost === undefined) delete process.env.BSP_DST_CONNECT_HOST
      else process.env.BSP_DST_CONNECT_HOST = prevHost
      if (prevAuto === undefined) delete process.env.BSP_DST_AUTO_PUBLIC_IP
      else process.env.BSP_DST_AUTO_PUBLIC_IP = prevAuto
      if (prevMode === undefined) delete process.env.BSP_RUNTIME_MODE
      else process.env.BSP_RUNTIME_MODE = prevMode
    }
  })

  it('skips cloud metadata probes only in desktop mode while preserving Linux metadata probing', async () => {
    const prevHost = process.env.BSP_DST_CONNECT_HOST
    const prevAuto = process.env.BSP_DST_AUTO_PUBLIC_IP
    const prevMode = process.env.BSP_RUNTIME_MODE
    delete process.env.BSP_DST_CONNECT_HOST
    delete process.env.BSP_DST_AUTO_PUBLIC_IP

    const desktopUrls: string[] = []
    const linuxUrls: string[] = []
    try {
      process.env.BSP_RUNTIME_MODE = 'desktop'
      clearDstConnectHostCache()
      setDstConnectHostFetcherForTest(async (url) => {
        desktopUrls.push(url)
        return url.includes('ipify') ? { ok: true, text: async () => '203.0.113.11' } : { ok: false, text: async () => '' }
      })
      const desktopRes = await resolveDstConnectHost()
      assert.equal(desktopRes.source, 'ip_echo')
      assert.equal(desktopUrls.some(u => u.includes('169.254.169.254') || u.includes('100.100.100.200')), false)

      process.env.BSP_RUNTIME_MODE = 'embedded'
      clearDstConnectHostCache()
      setDstConnectHostFetcherForTest(async (url) => {
        linuxUrls.push(url)
        return url.includes('169.254.169.254/latest/meta-data/public-ipv4')
          ? { ok: true, text: async () => '198.51.100.88' }
          : { ok: false, text: async () => '' }
      })
      const linuxRes = await resolveDstConnectHost()
      assert.equal(linuxRes.source, 'cloud_metadata')
      assert.equal(linuxUrls.some(u => u.includes('169.254.169.254')), true)
    }
    finally {
      resetDstConnectHostFetcherForTest()
      clearDstConnectHostCache()
      if (prevHost === undefined) delete process.env.BSP_DST_CONNECT_HOST
      else process.env.BSP_DST_CONNECT_HOST = prevHost
      if (prevAuto === undefined) delete process.env.BSP_DST_AUTO_PUBLIC_IP
      else process.env.BSP_DST_AUTO_PUBLIC_IP = prevAuto
      if (prevMode === undefined) delete process.env.BSP_RUNTIME_MODE
      else process.env.BSP_RUNTIME_MODE = prevMode
    }
  })
})
