import { computed, ref } from 'vue'
import apiMod, { type SteamModListMeta, type SteamModListQueryResultItem, type SteamModSort, type SteamModTrendDays } from '@/api/modules/mod'
import { getErrorMessage } from './modRequestError'

interface MarketContext {
  canLoad: () => boolean
  capture: () => { instanceId: string, isCurrent: () => boolean }
  mergeInstalled: (rows: SteamModListQueryResultItem[]) => SteamModListQueryResultItem[]
  syncPending: (ids: string[], isCurrent: () => boolean) => void
}

export function useModMarket(context: MarketContext) {
  const steamKeyword = ref('')
  const steamSort = ref<SteamModSort>('trend')
  const steamTrendDays = ref<SteamModTrendDays>(7)
  const steamPage = ref(1)
  const steamPageSize = ref(20)
  const steamHasMore = ref(false)
  const steamTotalCount = ref<number | null>(null)
  const steamTotalPages = ref<number | null>(null)
  const steamSourceUrl = ref('')
  const steamMods = ref<SteamModListQueryResultItem[]>([])
  const steamMeta = ref<SteamModListMeta | null>(null)
  const steamLoadError = ref<string | null>(null)
  const loadingSteam = ref(false)
  let activeRequest: AbortController | null = null
  let renderedSteamQuery = ''
  let attemptedSteamQuery = ''
  let pendingSteamQuery = ''

  function clearRows() {
    steamMods.value = []
    steamHasMore.value = false
    steamTotalCount.value = null
    steamTotalPages.value = null
  }

  function abortMarketRequest() {
    activeRequest?.abort()
  }

  function resetMarket() {
    abortMarketRequest()
    activeRequest = null
    pendingSteamQuery = ''
    attemptedSteamQuery = ''
    renderedSteamQuery = ''
    loadingSteam.value = false
    clearRows()
    steamMeta.value = null
    steamLoadError.value = null
    steamSourceUrl.value = ''
    steamPage.value = 1
  }

  const resolvedPageCount = computed(() => {
    if (steamTotalPages.value !== null) {
      return steamTotalPages.value
    }
    if (steamTotalCount.value !== null && steamPageSize.value > 0) {
      return steamTotalCount.value === 0
        ? 0
        : Math.max(1, Math.ceil(steamTotalCount.value / steamPageSize.value))
    }
    return steamHasMore.value ? steamPage.value + 1 : steamPage.value
  })

  const steamPagingSummary = computed(() => {
    if (steamTotalCount.value === null && steamTotalPages.value === null) {
      return ''
    }
    const parts: string[] = []
    if (steamTotalCount.value !== null) {
      parts.push(`共 ${steamTotalCount.value} 条`)
    }
    if (resolvedPageCount.value > 0) {
      parts.push(`${resolvedPageCount.value} 页`)
    }
    return parts.join(' · ')
  })

  const pagination = computed(() => ({
    page: steamPage.value,
    pageSize: steamPageSize.value,
    pageCount: resolvedPageCount.value,
    itemCount: steamTotalCount.value ?? undefined,
    showSizePicker: false,
    onChange: (page: number) => {
      if (page === steamPage.value) {
        return
      }
      const maxPage = resolvedPageCount.value
      if (maxPage > 0 && (page < 1 || page > maxPage)) {
        return
      }
      if (maxPage === 0) {
        return
      }
      if (steamTotalPages.value === null && steamTotalCount.value === null && page > steamPage.value && !steamHasMore.value) {
        return
      }
      steamPage.value = page
      void loadSteamMods(false)
    },
  }))

  function changeSteamPage(page: number) {
    pagination.value.onChange(page)
  }

  async function loadSteamMods(
    resetPage = false,
    automatic = false,
  ) {
    if (!context.canLoad()) return
    const action = context.capture()
    if (!action.instanceId) {
      clearRows()
      steamMeta.value = null
      return
    }
    if (resetPage) {
      steamPage.value = 1
    }
    const queryIdentity = JSON.stringify([action.instanceId, steamKeyword.value.trim(), steamPage.value, steamPageSize.value, steamSort.value, steamTrendDays.value])
    if (pendingSteamQuery === queryIdentity || (automatic && attemptedSteamQuery === queryIdentity)) return
    activeRequest?.abort()
    const controller = new AbortController()
    activeRequest = controller
    pendingSteamQuery = queryIdentity
    attemptedSteamQuery = queryIdentity
    loadingSteam.value = true
    steamLoadError.value = null
    const sameQuery = queryIdentity === renderedSteamQuery
    const previousMeta = steamMeta.value
    const previousSourceUrl = steamSourceUrl.value
    if (!sameQuery) {
      clearRows()
      steamMeta.value = null
      steamSourceUrl.value = ''
      renderedSteamQuery = ''
    }
    function showOfflineRows(sourceUrl: string, meta: SteamModListMeta | null) {
      const keepRows = sameQuery && steamMods.value.length > 0
      if (!keepRows) clearRows()
      steamSourceUrl.value = keepRows ? previousSourceUrl : sourceUrl
      steamMeta.value = keepRows && previousMeta
        ? { ...previousMeta, cached: true, stale: true, offline: true, source: 'cache-stale' }
        : meta
    }
    try {
      const response = await apiMod.getSteamModList(action.instanceId, {
        keyword: steamKeyword.value.trim() || undefined,
        page: steamPage.value,
        pageSize: steamPageSize.value,
        sort: steamSort.value,
        trendDays: steamTrendDays.value,
      }, {
        signal: controller.signal,
      })
      if (controller.signal.aborted || !action.isCurrent()) {
        return
      }
      if (response.data.meta?.upstreamUnavailable) {
        showOfflineRows(response.data.sourceUrl, response.data.meta)
        steamPage.value = response.data.page
        if (response.data.pageSize > 0) steamPageSize.value = response.data.pageSize
        return
      }
      steamLoadError.value = null
      renderedSteamQuery = queryIdentity
      steamMods.value = context.mergeInstalled(response.data.items)
      steamSourceUrl.value = response.data.sourceUrl
      steamHasMore.value = response.data.hasMore
      steamTotalCount.value = response.data.totalCount
      steamTotalPages.value = response.data.totalPages
      steamPage.value = response.data.page
      steamPageSize.value = response.data.pageSize > 0 ? response.data.pageSize : steamPageSize.value
      steamMeta.value = response.data.meta
      context.syncPending(response.data.pendingWorkshopIds ?? [], action.isCurrent)
    }
    catch (error: unknown) {
      if (isRequestCanceled(error) || controller.signal.aborted || !action.isCurrent()) {
        return
      }
      showOfflineRows('', null)
      const code = (error as { code?: string } | null)?.code
      if (code === 'AUTH_UNAUTHORIZED' || code === 'AUTH_FORBIDDEN' || code === 'AUTH_FORCE_PASSWORD_CHANGE') return
      steamLoadError.value = getErrorMessage(error, '请稍后重试，或检查面板连接。')
    }
    finally {
      if (activeRequest === controller) {
        activeRequest = null
        pendingSteamQuery = ''
        loadingSteam.value = false
      }
    }
  }

  return {
    steamKeyword, steamSort, steamTrendDays, steamPage, steamMods, steamSourceUrl, steamMeta,
    steamLoadError, loadingSteam, pagination, resolvedPageCount, changeSteamPage, steamPagingSummary,
    loadSteamMods, abortMarketRequest, resetMarket,
  }
}

function isRequestCanceled(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && (error as { code?: string }).code === 'ERR_CANCELED'
}
