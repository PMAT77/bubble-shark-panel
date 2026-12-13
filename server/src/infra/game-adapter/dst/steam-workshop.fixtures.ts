/**
 * 创意工坊列表页夹具。
 *
 * 现网页面把渲染数据放进 `<script type="application/json" id="valve-ssr-data">`，
 * 这里按真实结构裁剪成小型载荷，测试不依赖体积很大的页面快照。
 */

interface ValveSsrFixtureItem {
  publishedfileid?: string | number
  title?: string
  preview_url?: string
  star_rating?: number
  total_votes?: number
}

export interface ValveSsrBrowseFixtureOptions {
  items?: ValveSsrFixtureItem[]
  totalCount?: number
  totalPages?: number
  currentPage?: number
  /** 上游实际使用的每页条数，Steam 会忽略请求里的 numperpage */
  numPerPage?: number
  /** 模拟缺少 results 字段的上游结构 */
  omitResults?: boolean
}

const DEFAULT_ITEMS: ValveSsrFixtureItem[] = [
  {
    publishedfileid: '3853502034',
    title: 'Gem Durability Lock (UM)',
    preview_url: 'https://cdn.steamusercontent.com/ugc/15753727259105084467/9947C24C92F0D3FED74FCC2C18F36B7C6C28B26F/',
    star_rating: 4.5,
    total_votes: 128,
  },
  {
    publishedfileid: '3852895155',
    title: '强化牛铃 Enhanced Beefalo Bell',
    preview_url: 'https://images.steamusercontent.com/ugc/10109719668090351826/AD6BEAB1A3BA7D81926A4B2088299D338BF28387/',
    star_rating: 5,
    total_votes: 12,
  },
  {
    publishedfileid: '3853123456',
    title: 'Always On Status',
    preview_url: '',
  },
]

export function createValveSsrBrowseHtml(options: ValveSsrBrowseFixtureOptions = {}): string {
  const items = options.items ?? DEFAULT_ITEMS
  const currentPage = options.currentPage ?? 1
  const data: Record<string, unknown> = {
    eresult: 1,
    current_page: currentPage,
    total_pages: options.totalPages ?? 87,
    total_count: options.totalCount ?? 2609,
    next_cursor: '',
    creator_player_link_details: {},
  }
  if (!options.omitResults) {
    data.results = items
  }
  const payload = {
    renderContext: {
      queryData: JSON.stringify({
        mutations: [],
        queries: [
          // 排在前面、结构与目标不同的 query，用来验证按 queryKey 选中列表数据
          { state: { data: { total_count: 0 } }, queryKey: ['workshop_browse_options'] },
          {
            state: { data },
            queryKey: ['workshop_browse', {
              appid: 322330,
              browse_sort: 'trend',
              num_per_page: options.numPerPage ?? 30,
              page: currentPage,
              search_text: '',
              section: 'readytouseitems',
              trend_days: 7,
            }],
            queryHash: '["workshop_browse"]',
          },
        ],
      }),
    },
  }
  return `<script type="application/json" id="valve-ssr-data" nonce="fixture">${JSON.stringify(payload)}</script>`
}

export const capturedValveSsrBrowseHtml = createValveSsrBrowseHtml()
