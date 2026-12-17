import type { ModInstallStatus, ModItemDto, SteamModListMeta, SteamModListQueryResultItem } from '@/api/modules/mod'
import { MOD_UPDATE_STATUS } from '@/constants/statusDictionary'
import { NRate } from 'naive-ui'
import { h } from 'vue'

/** 明显不是 Mod 名字的脏值：这些名字要在列表里标出来并引导用户去「检查更新」补全 */
const UNIDENTIFIED_MOD_NAME_PATTERN = /^(null|undefined|nil|nan|false|true)$/i

/** 名称是否已识别：服务端会把无法识别的名字兜底成 workshop-<id> */
export function isModNameIdentified(mod: ModItemDto): boolean {
  const name = mod.name?.trim() ?? ''
  return Boolean(name)
    && name !== `workshop-${mod.workshopId}`
    && !UNIDENTIFIED_MOD_NAME_PATTERN.test(name)
}

/** 离线兜底数据展示用：把 ISO 时间转成本地可读格式 */
export function formatModDateTime(value: string | null): string {
  if (!value) {
    return '未知时间'
  }
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return '未知时间'
  }
  const pad = (input: number) => String(input).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function formatModCheckedAt(iso: string): string {
  const parsed = Date.parse(iso)
  if (!Number.isFinite(parsed)) {
    return '-'
  }
  const diffMinutes = Math.floor((Date.now() - parsed) / 60000)
  if (diffMinutes < 1) {
    return '刚刚'
  }
  if (diffMinutes < 60) {
    return `${diffMinutes} 分钟前`
  }
  const diffHours = Math.floor(diffMinutes / 60)
  if (diffHours < 24) {
    return `${diffHours} 小时前`
  }
  return `${Math.floor(diffHours / 24)} 天前`
}

export function modUpdateLabel(mod: ModItemDto): string {
  if (mod.contentSource === 'local') {
    const version = mod.version?.trim()
    return version ? `本地 ${version}` : '未读取到版本'
  }
  return mod.updateStatus === 'up_to_date' ? '检查时最新' : MOD_UPDATE_STATUS[mod.updateStatus].label
}

/** 本地内容没有可比较的工坊版本，不应计入「还没检查过版本」的提示。 */
export function countNeverCheckedMods(mods: ModItemDto[]): number {
  return mods.filter(mod => mod.contentSource !== 'local' && !mod.updateCheckedAt).length
}

/** 无法判断版本的原因提示：让「未检查」与「查不到」区分开，而不是笼统一句不知道 */
export function modUpdateTooltip(mod: ModItemDto): string {
  if (mod.contentSource === 'local') {
    const version = mod.version?.trim()
    return version
      ? `modinfo.lua 声明的本地版本：${version}；不参与工坊版本比较`
      : '未从 modinfo.lua 的静态字段读取到版本；本地内容不参与工坊版本比较'
  }
  if (mod.updateStatus === 'outdated') {
    return '创意工坊上有更新的版本，点「更新」重新下载后再重启实例'
  }
  if (mod.updateStatus === 'up_to_date') {
    return `与已保存的工坊版本一致${mod.updateCheckedAt ? `（检查于 ${formatModCheckedAt(mod.updateCheckedAt)}）` : '（检查时间未知）'}；可再次检查获取当前版本`
  }
  if (mod.installStatus !== 'ready') {
    return 'Mod 尚未下载完成，暂不判断版本'
  }
  if (!mod.updateCheckedAt) {
    return '尚未检查版本，点「检查更新」可从创意工坊判断是否最新'
  }
  return '创意工坊或本机缺少该 Mod 的版本信息，无法判断（可重新下载）'
}

/** 离线兜底的横幅：说清「为什么是旧的」以及「怎么办」 */
export function resolveSteamOfflineHint(meta: SteamModListMeta): string {
  const fetchedAt = meta.dataFetchedAt ? formatModDateTime(meta.dataFetchedAt) : null
  return fetchedAt
    ? `暂时连不上 Steam 创意工坊，当前显示的是 ${fetchedAt} 的缓存内容`
    : '暂时连不上 Steam 创意工坊，当前显示的是缓存内容'
}

/** 从工坊详情页链接或纯数字输入中提取 Workshop ID */
export function extractWorkshopId(input: string): string | null {
  const trimmed = input.trim()
  if (!trimmed) {
    return null
  }
  // 详情页形如 /sharedfiles/filedetails/?id=123：filedetails 后的斜杠可有可无，id 也可能不是第一个参数
  const urlMatch = trimmed.match(/filedetails\/?\?[^#]*\bid=(\d+)/i)
  if (urlMatch) {
    return urlMatch[1] ?? null
  }
  return /^\d+$/.test(trimmed) ? trimmed : null
}

export function renderModRating(rating: number | null) {
  if (rating === null) {
    return h('span', { class: 'text-xs text-muted-foreground' }, '-')
  }
  return h(NRate, {
    readonly: true,
    allowHalf: true,
    size: 'small',
    value: rating,
  })
}

export function resolveMarketRowStatus(
  row: SteamModListQueryResultItem,
  isPendingWorkshop: (workshopId: string) => boolean,
): ModInstallStatus | null {
  if (row.subscribeStatus) {
    return row.subscribeStatus
  }
  if (row.pendingDownload || isPendingWorkshop(row.workshopId)) {
    return 'pending'
  }
  if (row.subscribed || row.installed) {
    return 'ready'
  }
  return null
}

export function createPendingModPlaceholder(
  item: Pick<SteamModListQueryResultItem, 'workshopId' | 'title' | 'previewImage'>,
  loadOrder: number,
): ModItemDto {
  const now = new Date().toISOString()
  return {
    id: item.workshopId,
    workshopId: item.workshopId,
    name: item.title,
    previewImage: item.previewImage,
    rating: null,
    enabled: false,
    loadOrder,
    version: null,
    installStatus: 'pending',
    installError: null,
    localUpdatedAt: null,
    remoteUpdatedAt: null,
    updateCheckedAt: null,
    updateStatus: 'unknown',
    dependencyIds: [],
    missingDependencyIds: [],
    dependentModIds: [],
    createdAt: now,
    updatedAt: now,
  }
}
