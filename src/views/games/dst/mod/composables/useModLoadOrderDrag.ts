import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import type { Ref } from 'vue'
import type { NDataTable } from 'naive-ui'
import type { MessageApiInjection } from 'naive-ui/es/message/src/MessageProvider'
import type { SortableEvent } from 'sortablejs'
import type { ModItemDto } from '@/api/modules/mod'
import apiMod from '@/api/modules/mod'
import { useSortable } from '@vueuse/integrations/useSortable'
import { moveModLoadOrder } from '../modLoadOrder'
import { getErrorMessage, isAuthUnauthorizedError } from '../modRequestError'
import type { createInstanceActionScope } from '../modSubscriptionActions'

interface UseModLoadOrderDragOptions {
  selectedInstanceId: Ref<string>
  hasSelectedInstance: Ref<boolean>
  activeTab: Ref<'market' | 'subscribed'>
  isMobileMode: Ref<boolean>
  loadingInstalled: Ref<boolean>
  installedMods: Ref<ModItemDto[]>
  riskTipBanner: Ref<string | null>
  isPendingWorkshop: (workshopId: string) => boolean
  actionScope: ReturnType<typeof createInstanceActionScope>
  batchMutationRunning: Ref<boolean>
  onBeforeSaveOrder: () => void
  reloadInstalled: () => Promise<void>
  message: MessageApiInjection
}

