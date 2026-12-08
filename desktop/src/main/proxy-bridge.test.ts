import { describe, expect, it } from 'vitest'
import { parseElectronProxyString } from './proxy-bridge'

describe('parseElectronProxyString', () => {
  it('parses DIRECT and empty strings to disabled', () => {
    expect(parseElectronProxyString('')).toEqual({ httpProxy: '', httpsProxy: '', detectedProxy: null })
    expect(parseElectronProxyString('DIRECT')).toEqual({ httpProxy: '', httpsProxy: '', detectedProxy: null })
  })

  it('parses HTTP/HTTPS/SOCKS5 proxies', () => {
    expect(parseElectronProxyString('PROXY 127.0.0.1:7890; DIRECT')).toEqual({
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7890',
      detectedProxy: 'http://127.0.0.1:7890',
    })
    expect(parseElectronProxyString('SOCKS5 127.0.0.1:7891')).toEqual({
      httpProxy: 'socks5://127.0.0.1:7891',
      httpsProxy: 'socks5://127.0.0.1:7891',
      detectedProxy: 'socks5://127.0.0.1:7891',
    })
  })
})
