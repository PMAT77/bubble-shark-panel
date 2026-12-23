import type { AiSearchTestResultDto } from '../../../../shared/contracts/ai'
import type { DbAiSearchConfigRaw } from '../../shared/db/ai-repository'
import { aiHttpRequest } from './url-guard'

export interface AiWebSearchResultItem {
  title: string
  url: string
  snippet: string
}

const MAX_RESULTS = 5
const MAX_SNIPPET_CHARS = 300
const SEARCH_TIMEOUT_MS = 12_000

function safeTruncate(text: unknown, max: number): string {
  if (typeof text !== 'string') return ''
  const cleaned = text.replace(/\s+/g, ' ').trim()
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned
}

function safeHttpUrl(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  return ''
}

export function isAiSearchConfigReady(config: DbAiSearchConfigRaw | null | undefined): boolean {
  if (!config || !config.enabled || config.provider === 'none') return false
  if (config.provider === 'searxng') return config.baseUrl.trim().length > 0
  return config.apiKey.trim().length > 0
}

export async function executeAiWebSearch(
  query: string,
  config: DbAiSearchConfigRaw,
): Promise<AiWebSearchResultItem[]> {
  const cleanQuery = query.trim().slice(0, 160)
  if (!cleanQuery) return []

  const common = {
    allowLocalAddress: config.allowLocalAddress,
    useSystemProxy: config.useSystemProxy,
    timeoutMs: SEARCH_TIMEOUT_MS,
  }

  switch (config.provider) {
    case 'tavily': {
      const endpoint = (config.baseUrl.trim() || 'https://api.tavily.com/search').replace(/\/+$/, '')
      const url = endpoint.endsWith('/search') ? endpoint : `${endpoint}/search`
      const res = await aiHttpRequest(url, {
        ...common,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: config.apiKey,
          query: cleanQuery,
          search_depth: 'basic',
          max_results: MAX_RESULTS,
        }),
      })
      if (!res.ok) {
        await res.cancel()
        throw new Error(`Tavily 搜索返回 HTTP ${res.status}`)
      }
      const data = await res.json<{ results?: Array<{ title?: string; url?: string; content?: string }> }>()
      return (data.results ?? []).slice(0, MAX_RESULTS).map(item => ({
        title: safeTruncate(item.title, 120),
        url: safeHttpUrl(item.url),
        snippet: safeTruncate(item.content, MAX_SNIPPET_CHARS),
      })).filter(item => item.title && item.url)
    }

    case 'bocha': {
      const endpoint = (config.baseUrl.trim() || 'https://api.bochaai.com/v1/web-search').replace(/\/+$/, '')
      const res = await aiHttpRequest(endpoint, {
        ...common,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          query: cleanQuery,
          summary: true,
          count: MAX_RESULTS,
        }),
      })
      if (!res.ok) {
        await res.cancel()
        throw new Error(`博查搜索返回 HTTP ${res.status}`)
      }
      const data = await res.json<{
        data?: { webPages?: { value?: Array<{ name?: string; url?: string; summary?: string; snippet?: string }> } }
      }>()
      return (data.data?.webPages?.value ?? []).slice(0, MAX_RESULTS).map(item => ({
        title: safeTruncate(item.name, 120),
        url: safeHttpUrl(item.url),
        snippet: safeTruncate(item.summary || item.snippet, MAX_SNIPPET_CHARS),
      })).filter(item => item.title && item.url)
    }

    case 'brave': {
      const base = (config.baseUrl.trim() || 'https://api.search.brave.com/res/v1/web/search').replace(/\/+$/, '')
      const url = `${base}?q=${encodeURIComponent(cleanQuery)}&count=${MAX_RESULTS}`
      const res = await aiHttpRequest(url, {
        ...common,
        method: 'GET',
        headers: {
          'Accept': 'application/json',
          'X-Subscription-Token': config.apiKey,
        },
      })
      if (!res.ok) {
        await res.cancel()
        throw new Error(`Brave 搜索返回 HTTP ${res.status}`)
      }
      const data = await res.json<{ web?: { results?: Array<{ title?: string; url?: string; description?: string }> } }>()
      return (data.web?.results ?? []).slice(0, MAX_RESULTS).map(item => ({
        title: safeTruncate(item.title, 120),
        url: safeHttpUrl(item.url),
        snippet: safeTruncate(item.description, MAX_SNIPPET_CHARS),
      })).filter(item => item.title && item.url)
    }

    case 'searxng': {
      const base = config.baseUrl.trim().replace(/\/+$/, '')
      if (!base) throw new Error('请填写 SearXNG 实例地址')
      const searchPath = base.endsWith('/search') ? base : `${base}/search`
      const url = `${searchPath}?format=json&q=${encodeURIComponent(cleanQuery)}`
      const headers: Record<string, string> = { Accept: 'application/json' }
      if (config.apiKey.trim()) {
        headers.Authorization = `Bearer ${config.apiKey.trim()}`
      }
      const res = await aiHttpRequest(url, {
        ...common,
        method: 'GET',
        headers,
      })
      if (!res.ok) {
        await res.cancel()
        throw new Error(`SearXNG 搜索返回 HTTP ${res.status}`)
      }
      const data = await res.json<{ results?: Array<{ title?: string; url?: string; content?: string }> }>()
      return (data.results ?? []).slice(0, MAX_RESULTS).map(item => ({
        title: safeTruncate(item.title, 120),
        url: safeHttpUrl(item.url),
        snippet: safeTruncate(item.content, MAX_SNIPPET_CHARS),
      })).filter(item => item.title && item.url)
    }

    default:
      return []
  }
}

export async function testAiWebSearchConfig(
  query: string,
  config: DbAiSearchConfigRaw,
): Promise<AiSearchTestResultDto> {
  const start = Date.now()
  if (config.provider === 'none') {
    return {
      ok: false,
      latencyMs: 0,
      message: '请先选择搜索引擎',
      resultCount: 0,
    }
  }
  if (config.provider === 'searxng' && !config.baseUrl.trim()) {
    return {
      ok: false,
      latencyMs: 0,
      message: '请填写自建 SearXNG 服务地址',
      resultCount: 0,
    }
  }
  if (config.provider !== 'searxng' && !config.apiKey.trim()) {
    return {
      ok: false,
      latencyMs: 0,
      message: '请填写搜索引擎 API Key',
      resultCount: 0,
    }
  }
  try {
    const items = await executeAiWebSearch(query, { ...config, enabled: true })
    return {
      ok: true,
      latencyMs: Date.now() - start,
      message: items.length > 0 ? `连接成功，返回 ${items.length} 条结果` : '连接成功，但本次查询未返回结果',
      resultCount: items.length,
      sampleTitles: items.slice(0, 3).map(item => item.title),
    }
  }
  catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      message: error instanceof Error ? error.message : '搜索服务测试失败',
      resultCount: 0,
    }
  }
}
