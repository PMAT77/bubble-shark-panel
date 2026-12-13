import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { SteamModListMeta } from '@/api/modules/mod'
import { resolveSteamMarketAlert } from './steamMarketPresentation'

function meta(overrides: Partial<SteamModListMeta> = {}): SteamModListMeta {
  return {
    cached: false,
    stale: false,
    cacheAgeMs: 0,
    source: 'live',
    upstreamSource: 'html',
    fetchTraceId: 'fixture',
    ...overrides,
  }
}

describe('steam market presentation', () => {
  it('shows nothing while the market is reachable', () => {
    assert.equal(resolveSteamMarketAlert({ meta: meta(), loadError: null }), null)
    assert.equal(resolveSteamMarketAlert({ meta: null, loadError: null }), null)
  })

  it('reports a failed list request with the request error', () => {
    assert.deepEqual(
      resolveSteamMarketAlert({ meta: null, loadError: 'Network Error' }),
      { title: '市场列表加载失败', description: 'Network Error' },
    )
  })

  it('tells the user the page format changed and how to work around it', () => {
    const alert = resolveSteamMarketAlert({
      meta: meta({ upstreamUnavailable: true, steamErrorCode: 'STEAM_PARSE_FAILED' }),
      loadError: null,
    })
    assert.ok(alert)
    assert.equal(alert.title, 'Steam 创意工坊页面已改版')
    assert.match(alert.description, /BSP_STEAM_WEBAPI_KEY/)
  })

  it('distinguishes rate limiting from a connection failure', () => {
    const alert = resolveSteamMarketAlert({
      meta: meta({ upstreamUnavailable: true, steamErrorCode: 'STEAM_RATE_LIMIT' }),
      loadError: null,
    })
    assert.ok(alert)
    assert.equal(alert.title, 'Steam 请求过于频繁')
  })

  it('falls back to the connection hint without repeating the server sentence', () => {
    const alert = resolveSteamMarketAlert({
      meta: meta({ upstreamUnavailable: true, upstreamMessage: '暂时无法连接 Steam 创意工坊，请稍后点击刷新重试' }),
      loadError: null,
    })
    assert.deepEqual(alert, {
      title: '暂时无法连接 Steam 创意工坊',
      description: '暂时无法读取市场，可重试或查看连接帮助。',
    })
  })

  it('keeps a specific upstream message and covers offline cache', () => {
    const specific = resolveSteamMarketAlert({
      meta: meta({ upstreamUnavailable: true, upstreamMessage: 'Steam 拒绝了本次请求' }),
      loadError: null,
    })
    assert.equal(specific?.description, 'Steam 拒绝了本次请求')
    const offline = resolveSteamMarketAlert({
      meta: meta({ offline: true, source: 'cache-stale', stale: true }),
      loadError: null,
    })
    assert.equal(offline?.title, '暂时无法连接 Steam 创意工坊')
  })
})
