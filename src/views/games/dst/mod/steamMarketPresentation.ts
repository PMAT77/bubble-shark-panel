import type { SteamModListMeta } from '@/api/modules/mod'

export interface SteamMarketAlert {
  title: string
  description: string
}

const CONNECTION_TITLE = '暂时无法连接 Steam 创意工坊'
const CONNECTION_DESCRIPTION = '暂时无法读取市场，可重试或查看连接帮助。'
const GENERIC_SERVER_MESSAGE = '暂时无法连接 Steam 创意工坊，请稍后点击刷新重试'

/**
 * 市场页顶部告警：区分「页面改版」「请求过于频繁」「连不上 Steam」，
 * 每种都给出用户能采取的动作，而不是把所有失败都折叠成同一句连接提示。
 */
export function resolveSteamMarketAlert(input: {
  meta: SteamModListMeta | null
  loadError: string | null
}): SteamMarketAlert | null {
  const { meta, loadError } = input
  if (loadError) {
    return { title: '市场列表加载失败', description: loadError }
  }
  if (!meta || (!meta.upstreamUnavailable && !meta.offline)) {
    return null
  }
  if (meta.steamErrorCode === 'STEAM_PARSE_FAILED') {
    return {
      title: 'Steam 创意工坊页面已改版',
      description: '暂时无法解析列表。可稍后重试；在环境变量中配置 BSP_STEAM_WEBAPI_KEY 后会改用 Steam 官方 Web API，不受页面改版影响。',
    }
  }
  if (meta.steamErrorCode === 'STEAM_RATE_LIMIT') {
    return { title: 'Steam 请求过于频繁', description: '请稍后点击刷新重试。' }
  }
  const upstreamMessage = meta.upstreamMessage?.trim()
  return {
    title: CONNECTION_TITLE,
    description: upstreamMessage && upstreamMessage !== GENERIC_SERVER_MESSAGE
      ? upstreamMessage
      : CONNECTION_DESCRIPTION,
  }
}