export function useModLoadOrderDrag(options: UseModLoadOrderDragOptions) {
  const { auth: hasPermission } = useAppAuth()

  const reorderingMods = ref(false)
  const subscribedTableRef = ref<InstanceType<typeof NDataTable> | null>(null)
  const subscribedCardsRef = ref<HTMLElement | null>(null)
  const sortElement = shallowRef<HTMLElement | null>(null)

  const dragSnapshot = shallowRef<{
    action: ReturnType<typeof options.actionScope.capture>
    targetId: string | null
    nodes: Element[]
    parent: HTMLElement
    invalidated: boolean
  } | null>(null)

  /** 加载顺序只对已就绪内容生效。 */
  function isReorderableInstalledMod(row: ModItemDto): boolean {
    return row.installStatus === 'ready' && !options.isPendingWorkshop(row.workshopId)
  }

  const sortingDisabled = computed(() =>
    !hasPermission('mod:toggle')
    || !options.hasSelectedInstance.value
    || options.loadingInstalled.value
    || reorderingMods.value
    || options.batchMutationRunning.value
    || options.installedMods.value.filter(isReorderableInstalledMod).length < 2,
  )

  function canDragMod(row: ModItemDto) {
    return !sortingDisabled.value && isReorderableInstalledMod(row)
  }

  function restoreDragDom(snapshot: NonNullable<typeof dragSnapshot.value>) {
    // Sortable 先恢复 DOM，随后由 Vue 按服务端结果更新，避免 keyed diff 再移动一次。
    for (const node of snapshot.nodes) {
      if (node.parentNode === snapshot.parent) {
        snapshot.parent.appendChild(node)
      }
    }
  }

  function clearDragState() {
    if (dragSnapshot.value) {
      restoreDragDom(dragSnapshot.value)
    }
    dragSnapshot.value = null
    sortElement.value = null
  }

  function shouldDeferListRefresh() {
    if (dragSnapshot.value || reorderingMods.value) {
      if (dragSnapshot.value) {
        dragSnapshot.value.invalidated = true
      }
      return true
    }
    return false
  }

  async function saveModLoadOrder(workshopIds: string[], fromId: string) {
    const action = options.actionScope.capture()
    const currentOrder = options.installedMods.value
      .filter(mod => mod.installStatus === 'ready')
      .map(mod => mod.workshopId)
      .join(',')
    if (sortingDisabled.value || workshopIds.join(',') === currentOrder) {
      return
    }
    options.onBeforeSaveOrder()
    reorderingMods.value = true
    let refresh = false
    try {
      const response = await apiMod.reorderMods(action.instanceId, { workshopIds })
      if (!action.isCurrent()) return
      options.installedMods.value = response.data.mods
      const riskTip = response.data.riskTip?.trim()
      if (riskTip) {
        options.riskTipBanner.value = riskTip
      }
      options.message.success('已调整 Mod 加载顺序，重启实例后生效（可在实例管理执行重启）')
    }
    catch (error: unknown) {
      if (!action.isCurrent()) return
      if (isAuthUnauthorizedError(error)) return
      options.message.error(getErrorMessage(error, '调整 Mod 加载顺序失败，请稍后重试'))
      refresh = true
    }
    finally {
      if (action.isCurrent()) {
        reorderingMods.value = false
        if (refresh) await options.reloadInstalled()
        await nextTick()
        if (action.isCurrent()) {
          sortElement.value
            ?.querySelector<HTMLButtonElement>(`[data-mod-id="${CSS.escape(fromId)}"] .mod-sort-handle`)
            ?.focus()
        }
      }
    }
  }

  async function reorderInstalledMod(fromId: string, toId: string) {
    if (sortingDisabled.value) return
    const workshopIds = moveModLoadOrder(options.installedMods.value, fromId, toId, options.isPendingWorkshop)
    if (!workshopIds) return
    await saveModLoadOrder(workshopIds, fromId)
  }

  function onModSortKeydown(event: KeyboardEvent, row: ModItemDto) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    if (!canDragMod(row)) return
    const offset = event.key === 'ArrowUp' ? -1 : 1
    for (
      let index = options.installedMods.value.indexOf(row) + offset;
      index >= 0 && index < options.installedMods.value.length;
      index += offset
    ) {
      const target = options.installedMods.value[index]!
      if (isReorderableInstalledMod(target)) {
        void reorderInstalledMod(row.workshopId, target.workshopId)
        return
      }
    }
  }

  const sortable = useSortable(sortElement, options.installedMods, {
    watchElement: true,
    handle: '.mod-sort-handle',
    draggable: '[data-mod-id]',
    filter: (_event, target) => !options.installedMods.value.some(mod => mod.workshopId === target.dataset.modId && canDragMod(mod)),
    preventOnFilter: false,
    animation: 150,
    delay: 150,
    delayOnTouchOnly: true,
    touchStartThreshold: 5,
    ghostClass: 'mod-sort-ghost',
    onUpdate: () => {}, // 不使用适配器的自动数组更新，保存成功后采用服务端顺序。
    onMove: (event) => {
      const row = options.installedMods.value.find(mod => mod.workshopId === event.related.dataset.modId)
      const allowed = Boolean(row && canDragMod(row))
      if (allowed && dragSnapshot.value) {
        dragSnapshot.value.targetId = row!.workshopId
      }
      return allowed
    },
    onStart: (event) => {
      dragSnapshot.value = {
        action: options.actionScope.capture(),
        targetId: null,
        nodes: Array.from(event.from.children),
        parent: event.from,
        invalidated: false,
      }
    },
    onEnd: (event: SortableEvent) => {
      const snapshot = dragSnapshot.value
      if (!snapshot) return
      const readyIds = new Set(options.installedMods.value.filter(mod => mod.installStatus === 'ready').map(mod => mod.workshopId))
      const workshopIds = Array.from(event.from.children)
        .map(node => (node as HTMLElement).dataset.modId ?? '')
        .filter(id => readyIds.has(id))
      restoreDragDom(snapshot)
      dragSnapshot.value = null
      if (!snapshot.action.isCurrent()) return
      if (snapshot.invalidated) {
        void options.reloadInstalled()
        return
      }
      if (snapshot.targetId && workshopIds.length === readyIds.size) {
        void saveModLoadOrder(workshopIds, event.item.dataset.modId ?? '')
      }
    },
  })

  watch([options.activeTab, options.isMobileMode, options.selectedInstanceId, () => options.installedMods.value.length], async () => {
    await nextTick()
    sortElement.value = options.activeTab.value !== 'subscribed'
      ? null
      : options.isMobileMode.value
        ? subscribedCardsRef.value
        : subscribedTableRef.value?.$el.querySelector('.n-data-table-tbody') ?? null
    sortable.option('disabled', sortingDisabled.value)
  }, { flush: 'post', immediate: true })

  watch(sortingDisabled, disabled => sortable.option('disabled', disabled))

  watch(
    () => options.installedMods.value.map(mod => `${mod.workshopId}:${mod.installStatus}:${options.isPendingWorkshop(mod.workshopId)}`).join(','),
    () => {
      if (dragSnapshot.value) dragSnapshot.value.invalidated = true
    },
    { flush: 'sync' },
  )

  watch([options.selectedInstanceId, options.isMobileMode, options.activeTab], () => {
    clearDragState()
  }, { flush: 'sync' })

  return {
    reorderingMods,
    subscribedTableRef,
    subscribedCardsRef,
    canDragMod,
    onModSortKeydown,
    clearDragState,
    shouldDeferListRefresh,
  }
}
